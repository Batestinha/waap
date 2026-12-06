import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../audit/auditLog';
import { primaryDeviceNumber, PrimaryDeviceRequestError, type PrimaryDeviceClient } from '../primaryDevice/client';
import type { Registration } from '../../../packages/primary-device-protocol/src';
import { formattedPhoneNumber, normalizePhoneNumber } from '../whatsapp/accountService';
import {
  DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS,
  linkProviderThroughPrimaryDevice,
  CONSOLE_WORKSPACE_STEP,
  linkWorkspaceThroughPrimaryDevice,
  WORKSPACE_LINK_TIMEOUT_MS,
  providerView,
  redactedErrorMessage,
  stopLinkerIfRunning,
  systemClock,
  type PrimaryDeviceClock,
  type PrimaryDeviceLinks,
  type PrimaryDeviceLinkTimings,
  type WorkspaceLinker
} from './primaryDeviceLinking';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import type { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';

/**
 * The providers an onboarded account gets, in order: the primary first, the others link as its devices. Bots have no
 * WhatsApp Web provider; the console viewer links its own Web device.
 */
export const ONBOARDING_PROVIDERS = ['whatsmeow', 'baileys'] as const;
const PRIMARY_PROVIDER = 'whatsmeow';
/** How long a registration may wait for the person who receives WhatsApp's code. */
const CODE_WAIT_MS = 30 * 60_000;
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
  phoneNumber: string;
  displayName: string;
  /** Where WhatsApp sent the 6-digit code, while one is needed. */
  code?: { channel: Registration['channel']; destination: string | null } | undefined;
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
  number: string;
  registrationId?: string | undefined;
  /** A code or PIN handed to the device, still being checked by WhatsApp. */
  submitting?: Promise<void> | undefined;
  cancel: AbortController;
}

const startSchema = z.object({
  phoneNumber: z.string().trim().min(6).max(32),
  displayName: z.string().trim().min(1).max(25)
}).strict();
const codeSchema = z.object({ code: z.string().trim().regex(/^\d{3}[ -]?\d{3}$/) }).strict();
const pinSchema = z.object({ pin: z.string().trim().regex(/^\d{6}$/) }).strict();
const workspaceLinkSchema = z.object({ whatsAppSessionId: z.string().trim().min(1).max(128) }).strict();

export class OnboardingError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export interface PrimaryDeviceOnboardingDeps {
  db: Pick<PrismaClient, 'whatsAppSession' | 'runtimeBinding'>;
  links: PrimaryDeviceLinks & Pick<OperatorConsoleWhatsAppLinkService, 'linkNewSession'>;
  device: Pick<PrimaryDeviceClient, 'hello' | 'inventory' | 'verifyInventory' | 'register' | 'registration' | 'submitCode' | 'submitPin' | 'cancelRegistration' | 'linkCode'>;
  /** Links the account's console WhatsApp Web workspace; without it onboarding links bot providers only. */
  workspace?: WorkspaceLinker | undefined;
  runtimes: Pick<OperatorConsoleAccountRuntimeService, 'startBot'>;
  audit: AuditLogger;
  log: (line: string) => void;
  clock?: PrimaryDeviceClock | undefined;
  timings?: Partial<PrimaryDeviceLinkTimings & { registrationPollMs: number; workspaceLinkMs: number }> | undefined;
}

/**
 * Connects a WhatsApp account to WABP from its number alone. The primary device registers the
 * number if it does not hold it yet (a person enters the 6-digit code WhatsApp sends them, and
 * the PIN if one is set), then every provider links as a device of the account: the device
 * types each pairing code itself. One onboarding runs at a time; the device does one thing at a
 * time. Creating a bot for the account stays a separate step.
 */
export class PrimaryDeviceOnboardingService {
  private readonly jobs = new Map<string, Job>();
  private readonly workspaceLinks = new Map<string, WorkspaceLinkView>();
  private readonly clock: PrimaryDeviceClock;
  private readonly timings: PrimaryDeviceLinkTimings & { registrationPollMs: number; workspaceLinkMs: number };

  constructor(private readonly deps: PrimaryDeviceOnboardingDeps) {
    this.clock = deps.clock ?? systemClock;
    this.timings = { ...DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS, registrationPollMs: 3_000, workspaceLinkMs: WORKSPACE_LINK_TIMEOUT_MS, ...deps.timings };
  }

  async start(raw: unknown): Promise<OnboardingView> {
    const parsed = startSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Enter the account number with its country code, and a name of up to 25 characters.');
    const digits = normalizePhoneNumber(parsed.data.phoneNumber);
    const number = primaryDeviceNumber(digits);
    if (!digits || !number) throw new OnboardingError(400, 'Enter the account number with its country code, e.g. +351 912 345 678.');
    const active = [...this.jobs.values()].find((job) => !isFinished(job.state));
    if (active) throw new OnboardingError(409, `The primary device is connecting ${active.displayName}. Wait until it finishes or cancel it.`);
    if (this.linkingWorkspace()) throw new OnboardingError(409, 'The primary device is linking a WhatsApp Web workspace. Wait until it finishes.');
    const now = new Date(this.clock.now()).toISOString();
    const job: Job = {
      id: randomUUID(),
      state: 'checking',
      phoneNumber: formattedPhoneNumber(digits) ?? digits,
      number,
      displayName: parsed.data.displayName,
      providers: [...ONBOARDING_PROVIDERS, ...(this.deps.workspace ? [CONSOLE_WORKSPACE_STEP] : [])]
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
      select: { account: { select: { phoneNumber: true } } }
    });
    const number = primaryDeviceNumber(normalizePhoneNumber(session?.account?.phoneNumber ?? ''));
    if (!number) throw new OnboardingError(404, 'The account has no number the primary device could link.');
    const now = new Date(this.clock.now()).toISOString();
    const link: WorkspaceLinkView = { whatsAppSessionId, state: 'linking', startedAt: now, updatedAt: now };
    this.workspaceLinks.set(whatsAppSessionId, link);
    void linkWorkspaceThroughPrimaryDevice(workspace, this.deps.device, { sessionId: whatsAppSessionId, number, closeOpenWorkspace: true },
      AbortSignal.timeout(this.timings.workspaceLinkMs))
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
      await this.ensureRegistered(job);
      await this.linkProviders(job);
      this.abortIfCanceled(job);
      await this.linkWorkspace(job);
      this.abortIfCanceled(job);
      const failed = job.providers.filter((p) => p.state !== 'linked');
      this.update(job, { state: 'done' });
      this.deps.log(`[primary-device] Connected ${job.displayName} (session ${job.whatsAppSessionId ?? '?'}): ${job.providers.map((p) => `${p.providerId} ${p.state}`).join(', ')}.`);
      await this.deps.audit.record({
        action: 'operator_console.whatsapp.account.onboarded',
        targetJson: { whatsAppSessionId: job.whatsAppSessionId, whatsAppAccountId: job.whatsAppAccountId },
        metadataJson: { via: 'primary-device', providers: job.providers.map((p) => ({ providerId: p.providerId, state: p.state })), incomplete: failed.length > 0 }
      }).catch(() => undefined);
    } catch (error) {
      if (job.cancel.signal.aborted) {
        this.update(job, { state: 'canceled' });
        return;
      }
      const message = error instanceof OnboardingError ? error.message : redactedErrorMessage(error);
      this.update(job, { state: 'failed', error: message });
      this.deps.log(`[primary-device] Connecting ${job.displayName} failed: ${message}`);
      if (job.whatsAppSessionId) await stopLinkerIfRunning(this.deps.links, job.whatsAppSessionId, this.clock, this.timings);
    }
  }

  /** The device holds the number as a registered account, registering it first if needed. */
  private async ensureRegistered(job: Job): Promise<void> {
    const hello = await this.deps.device.hello();
    if (!hello.device.reachable) throw new OnboardingError(503, 'The primary device is not reachable. Check that Waydroid is running.');
    let slot = (await this.deps.device.inventory()).slots.find((s) => s.number === job.number);
    if (!slot || slot.state !== 'registered') {
      // The record may be older than the device: read the device itself before registering.
      slot = (await this.deps.device.verifyInventory()).slots.find((s) => s.number === job.number) ?? slot;
    }
    this.abortIfCanceled(job);
    if (slot?.state === 'registered') return;
    if (slot?.state === 'banned') throw new OnboardingError(409, 'WhatsApp has banned this number on the primary device.');
    this.update(job, { state: 'registering' });
    let registration: Registration;
    try {
      registration = await this.deps.device.register(job.number, job.displayName, slot?.state === 'logged-out' ? slot.key : undefined);
    } catch (error) {
      if (error instanceof PrimaryDeviceRequestError && error.status === 409) {
        throw new OnboardingError(409, 'The primary device has no free WhatsApp slot for another account.');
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
          this.update(job, { state: 'code-required', code: { channel: registration.channel, destination: registration.destination } });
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

  private async linkProviders(job: Job): Promise<void> {
    this.update(job, { state: 'linking', code: undefined, retryMessage: undefined });
    const existing = await this.deps.db.whatsAppSession.findFirst({
      where: { account: { phoneNumber: job.number } },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, whatsAppAccountId: true }
    });
    let sessionId = existing?.id;
    let accountId = existing?.whatsAppAccountId ?? undefined;
    if (!sessionId) {
      const started = await this.deps.links.linkNewSession({
        phoneNumber: job.number,
        displayName: job.displayName,
        providerId: PRIMARY_PROVIDER,
        primaryProviderId: PRIMARY_PROVIDER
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
    const result = await linkWorkspaceThroughPrimaryDevice(this.deps.workspace, this.deps.device,
      { sessionId: job.whatsAppSessionId, number: job.number },
      AbortSignal.any([job.cancel.signal, AbortSignal.timeout(this.timings.workspaceLinkMs)]));
    this.setProvider(job, CONSOLE_WORKSPACE_STEP, result === 'linked' ? 'linked' : 'failed', result === 'linked' ? undefined : result);
  }

  private async linkEach(job: Job, sessionId: string, accountId: string, existing: boolean): Promise<void> {
    for (const provider of job.providers) {
      this.abortIfCanceled(job);
      if (provider.providerId === CONSOLE_WORKSPACE_STEP) continue;
      const current = providerView(await this.deps.links.sessionState(sessionId), provider.providerId);
      if (current?.linked === true) {
        this.setProvider(job, provider.providerId, 'linked');
        continue;
      }
      this.setProvider(job, provider.providerId, 'linking');
      const result = await linkProviderThroughPrimaryDevice(this.deps.links, {
        sessionId,
        providerId: provider.providerId,
        primaryProviderId: PRIMARY_PROVIDER,
        phoneNumber: job.number,
        whatsAppAccountId: accountId,
        // An earlier link left credentials WhatsApp no longer accepts: start the primary clean.
        freshPrimary: existing && current?.canUnlink === true
      }, this.clock, this.timings).catch((error) => `failed: ${redactedErrorMessage(error)}`);
      if (result === 'linked') {
        this.setProvider(job, provider.providerId, 'linked');
        continue;
      }
      this.setProvider(job, provider.providerId, 'failed', result);
      await stopLinkerIfRunning(this.deps.links, sessionId, this.clock, this.timings);
      if (provider.providerId === PRIMARY_PROVIDER) {
        throw new OnboardingError(502, `Linking the account failed (${result}). Its Transport Providers tab can link it by hand.`);
      }
    }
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
