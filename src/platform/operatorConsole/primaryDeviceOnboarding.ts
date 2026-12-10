import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../audit/auditLog';
import { primaryDeviceNumber, PrimaryDeviceRequestError, type PrimaryDeviceClient } from '../primaryDevice/client';
import { slotHolding, VERIFY_BY_SMS_FEATURE, type App, type Hello, type Registration, type Slot } from '../../../packages/primary-device-protocol/src';
import type { Lease } from '../../../packages/dovecote-protocol/src';
import { DovecoteRequestError, WHATSAPP_CODE, type DovecoteClient } from '../dovecote/client';
import { formattedPhoneNumber, normalizePhoneNumber } from '../whatsapp/accountService';
import {
  DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS,
  linkConnectionThroughPrimaryDevice,
  CONSOLE_WORKSPACE_STEP,
  linkWorkspaceThroughPrimaryDevice,
  WAITING_FOR_COMPATIBILITY_CHECK,
  WORKSPACE_LINK_TIMEOUT_MS,
  connectionView,
  redactedErrorMessage,
  stopLinkerIfRunning,
  systemClock,
  type PrimaryDeviceClock,
  type PrimaryDeviceLinks,
  type PrimaryDeviceLinkTimings,
  type WorkspaceLinker
} from './primaryDeviceLinking';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import { identityKey, identityPlan, type IdentityChannel, type IdentityStatus } from './primaryDeviceIdentities';
import {
  accountRequest, androidUserName, APP_NAMES, moveTargets, placeAccount, placementOrder, placementUsers, PlacementPolicyStore, slotHolders,
  type IdentityContext, type PlacementRequest, type PlacementUser, type StoredPlacementPolicy
} from './primaryDevicePlacement';
import type { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import { WHATSAPP_CONNECTION_PROVIDER_ID } from './whatsappConnection';

/**
 * The bot connection an onboarded account gets: its one WhatsApp connection. Bots have no WhatsApp Web provider; the
 * console viewer links its own Web device (the console-workspace step).
 */
export const ONBOARDING_PROVIDERS = [WHATSAPP_CONNECTION_PROVIDER_ID] as const;
/** How long a registration may wait for the person who receives WhatsApp's code. */
const CODE_WAIT_MS = 30 * 60_000;
/** How long the number's SIM stays reachable for a registration: the code wait and some slack (the sidecar's most is 40 min). */
const SIM_LEASE_MS = CODE_WAIT_MS + 5 * 60_000;
const KEEP_FINISHED = 20;

export type OnboardingState = 'checking' | 'registering' | 'code-required' | 'pin-required' | 'linking' | 'done' | 'failed' | 'canceled';
export type OnboardingProviderState = 'waiting' | 'linking' | 'linked' | 'failed';

/** An operator's request to link an account's console workspace through the primary device. */
export interface WorkspaceLinkView {
  whatsAppSessionId: string;
  state: 'linking' | 'linked' | 'failed';
  detail?: string | undefined;
  startedAt: string;
  updatedAt: string;
}

export interface OnboardingView {
  id: string;
  state: OnboardingState;
  /** Set when the job moves an account the device holds to the other WhatsApp app. */
  moveTo?: App | undefined;
  phoneNumber: string;
  displayName: string;
  /**
   * Where WhatsApp sent the 6-digit code, while one is needed. `source: 'sim'`: the number's SIM is in the Dovecote
   * modem and the console enters the code from its SMS itself; a person may still type it.
   */
  code?: { channel: Registration['channel']; destination: string | null; source?: 'sim' | undefined } | undefined;
  /** The PIN was wrong or the code was refused: the person may try again. */
  retryMessage?: string | undefined;
  providers: Array<{ providerId: string; state: OnboardingProviderState; detail?: string | undefined }>;
  whatsAppSessionId?: string | undefined;
  whatsAppAccountId?: string | undefined;
  error?: string | undefined;
  startedAt: string;
  updatedAt: string;
}

interface Job extends OnboardingView {
  repairSessionId?: string | undefined;
  number: string;
  /** The app an operator chose for this connection, instead of the placement policy's. */
  app?: App | undefined;
  /** The account's session lost its account (and WhatsApp ID): its bot providers' saved links cannot be trusted. */
  lostAccount?: boolean | undefined;
  registrationId?: string | undefined;
  /** A code or PIN handed to the device, still being checked by WhatsApp. */
  submitting?: Promise<void> | undefined;
  /** Dovecote's lease that keeps the number's SIM reachable while it registers, and whether it is ready. */
  simLeaseId?: string | undefined;
  simReady?: boolean | undefined;
  /** Reading the SIM's code failed once already: logged once, the person types the code. */
  simCodeProblem?: boolean | undefined;
  cancel: AbortController;
}

const startSchema = z.object({
  phoneNumber: z.string().trim().min(6).max(32),
  displayName: z.string().trim().min(1).max(25),
  /** The app for this connection, instead of the placement policy's (or the account's own). */
  app: z.enum(['whatsapp', 'business']).optional()
}).strict();
const codeSchema = z.object({ code: z.string().trim().regex(/^\d{3}[ -]?\d{3}$/) }).strict();
const pinSchema = z.object({ pin: z.string().trim().regex(/^\d{6}$/) }).strict();
const workspaceLinkSchema = z.object({ whatsAppSessionId: z.string().trim().min(1).max(128) }).strict();
const moveSchema = z.object({
  whatsAppSessionId: z.string().trim().min(1).max(128),
  app: z.enum(['whatsapp', 'business']),
  /** The operator saw what depends on a critical account and moves it anyway. */
  confirmCritical: z.boolean().optional()
}).strict();

export { APP_NAMES };

/** Which WhatsApp app holds an account on the primary device, and where it could move. */
export interface AccountAppView {
  /** False when this console has no primary device, or the device does not hold the account. */
  held: boolean;
  app: App | null;
  /** Apps with a slot free for the account now. */
  moveTo: App[];
  /** The newest move of this account, running or finished. */
  move: OnboardingView | null;
  /** Why the device's record could not be read. */
  problem?: string | undefined;
}

export class OnboardingError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export interface PrimaryDeviceOnboardingDeps {
  db: Pick<PrismaClient, 'whatsAppSession' | 'runtimeBinding' | 'whatsAppProviderLink' | 'whatsAppAccount' | 'botSetting'>;
  /** Where new and moving accounts go (primaryDevicePlacement.ts); shared with the device page. */
  placement?: PlacementPolicyStore | undefined;
  /**
   * The files beside the primary-device socket through which the host gives apps identities of their own
   * (primaryDeviceIdentities.ts). Without it separate identities are not applied: placement goes by app sharing alone.
   */
  identities?: IdentityChannel | null | undefined;
  links: PrimaryDeviceLinks & Pick<OperatorConsoleWhatsAppLinkService, 'linkNewSession'>;
  device: Pick<PrimaryDeviceClient, 'hello' | 'inventory' | 'verifyInventory' | 'register' | 'registration' | 'submitCode' | 'submitPin' | 'cancelRegistration' | 'linkCode'>;
  /**
   * Dovecote, the phone-number platform that holds the bots' numbers (Batestinha/dovecote). With it, a number it gave
   * the console registers without a person: its SIM is made reachable first, and WhatsApp's SMS code is entered from it.
   */
  dovecote?: Pick<DovecoteClient, 'requestLease' | 'lease' | 'leaseCode' | 'releaseLease'> | null | undefined;
  /** Links the account's console WhatsApp Web workspace; without it onboarding links bot providers only. */
  workspace?: WorkspaceLinker | undefined;
  runtimes: Pick<OperatorConsoleAccountRuntimeService, 'startBot'>;
  audit: AuditLogger;
  log: (line: string) => void;
  clock?: PrimaryDeviceClock | undefined;
  timings?: Partial<PrimaryDeviceLinkTimings & { registrationPollMs: number; workspaceLinkMs: number; simReadyMs: number; identityMs: number }> | undefined;
}

/**
 * Connects a WhatsApp account to WABP from its number alone. The primary device registers the
 * number if it does not hold it yet (a person enters the 6-digit code WhatsApp sends them, and
 * the PIN if one is set), then every provider links as a device of the account: the device
 * types each pairing code itself. One onboarding runs at a time; the device does one thing at a
 * time. Creating a bot for the account stays a separate step.
 */
/**
 * The account of the bot a session runs: a session that lost its account (its runtime fell back to a QR code, as after
 * every move) still runs that account's bot, so the console still offers to move or link it (12-06).
 */
const BOT_ACCOUNT = { select: { account: { select: { phoneNumber: true, displayName: true } } }, take: 1 } as const;

function sessionPhoneNumber(session: { account: { phoneNumber: string | null } | null; runtimeBindings?: Array<{ account: { phoneNumber: string | null } | null }> } | null): string {
  return session?.account?.phoneNumber ?? session?.runtimeBindings?.[0]?.account?.phoneNumber ?? '';
}

export class PrimaryDeviceOnboardingService {
  private readonly jobs = new Map<string, Job>();
  private readonly workspaceLinks = new Map<string, WorkspaceLinkView>();
  /**
   * Numbers a move had the device register anew whose links were not all made again (the move failed after asking
   * the device to register): every saved link belongs to the ended registration, so a later connect replaces them
   * as the move would have (12-06: TB1's connect after a failed move trusted links WhatsApp had logged out).
   */
  private readonly relinkAfterMove = new Set<string>();
  private readonly clock: PrimaryDeviceClock;
  private readonly timings: PrimaryDeviceLinkTimings & { registrationPollMs: number; workspaceLinkMs: number; simReadyMs: number; identityMs: number };
  readonly placement: PlacementPolicyStore;
  /** Problems with the identity channel already logged, so a failing write is logged once, not on every page view. */
  private identityProblem: string | null = null;

  constructor(private readonly deps: PrimaryDeviceOnboardingDeps) {
    this.clock = deps.clock ?? systemClock;
    this.placement = deps.placement ?? new PlacementPolicyStore(deps.db, () => this.clock.now());
    // simReadyMs: switching the modem to the number's profile, and its network registering it, take up to a few minutes.
    // identityMs: silver-rabbit-net applies a request within a pass or two (15 s each) and Silver Rabbit's apply.
    this.timings = { ...DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS, registrationPollMs: 3_000, workspaceLinkMs: WORKSPACE_LINK_TIMEOUT_MS, simReadyMs: 5 * 60_000,
      identityMs: 90_000, ...deps.timings };
  }

  async start(raw: unknown): Promise<OnboardingView> {
    const parsed = startSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Enter the account number with its country code, and a name of up to 25 characters.');
    const digits = normalizePhoneNumber(parsed.data.phoneNumber);
    const number = primaryDeviceNumber(digits);
    if (!digits || !number) throw new OnboardingError(400, 'Enter the account number with its country code, e.g. +351 912 345 678.');
    return this.begin(digits, number, parsed.data.displayName, { app: parsed.data.app });
  }

  /**
   * Moves an account the primary device holds to the other WhatsApp app (WhatsApp ↔ WhatsApp
   * Business): the device registers the number in the other app, reads WhatsApp's code where the
   * app it leaves shows it, then links every provider and the console workspace again, because
   * registering anew logs out every linked device. The bots are offline for some minutes.
   */
  async move(raw: unknown): Promise<OnboardingView> {
    const parsed = moveSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Choose the account and the WhatsApp app to move it to.');
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: parsed.data.whatsAppSessionId },
      select: { account: { select: { phoneNumber: true, displayName: true } }, runtimeBindings: BOT_ACCOUNT }
    });
    const account = session?.account ?? session?.runtimeBindings?.[0]?.account;
    const digits = normalizePhoneNumber(account?.phoneNumber ?? '');
    const number = primaryDeviceNumber(digits);
    if (!digits || !number) throw new OnboardingError(404, 'The account has no number the primary device could move.');
    const accountId = (await this.accountSession(number))?.whatsAppAccountId;
    const critical = accountId ? (await this.placement.read()).accounts[accountId]?.critical : undefined;
    if (critical && !parsed.data.confirmCritical) {
      throw new OnboardingError(409, `This account is critical: ${critical}. It is offline for some minutes while it moves. Confirm the move to go on.`);
    }
    const name = (account?.displayName ?? '').trim().slice(0, 25) || 'WhatsApp account';
    return this.begin(digits, number, name, { moveTo: parsed.data.app });
  }

  /** Which app holds the account on the primary device. Reads the sidecar's record; the device itself is not touched. */
  async accountApp(whatsAppSessionId: string): Promise<AccountAppView> {
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { account: { select: { phoneNumber: true } }, runtimeBindings: BOT_ACCOUNT }
    });
    const number = primaryDeviceNumber(normalizePhoneNumber(sessionPhoneNumber(session)));
    const moves = [...this.jobs.values()].filter((job) => job.moveTo && job.number === number);
    const move = moves.length ? view(moves[moves.length - 1]!) : null;
    if (!number) return { held: false, app: null, moveTo: [], move };
    let slots: Slot[];
    try {
      slots = (await this.deps.device.inventory()).slots;
    } catch (error) {
      return { held: false, app: null, moveTo: [], move, problem: `The primary-device service did not answer (${redactedErrorMessage(error)}).` };
    }
    const slot = slotHolding(slots, number);
    if (!slot || slot.state !== 'registered') return { held: false, app: null, moveTo: [], move };
    const hello = await this.deps.device.hello().catch(() => null);
    const policy = await this.placement.read();
    const request = accountRequest(policy, (await this.accountSession(number))?.whatsAppAccountId);
    const users = placementUsers(hello, slots);
    const identities = await this.identityContext(slots, users, policy, false, { app: slot.app === 'business' ? 'whatsapp' : 'business', otherApp: false });
    return { held: true, app: slot.app, moveTo: moveTargets(slots, users, policy, slot, request, await slotHolders(this.deps.db, slots), identities?.plan), move };
  }

  /**
   * Links every provider of an account the primary device holds that is not linked now, then the account's console
   * workspace: the operator's "Link with the primary device". Nothing is registered: an account the device does not
   * hold is connected from its number instead (`start`), because registering it here logs it out of its device.
   */
  async connect(raw: unknown): Promise<OnboardingView> {
    const parsed = workspaceLinkSchema.extend({ target: z.literal('bot').optional() }).safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Choose the WhatsApp account to link.');
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: parsed.data.whatsAppSessionId },
      select: { account: { select: { phoneNumber: true, displayName: true } }, runtimeBindings: BOT_ACCOUNT }
    });
    const account = session?.account ?? session?.runtimeBindings?.[0]?.account;
    const digits = normalizePhoneNumber(account?.phoneNumber ?? '');
    const number = primaryDeviceNumber(digits);
    if (!digits || !number) throw new OnboardingError(404, 'The account has no number the primary device could link.');
    let slots: Slot[];
    try {
      slots = (await this.deps.device.inventory()).slots;
    } catch (error) {
      throw new OnboardingError(503, `The primary-device service did not answer (${redactedErrorMessage(error)}).`);
    }
    const slot = slotHolding(slots, number);
    if (slot?.state !== 'registered') {
      throw new OnboardingError(409, slot
        ? `The primary device shows this account as ${slot.state}. Connect it again from its number.`
        : 'The primary device does not hold this account. Connect it from its number to move it there.');
    }
    const name = (slot.profileName ?? account?.displayName ?? '').trim().slice(0, 25) || 'WhatsApp account';
    return this.begin(digits, number, name, { repairSessionId: parsed.data.target === 'bot' ? parsed.data.whatsAppSessionId : undefined });
  }

  /** Whether an onboarding or a move is working on this number now: nobody else should relink it meanwhile. */
  holds(number: string): boolean {
    return [...this.jobs.values()].some((job) => !isFinished(job.state) && job.number === number);
  }

  /** The onboarding or move running now, if any: the device does one at a time. */
  running(): OnboardingView | null {
    const job = [...this.jobs.values()].find((candidate) => !isFinished(candidate.state));
    return job ? view(job) : null;
  }

  /** The newest onboarding, connect or move of this number, running or finished. */
  latestFor(number: string): OnboardingView | null {
    const jobs = [...this.jobs.values()].filter((job) => job.number === number);
    const job = jobs[jobs.length - 1];
    return job ? view(job) : null;
  }

  /** The newest finished jobs, newest first. */
  recent(limit = 5): OnboardingView[] {
    return [...this.jobs.values()].reverse().slice(0, limit).map(view);
  }

  /** A console workspace the device is linking now, if any. */
  workspaceLinking(): WorkspaceLinkView | null {
    const link = this.linkingWorkspace();
    return link ? { ...link } : null;
  }

  private begin(digits: string, number: string, displayName: string, options: Pick<Job, 'moveTo' | 'app' | 'repairSessionId'> = {}): OnboardingView {
    const active = [...this.jobs.values()].find((job) => !isFinished(job.state));
    if (active) throw new OnboardingError(409, `The primary device is ${active.moveTo ? 'moving' : 'connecting'} ${active.displayName}. Wait until it finishes or cancel it.`);
    if (this.linkingWorkspace()) throw new OnboardingError(409, 'The primary device is linking a WhatsApp Web workspace. Wait until it finishes.');
    const now = new Date(this.clock.now()).toISOString();
    const job: Job = {
      id: randomUUID(),
      state: 'checking',
      ...options,
      phoneNumber: formattedPhoneNumber(digits) ?? digits,
      number,
      displayName,
      providers: [...ONBOARDING_PROVIDERS, ...(this.deps.workspace && !options.repairSessionId ? [CONSOLE_WORKSPACE_STEP] : [])]
        .map((providerId) => ({ providerId, state: 'waiting' as const })),
      startedAt: now,
      updatedAt: now,
      cancel: new AbortController()
    };
    this.jobs.set(job.id, job);
    this.prune();
    void this.run(job);
    return view(job);
  }

  get(id: string): OnboardingView {
    return view(this.job(id));
  }

  /** The newest onboarding, so a reopened console page can pick it up again. */
  latest(): OnboardingView | null {
    const jobs = [...this.jobs.values()];
    const job = jobs[jobs.length - 1];
    return job ? view(job) : null;
  }

  async submitCode(id: string, raw: unknown): Promise<OnboardingView> {
    const job = this.job(id);
    const parsed = codeSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Enter the 6-digit code WhatsApp sent.');
    if (job.state !== 'code-required' || !job.registrationId || job.submitting) throw new OnboardingError(409, 'No code is needed now.');
    const registrationId = job.registrationId;
    this.submit(job, () => this.deps.device.submitCode(registrationId, parsed.data.code.replace(/\D/g, '')));
    return view(job);
  }

  async submitPin(id: string, raw: unknown): Promise<OnboardingView> {
    const job = this.job(id);
    const parsed = pinSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Enter the 6-digit two-step verification PIN.');
    if (job.state !== 'pin-required' || !job.registrationId || job.submitting) throw new OnboardingError(409, 'No PIN is needed now.');
    const registrationId = job.registrationId;
    this.submit(job, () => this.deps.device.submitPin(registrationId, parsed.data.pin));
    return view(job);
  }

  async cancel(id: string): Promise<OnboardingView> {
    const job = this.job(id);
    if (isFinished(job.state)) return view(job);
    job.cancel.abort();
    if (job.registrationId) await this.deps.device.cancelRegistration(job.registrationId).catch(() => undefined);
    if (job.whatsAppSessionId) await stopLinkerIfRunning(this.deps.links, job.whatsAppSessionId, this.clock, this.timings);
    this.update(job, { state: 'canceled' });
    return view(job);
  }

  /**
   * Links the account's console WhatsApp Web workspace through the primary device, on an
   * operator's request: operators have no device to scan its QR with. A workspace open on its QR
   * is closed for the link and opened again after. Runs in the background; `workspaceLink` reads it.
   */
  async linkWorkspaceNow(raw: unknown): Promise<WorkspaceLinkView> {
    const workspace = this.deps.workspace;
    if (!workspace) throw new OnboardingError(404, 'This console cannot link WhatsApp Web workspaces through the primary device.');
    const parsed = workspaceLinkSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Choose the WhatsApp account whose workspace to link.');
    const { whatsAppSessionId } = parsed.data;
    const active = [...this.jobs.values()].find((job) => !isFinished(job.state));
    if (active) throw new OnboardingError(409, `The primary device is connecting ${active.displayName}. Try again when it finishes.`);
    const running = this.linkingWorkspace();
    if (running) {
      if (running.whatsAppSessionId === whatsAppSessionId) return { ...running };
      throw new OnboardingError(409, 'The primary device is linking another workspace. Try again when it finishes.');
    }
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { account: { select: { phoneNumber: true } }, runtimeBindings: BOT_ACCOUNT }
    });
    const number = primaryDeviceNumber(normalizePhoneNumber(sessionPhoneNumber(session)));
    if (!number) throw new OnboardingError(404, 'The account has no number the primary device could link.');
    const now = new Date(this.clock.now()).toISOString();
    const link: WorkspaceLinkView = { whatsAppSessionId, state: 'linking', startedAt: now, updatedAt: now };
    this.workspaceLinks.set(whatsAppSessionId, link);
    void linkWorkspaceThroughPrimaryDevice(workspace, this.deps.device, { sessionId: whatsAppSessionId, number, closeOpenWorkspace: true }, {
      attemptMs: this.timings.workspaceLinkMs,
      clock: this.clock,
      onWaiting: () => Object.assign(link, { detail: WAITING_FOR_COMPATIBILITY_CHECK, updatedAt: new Date(this.clock.now()).toISOString() })
    })
      .then((result) => {
        Object.assign(link, { state: result === 'linked' ? 'linked' : 'failed', detail: result === 'linked' ? undefined : result,
          updatedAt: new Date(this.clock.now()).toISOString() });
        this.deps.log(`[primary-device] Workspace link of session ${whatsAppSessionId}: ${result}.`);
      });
    return { ...link };
  }

  workspaceLink(whatsAppSessionId: string): WorkspaceLinkView | null {
    const link = this.workspaceLinks.get(whatsAppSessionId);
    return link ? { ...link } : null;
  }

  private linkingWorkspace(): WorkspaceLinkView | undefined {
    return [...this.workspaceLinks.values()].find((link) => link.state === 'linking');
  }

  private submit(job: Job, send: () => Promise<Registration>): void {
    this.update(job, { state: 'registering', retryMessage: undefined });
    job.submitting = send()
      .then(() => undefined)
      .catch((error) => {
        // A wrong code or PIN leaves the registration waiting; the poll shows what WhatsApp wants next.
        this.update(job, { retryMessage: redactedErrorMessage(error) });
      })
      .finally(() => {
        job.submitting = undefined;
      });
  }

  private async run(job: Job): Promise<void> {
    try {
      if (!job.repairSessionId) await this.ensureRegistered(job);
      if (job.moveTo) await this.forgetVerifiedApp(job);
      await this.linkProviders(job);
      this.abortIfCanceled(job);
      if (!job.repairSessionId) await this.linkWorkspace(job);
      this.abortIfCanceled(job);
      const failed = job.providers.filter((p) => p.state !== 'linked');
      if (!failed.length && !job.repairSessionId) this.relinkAfterMove.delete(job.number);
      this.update(job, { state: 'done' });
      const what = job.moveTo ? `Moved ${job.displayName} to ${APP_NAMES[job.moveTo]}` : `Connected ${job.displayName}`;
      this.deps.log(`[primary-device] ${what} (session ${job.whatsAppSessionId ?? '?'}): ${job.providers.map((p) => `${p.providerId} ${p.state}`).join(', ')}.`);
      await this.deps.audit.record({
        action: job.moveTo ? 'operator_console.whatsapp.account.moved_app' : 'operator_console.whatsapp.account.onboarded',
        targetJson: { whatsAppSessionId: job.whatsAppSessionId, whatsAppAccountId: job.whatsAppAccountId },
        metadataJson: { via: 'primary-device', ...(job.moveTo ? { app: job.moveTo } : {}),
          providers: job.providers.map((p) => ({ providerId: p.providerId, state: p.state })), incomplete: failed.length > 0 }
      }).catch(() => undefined);
    } catch (error) {
      if (job.cancel.signal.aborted) {
        this.update(job, { state: 'canceled' });
        return;
      }
      const message = error instanceof OnboardingError ? error.message : redactedErrorMessage(error);
      this.update(job, { state: 'failed', error: message });
      this.deps.log(`[primary-device] ${job.moveTo ? `Moving ${job.displayName} to ${APP_NAMES[job.moveTo]}` : `Connecting ${job.displayName}`} failed: ${message}`);
      if (job.whatsAppSessionId) await stopLinkerIfRunning(this.deps.links, job.whatsAppSessionId, this.clock, this.timings);
    }
  }

  /**
   * A move registers the number in the other app, so the app type the console verified for it before is wrong now:
   * on 12-06 MAG and GIZ kept their "Personal" badge, and the native controls of a personal account, after moving to
   * WhatsApp Business, because the cache is keyed by the number, which a move keeps. Forgetting it makes the next read
   * ask the account's bot again. A failure here must not fail the move: the old type then only shows until a refresh.
   */
  private async forgetVerifiedApp(job: Job): Promise<void> {
    const phone = job.phoneNumber.replace(/[^0-9]/g, '');
    if (!phone) return;
    try {
      await this.deps.db.whatsAppAccount.updateMany({
        where: { verifiedAppPhone: phone },
        data: { verifiedAppType: null, verifiedAppPhone: null, appTypeVerifiedAt: null }
      });
    } catch (error) {
      this.deps.log(`[primary-device] Could not forget the verified app type of ${job.displayName}: ${redactedErrorMessage(error)}`);
    }
  }

  /** The device holds the number as a registered account, registering it first if needed (or in the other app, for a move). */
  private async ensureRegistered(job: Job): Promise<void> {
    const hello = await this.deps.device.hello();
    if (!hello.device.reachable) throw new OnboardingError(503, 'The primary device is not reachable. Check that Waydroid is running.');
    let slots = (await this.deps.device.inventory()).slots;
    let slot = slotHolding(slots, job.number);
    if (!slot || slot.state !== 'registered' || job.moveTo) {
      // The record may be older than the device: read the device itself before registering.
      slots = (await this.deps.device.verifyInventory()).slots;
      slot = slotHolding(slots, job.number) ?? slot;
    }
    this.abortIfCanceled(job);
    if (job.moveTo) {
      this.checkMove(job, job.moveTo, slots, slot);
    } else {
      if (slot?.state === 'registered') return;
      if (slot?.state === 'banned') throw new OnboardingError(409, 'WhatsApp has banned this number on the primary device.');
    }
    const target = await this.target(job, hello, slots, slot);
    try {
      await this.takeSimLease(job);
      await this.registerAndWait(job, target, Boolean(job.simReady && hello.features?.includes(VERIFY_BY_SMS_FEATURE)));
    } finally {
      await this.releaseSimLease(job);
    }
  }

  /**
   * The slot the number registers in: where WhatsApp logged it out (it registers there again), else the one the
   * placement policy picks for the account (a move: in the app it moves to, the Android user it leaves first).
   */
  private async target(job: Job, hello: Hello, slots: Slot[], held: Slot | undefined): Promise<Slot> {
    if (!job.moveTo && held?.state === 'logged-out') return held;
    const policy = await this.placement.read();
    const request = accountRequest(policy, (await this.accountSession(job.number))?.whatsAppAccountId, job.moveTo ?? job.app);
    const users = placementUsers(hello, slots);
    const placing = { ...request, ...(job.moveTo ? { otherApp: false, nearUser: held?.androidUser } : {}) };
    const identities = await this.identityContext(slots, users, policy, false, placing);
    const placed = placeAccount(slots, users, policy, placing, await slotHolders(this.deps.db, slots), identities?.plan);
    if (!placed.slot) throw new OnboardingError(409, placed.reason);
    if (identities) await this.prepareIdentity(placed.slot, placed.user, policy, identities);
    return placed.slot;
  }

  /**
   * Separate identities as the host sees them, for placement and the device page: null without a channel to the host.
   * With `write`, also asks the host to apply the plan (the device page keeps it current after a change).
   */
  async identityContext(slots: readonly Slot[], users: readonly PlacementUser[], policy: StoredPlacementPolicy, write = true,
    request?: Pick<PlacementRequest, 'app' | 'otherApp'>): Promise<IdentityContext | undefined> {
    const channel = this.deps.identities;
    if (!channel) return undefined;
    const status = await channel.status();
    const plan = identityPlan(slots, placementOrder(slots, users, policy, request), policy.separateIdentities, status);
    if (write && !this.running()) {
      await channel.request(policy.separateIdentities, plan).then(() => { this.identityProblem = null; }).catch((error: unknown) => {
        const problem = redactedErrorMessage(error);
        if (problem !== this.identityProblem) this.deps.log(`[primary-device] ${problem}`);
        this.identityProblem = problem;
      });
    }
    return { plan, status };
  }

  /**
   * Before an account goes to an app that holds none: the app gets the identity the policy gives it (one of its own,
   * made anew if it had one, or none), and the host must have applied that before the app opens. An app that holds an
   * account already is shared as it is.
   */
  private async prepareIdentity(slot: Slot, user: PlacementUser, policy: StoredPlacementPolicy, identities: IdentityContext): Promise<void> {
    const channel = this.deps.identities;
    const key = identityKey(slot.app, slot.androidUser);
    const entry = identities.plan.get(key);
    if (!channel || !entry?.choice) return;
    const where = `${APP_NAMES[slot.app]} on ${androidUserName(user)}`;
    const fresh = entry.choice === 'own' && entry.reported?.device ? channel.freshFor(key) : undefined;
    let name: string;
    try {
      name = await channel.request(policy.separateIdentities, identities.plan);
    } catch (error) {
      throw new OnboardingError(503, `${redactedErrorMessage(error)} Nothing was registered.`);
    }
    if (!identities.status) {
      this.deps.log(`[primary-device] ${where}: the host does not report identities, so its identity (${entry.choice}) is asked for but not confirmed.`);
      return;
    }
    const satisfied = (reported: IdentityStatus['identities'][string] | undefined) => (entry.choice === 'own'
      ? Boolean(reported?.inScope) && (!fresh || reported?.fresh === fresh)
      : !reported?.inScope && !reported?.device);
    // Already as it should be (its own and in place, or none and without one): nothing to wait for.
    if (!satisfied(entry.reported ?? undefined)) {
      const done = await channel.applied(name, (status) => satisfied(status.identities[key]), this.timings.identityMs, (ms) => this.clock.sleep(ms));
      if (!done) {
        const host = (await channel.status())?.problem;
        throw new OnboardingError(504, `The host did not give ${where} its identity within ${Math.round(this.timings.identityMs / 1000)} s, so nothing was registered. `
          + (host ? `The host says: ${host}` : 'Check silver-rabbit-net on the host, then try again.'));
      }
    }
    this.deps.log(`[primary-device] ${where}: ${entry.choice === 'own' ? (fresh ? 'an identity of its own, made anew' : 'an identity of its own') : 'no identity of its own'} before the account comes.`);
  }

  private async registerAndWait(job: Job, slot: Slot, verifyBySms: boolean): Promise<void> {
    this.update(job, { state: 'registering' });
    let registration: Registration;
    try {
      // A move reads WhatsApp's code in the app the number leaves: no SMS to ask for.
      registration = job.moveTo
        ? await this.deps.device.register(job.number, job.displayName, slot.key)
        : await this.deps.device.register(job.number, job.displayName, slot.key, undefined, verifyBySms ? 'sms' : undefined);
      if (job.moveTo) this.relinkAfterMove.add(job.number);
    } catch (error) {
      if (error instanceof PrimaryDeviceRequestError && error.status === 409) {
        throw new OnboardingError(409, `The primary device refused ${APP_NAMES[slot.app]} place ${slot.key} (${redactedErrorMessage(error)}). Check the device, then try again.`);
      }
      throw error;
    }
    job.registrationId = registration.id;
    const deadline = this.clock.now() + CODE_WAIT_MS;
    for (;;) {
      this.abortIfCanceled(job);
      registration = await this.deps.device.registration(registration.id);
      if (registration.state === 'registered') return;
      if (registration.state === 'failed') throw new OnboardingError(502, registration.error ?? 'Registering the number on the primary device failed.');
      if (registration.state === 'canceled') throw new OnboardingError(409, 'The registration was canceled on the primary device.');
      if (!job.submitting) {
        if (registration.state === 'code-required' && !registration.automatic) {
          const fromSim = this.simReadsCode(job, registration);
          this.update(job, { state: 'code-required', code: { channel: registration.channel, destination: registration.destination, ...(fromSim ? { source: 'sim' as const } : {}) } });
          if (fromSim) await this.enterSimCode(job, registration);
        } else if (registration.state === 'pin-required') {
          this.update(job, { state: 'pin-required', code: undefined });
        } else if (job.state !== 'registering') {
          this.update(job, { state: 'registering', code: undefined });
        }
      }
      if (this.clock.now() > deadline) throw new OnboardingError(408, 'No code was entered within 30 minutes. Start again when the code can be read.');
      await this.clock.sleep(this.timings.registrationPollMs);
    }
  }

  /**
   * Makes the number's eSIM profile the modem's active one before WhatsApp sends its code: an SMS to a profile that is
   * not active waits at the carrier until it is. Never stops onboarding: without Dovecote, for a number it did not give
   * the console (or not on its card), or when the switch fails, a person enters the code as before.
   */
  private async takeSimLease(job: Job): Promise<void> {
    const dovecote = this.deps.dovecote;
    if (!dovecote) return;
    let lease: Lease;
    try {
      lease = await dovecote.requestLease({ number: job.number, purpose: 'WhatsApp registration', expect: WHATSAPP_CODE, ttlMs: SIM_LEASE_MS });
    } catch (error) {
      if (!(error instanceof DovecoteRequestError && error.code === 'not-on-card')) {
        this.deps.log(`[dovecote] ${job.displayName}'s SIM could not be made reachable (${redactedErrorMessage(error)}); WhatsApp's code is entered by hand.`);
      }
      return;
    }
    job.simLeaseId = lease.id;
    const deadline = this.clock.now() + this.timings.simReadyMs;
    for (;;) {
      this.abortIfCanceled(job);
      if (lease.state === 'ready') {
        job.simReady = true;
        return;
      }
      if (lease.state === 'failed' || lease.state === 'released' || lease.state === 'expired') {
        this.deps.log(`[dovecote] ${job.displayName}'s SIM did not come up (${lease.detail ?? lease.state}); WhatsApp's code is entered by hand.`);
        await this.releaseSimLease(job);
        return;
      }
      if (this.clock.now() > deadline) {
        this.deps.log(`[dovecote] ${job.displayName}'s SIM was not reachable within ${Math.round(this.timings.simReadyMs / 60_000)} min; WhatsApp's code is entered by hand.`);
        await this.releaseSimLease(job);
        return;
      }
      await this.clock.sleep(this.timings.registrationPollMs);
      try {
        lease = await dovecote.lease(lease.id);
      } catch (error) {
        this.deps.log(`[dovecote] Lost the SIM lease of ${job.displayName} (${redactedErrorMessage(error)}); WhatsApp's code is entered by hand.`);
        await this.releaseSimLease(job);
        return;
      }
    }
  }

  private async releaseSimLease(job: Job): Promise<void> {
    const id = job.simLeaseId;
    job.simLeaseId = undefined;
    job.simReady = false;
    if (!id || !this.deps.dovecote) return;
    await this.deps.dovecote.releaseLease(id).catch((error) => {
      this.deps.log(`[dovecote] Could not release the SIM lease of ${job.displayName}: ${redactedErrorMessage(error)}`);
    });
  }

  /** The SIM receives the code when WhatsApp sends an SMS: not when it calls, or shows the code on another device. */
  private simReadsCode(job: Job, registration: Registration): boolean {
    return Boolean(job.simLeaseId && job.simReady) && registration.channel !== 'voice' && registration.channel !== 'whatsapp-other-device';
  }

  /** Enters the code the number's SIM received, once it arrives; a person's code entered first wins. */
  private async enterSimCode(job: Job, registration: Registration): Promise<void> {
    const dovecote = this.deps.dovecote;
    const leaseId = job.simLeaseId;
    if (!dovecote || !leaseId) return;
    let code: string | null;
    try {
      code = (await dovecote.leaseCode(leaseId)).code;
    } catch (error) {
      if (!job.simCodeProblem) this.deps.log(`[dovecote] Could not read ${job.displayName}'s code from its SIM (${redactedErrorMessage(error)}); it can be entered by hand.`);
      job.simCodeProblem = true;
      return;
    }
    if (!code || job.submitting || job.state !== 'code-required' || job.cancel.signal.aborted) return;
    const simCode = code;
    this.submit(job, () => this.deps.device.submitCode(registration.id, simCode));
    this.deps.log(`[dovecote] Entered WhatsApp's code for ${job.displayName} from its SIM.`);
    await this.deps.audit.record({
      action: 'operator_console.dovecote.code_entered',
      targetJson: { onboardingId: job.id },
      metadataJson: { via: 'sim', channel: registration.channel ?? 'unknown', ...(job.moveTo ? { moveTo: job.moveTo } : {}) }
    }).catch(() => undefined);
  }

  private checkMove(job: Job, app: App, slots: Slot[], slot: Slot | undefined): void {
    if (!slot || slot.state !== 'registered') {
      throw new OnboardingError(409, 'The primary device does not hold this account. Connect it from its number first.');
    }
    if (slot.app === app) throw new OnboardingError(409, `The account is already on ${APP_NAMES[app]}.`);
    // Sidecars before WhatsApp Business list WhatsApp slots only, and refuse the request's app field.
    if (!slots.some((s) => s.app === app)) {
      throw new OnboardingError(409, `The primary device has no ${APP_NAMES[app]} slots. Install the app there and release a sidecar that supports it.`);
    }
    // The business name is the account's WhatsApp name now.
    if (slot.profileName?.trim()) this.update(job, { displayName: slot.profileName.trim().slice(0, 25) });
  }

  private async linkProviders(job: Job): Promise<void> {
    this.update(job, { state: 'linking', code: undefined, retryMessage: undefined });
    const existing = await this.accountSession(job.number);
    if (job.repairSessionId && existing?.id !== job.repairSessionId) {
      throw new OnboardingError(409, 'The account session changed. Reopen this account before linking the bot.');
    }
    let sessionId = existing?.id;
    let accountId = existing?.whatsAppAccountId ?? undefined;
    if (existing?.lostAccount) job.lostAccount = true;
    if (!sessionId) {
      const started = await this.deps.links.linkNewSession({
        phoneNumber: job.number,
        displayName: job.displayName
      });
      const session = isRecord(started) && isRecord(started.session) ? started.session : {};
      sessionId = typeof session.whatsAppSessionId === 'string' ? session.whatsAppSessionId : undefined;
      if (!sessionId) throw new OnboardingError(500, 'The console did not create a WhatsApp session for the account.');
      const created = await this.deps.db.whatsAppSession.findUnique({ where: { id: sessionId }, select: { whatsAppAccountId: true } });
      accountId = created?.whatsAppAccountId ?? undefined;
    }
    if (!accountId) throw new OnboardingError(500, 'The console did not create a WhatsApp account for the number.');
    this.update(job, { whatsAppSessionId: sessionId, whatsAppAccountId: accountId });
    // Linking stops the session's bots (the linker owns the credentials meanwhile): start them again after.
    const running = existing
      ? await this.deps.db.runtimeBinding.findMany({
        where: { whatsAppSessionId: sessionId, desiredRunning: true, envFile: { not: null } },
        select: { envFile: true }
      })
      : [];
    try {
      await this.linkEach(job, sessionId, accountId, Boolean(existing));
    } finally {
      await stopLinkerIfRunning(this.deps.links, sessionId, this.clock, this.timings);
      for (const { envFile } of running) {
        if (!envFile) continue;
        await this.deps.runtimes.startBot(envFile).catch((error) => {
          this.deps.log(`[primary-device] Could not start ${envFile} again after connecting ${job.displayName}: ${redactedErrorMessage(error)}`);
        });
      }
    }
  }

  /** The console workspace links after the bots run again: it is not a bot provider and needs no stopped runtime. */
  private async linkWorkspace(job: Job): Promise<void> {
    if (!this.deps.workspace || !job.whatsAppSessionId) return;
    this.setProvider(job, CONSOLE_WORKSPACE_STEP, 'linking');
    // After a move the workspace's saved login belongs to the ended registration: link it anew from a clear profile.
    const replace = this.replacesWorkspace(job);
    const result = await linkWorkspaceThroughPrimaryDevice(this.deps.workspace, this.deps.device,
      { sessionId: job.whatsAppSessionId, number: job.number, ...(replace ? { closeOpenWorkspace: true, freshProfile: true } : {}) }, {
        cancel: job.cancel.signal,
        attemptMs: this.timings.workspaceLinkMs,
        clock: this.clock,
        onWaiting: () => this.setProvider(job, CONSOLE_WORKSPACE_STEP, 'linking', WAITING_FOR_COMPATIBILITY_CHECK)
      });
    this.setProvider(job, CONSOLE_WORKSPACE_STEP, result === 'linked' ? 'linked' : 'failed', result === 'linked' ? undefined : result);
  }

  private async linkEach(job: Job, sessionId: string, accountId: string, existing: boolean): Promise<void> {
    for (const provider of job.providers) {
      this.abortIfCanceled(job);
      if (provider.providerId === CONSOLE_WORKSPACE_STEP) continue;
      const current = connectionView(await this.deps.links.sessionState(sessionId));
      // After a move every saved link belongs to the registration WhatsApp just ended, whatever it says.
      const replace = this.replacesLinks(job);
      if (current?.linked === true && !replace) {
        this.setProvider(job, provider.providerId, 'linked');
        continue;
      }
      this.setProvider(job, provider.providerId, 'linking');
      const result = await linkConnectionThroughPrimaryDevice(this.deps.links, {
        sessionId,
        phoneNumber: job.number,
        whatsAppAccountId: accountId,
        // An earlier link left credentials WhatsApp no longer accepts: start the connection clean.
        fresh: existing && current?.canUnlink === true,
        ...(replace ? { replace: true } : {})
      }, this.clock, this.timings).catch((error) => `failed: ${redactedErrorMessage(error)}`);
      if (result === 'linked') {
        this.setProvider(job, provider.providerId, 'linked');
        continue;
      }
      this.setProvider(job, provider.providerId, 'failed', result);
      await stopLinkerIfRunning(this.deps.links, sessionId, this.clock, this.timings);
      throw new OnboardingError(502, `Linking the account failed (${result}). Its Connection tab can link it again, or by hand.`);
    }
  }

  /**
   * The account's session: the one its bot runs (the account's runtime binding names it), else the one bound to it, else
   * the session its provider links name when that session lost its account since. A runtime that starts without usable
   * primary credentials falls back to a QR code and unbinds its session (12-06: TB1's compatibility check, and every
   * move). An account can keep older sessions bound to it: MAG had five from earlier links, and linking the most recent
   * of those (12-06) left MAG's bot with no credentials. A new session would leave the bot and the console's fixtures on
   * the old one, so the old one is linked again.
   */
  private async accountSession(number: string): Promise<{ id: string; whatsAppAccountId: string; lostAccount: boolean } | null> {
    const binding = await this.deps.db.runtimeBinding.findFirst({
      where: { account: { phoneNumber: number } },
      select: { whatsAppSessionId: true, whatsAppAccountId: true, whatsAppSession: { select: { whatsAppAccountId: true } } }
    });
    const held = binding?.whatsAppSession?.whatsAppAccountId ?? null;
    // A bot session another account took since is not this account's to relink.
    if (binding && (!held || held === binding.whatsAppAccountId)) {
      return { id: binding.whatsAppSessionId, whatsAppAccountId: binding.whatsAppAccountId, lostAccount: !held };
    }
    const bound = await this.deps.db.whatsAppSession.findFirst({
      where: { account: { phoneNumber: number } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, whatsAppAccountId: true }
    });
    if (bound?.whatsAppAccountId) return { id: bound.id, whatsAppAccountId: bound.whatsAppAccountId, lostAccount: false };
    const link = await this.deps.db.whatsAppProviderLink.findFirst({
      where: { account: { phoneNumber: number }, whatsAppSessionId: { not: null } },
      orderBy: { updatedAt: 'desc' },
      select: { whatsAppSessionId: true, whatsAppAccountId: true }
    });
    if (!link?.whatsAppSessionId) return null;
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: link.whatsAppSessionId },
      select: { id: true, whatsAppAccountId: true }
    });
    // Only a session no account holds now: one another account took is not this account's to relink.
    if (!session || session.whatsAppAccountId) return null;
    return { id: session.id, whatsAppAccountId: link.whatsAppAccountId, lostAccount: true };
  }

  /**
   * Whether this job links every bot provider anew: a move, a connect after a move that did not finish its links, or
   * a session that lost its account (its primary credentials no longer work; the primary starts clean).
   */
  private replacesLinks(job: Job): boolean {
    return this.replacesWorkspace(job) || Boolean(job.lostAccount);
  }

  /**
   * Whether the console workspace links anew: only after the number was registered again. A session that lost its
   * account keeps a workspace whose login still holds (the workspace checks its own identity before relinking).
   */
  private replacesWorkspace(job: Job): boolean {
    return Boolean(job.moveTo) || this.relinkAfterMove.has(job.number);
  }

  private setProvider(job: Job, providerId: string, state: OnboardingProviderState, detail?: string): void {
    this.update(job, {
      providers: job.providers.map((p) => (p.providerId === providerId ? { providerId, state, ...(detail ? { detail } : {}) } : p))
    });
  }

  private update(job: Job, patch: Partial<Omit<OnboardingView, 'id'>>): void {
    Object.assign(job, patch, { updatedAt: new Date(this.clock.now()).toISOString() });
  }

  private abortIfCanceled(job: Job): void {
    if (job.cancel.signal.aborted) throw new OnboardingError(409, 'Canceled.');
  }

  private job(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new OnboardingError(404, 'Unknown onboarding.');
    return job;
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((job) => isFinished(job.state));
    for (const job of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) this.jobs.delete(job.id);
  }
}

function isFinished(state: OnboardingState): boolean {
  return state === 'done' || state === 'failed' || state === 'canceled';
}

function view(job: Job): OnboardingView {
  return {
    id: job.id,
    state: job.state,
    ...(job.moveTo ? { moveTo: job.moveTo } : {}),
    phoneNumber: job.phoneNumber,
    displayName: job.displayName,
    ...(job.code ? { code: job.code } : {}),
    ...(job.retryMessage ? { retryMessage: job.retryMessage } : {}),
    providers: job.providers.map((p) => ({ ...p })),
    ...(job.whatsAppSessionId ? { whatsAppSessionId: job.whatsAppSessionId } : {}),
    ...(job.whatsAppAccountId ? { whatsAppAccountId: job.whatsAppAccountId } : {}),
    ...(job.error ? { error: job.error } : {}),
    startedAt: job.startedAt,
    updatedAt: job.updatedAt
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
