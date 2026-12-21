import { observeRestriction } from '../transport/accountRestrictions';
import type { CompanionRoutes, CompanionView } from './companionRoutes';
import type { PrismaClient } from '@prisma/client';
import { primaryDeviceNumber, type PrimaryDeviceClient } from '../primaryDevice/client';
import type { AuditLogger } from '../audit/auditLog';
import {
  slotHolding,
  slotTakesAccount,
  type App,
  type Hello,
  type LinkedDevices,
  type Slot,
  type ViewportStatus
} from '../../../packages/primary-device-protocol/src';
import { formattedPhoneNumber, normalizePhoneNumber } from '../whatsapp/accountService';
import { redactedErrorMessage } from './primaryDeviceLinking';
import { WHATSAPP_CONNECTION_PROVIDER_ID } from './whatsappConnection';
import { APP_NAMES, OnboardingError, type OnboardingView, type PrimaryDeviceOnboardingService, type WorkspaceLinkView } from './primaryDeviceOnboarding';
import type { SeparateIdentities } from './primaryDeviceIdentities';
import type { ExitResult, PrimaryDeviceExits } from './primaryDeviceExits';
import {
  accountPlacementUpdateSchema, accountRequest, androidUserName, movedTo, nextView, placeAccount, placementPreviewSchema, placementUsers, placementView, policyUpdateSchema,
  PlacementPolicyError, slotHolders, type AccountPlacement, type AppSharing, type PlacementPolicyStore, type PlacementView
} from './primaryDevicePlacement';
import { parseRelinkState, relinkDecision, relinkRecordKey, RELINK_DAILY_LIMIT, RELINK_STATE_KEY } from './primaryDeviceRelinkSupervisor';

const DAY = 24 * 60 * 60_000;
/**
 * What the relink supervisor keeps linked: the WhatsApp connection. Records of any other provider are not shown.
 */
const RELINK_PROVIDERS = [WHATSAPP_CONNECTION_PROVIDER_ID] as const;

/** The console account a slot of the primary device holds. */

const SHARING_WORDS: Record<AppSharing, string> = { never: 'never', 'when-full': 'only when out of room', always: 'always' };
const IDENTITY_WORDS: Record<SeparateIdentities, string> = { never: 'never', 'until-full': 'until the pools run out', always: 'always' };
export interface PrimaryDeviceSlotAccount {
  whatsAppAccountId: string;
  /** The session the account's bot runs, else the newest one bound to the account. */
  whatsAppSessionId: string | null;
  displayName: string;
}

export interface PrimaryDeviceSlotView {
  key: string;
  androidUser: number;
  app: App;
  index: 1 | 2;
  state: Slot['state'];
  movedTo?: Pick<Slot, 'androidUser' | 'app'>;
  checkedAt: string | null;
  /** WhatsApp's profile name for the account, as the device last read it. */
  profileName: string | null;
  phoneNumber: string | null;
  account: PrimaryDeviceSlotAccount | null;
  /** A free slot that can take a new account now (the second account of an app needs the first). */
  takesAccount: boolean;
}

export type PrimaryDeviceActivityKind = 'idle' | 'step' | 'showing' | 'operator' | 'offline' | 'unknown';

/** What the device is doing now, in words an operator reads. */
export interface PrimaryDeviceActivity {
  kind: PrimaryDeviceActivityKind;
  text: string;
  /** The account the activity is about, when it is about one. */
  account?: PrimaryDeviceSlotAccount | undefined;
}

export interface PrimaryDeviceStatusView {
  available: boolean;
  /** Why the primary-device service could not be read; the rest of the answer is then partial. */
  problem?: string | undefined;
  revision: string | null;
  device: {
    reachable: boolean;
    booted: boolean;
    androidUsers: Array<{ id: number; running: boolean; label: string }>;
    apps: Array<{ app: App; name: string; version: string | null }>;
  } | null;
  activity: PrimaryDeviceActivity;
  viewport: { available: boolean; input: boolean; resizable: boolean; width: number; height: number } | null;
  slots: PrimaryDeviceSlotView[];
  capacity: Array<{ app: App; name: string; free: number; used: number; total: number }>;
  /** Where new accounts go, and what each Android user holds and can still take; null when it could not be read. */
  placement: PlacementView | null;
  /** The onboarding, connect or move running now. */
  job: OnboardingView | null;
  workspaceLink: WorkspaceLinkView | null;
  /** The newest jobs, running or finished, newest first. */
  recent: OnboardingView[];
  /** The device check an operator asked for: running, or how the last one ended. */
  check: DeviceCheckView | null;
}

export interface DeviceCheckView {
  state: 'checking' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string | undefined;
  error?: string | undefined;
}

export interface LinkedDevicesView {
  state: 'checking' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string | undefined;
  devices: LinkedDevices['devices'];
  error?: string | undefined;
}

export interface ProviderRelinkView {
  providerId: string;
  /** Automatic relinks in the last 24 hours. */
  attempts: number;
  limit: number;
  /** Relinks since the provider was last seen linked. */
  streak: number;
  lastResult?: string | undefined;
  lastAttemptAt?: string | undefined;
  /** When the next relink may run, while it has to wait. */
  nextAt?: string | undefined;
  waiting?: 'backoff' | 'daily-limit' | undefined;
}

/** The primary device's record of one console account. */
export interface PrimaryDeviceAccountView {
  companion?: CompanionView | null;
  /** False when this install has no primary device. */
  available: boolean;
  problem?: string | undefined;
  /** The slot that holds the account's number (registered, or where it was), or null. */
  slot: PrimaryDeviceSlotView | null;
  /** The app the account is in, while the device holds it. */
  app: App | null;
  /** Apps with a slot free for the account now. */
  moveTo: App[];
  moveDestination?: string;
  /** The account's own placement, and the app its new registrations go to by it. */
  placement: AccountPlacementView | null;
  /** The Android user that holds the account, with its kind, when the device says. */
  androidUserLabel?: string | undefined;
  /** The newest connect or move of this account, running or finished. */
  job: OnboardingView | null;
  /** Another account's job holds the device now. */
  busyWith?: string | undefined;
  relinks: ProviderRelinkView[];
  linkedDevices: LinkedDevicesView | null;
}

export interface AccountPlacementView extends AccountPlacement {
  /** The app a new registration of this account goes to: its own, else the policy's at 0 or 100 %; null, the share picks one. */
  effectiveApp: App | null;
  /** Whether it shares an app: its own setting, else the policy's. */
  effectiveSharing: AppSharing;
  /** The policy's share of accounts in WhatsApp Business and its sharing setting, which the account's entry overrides. */
  businessShare: number;
  policySharing: AppSharing;
  /** Separate identities: anything but `never` decides app sharing (effectiveSharing). */
  separateIdentities: SeparateIdentities;
  /** The policy's revision, for a change to this account's entry. */
  revision: number;
}

export interface PrimaryDeviceManagementDeps {
  companions?: CompanionRoutes | null;
  db: Pick<PrismaClient, 'whatsAppAccount' | 'whatsAppSession' | 'runtimeBinding' | 'botSetting'> & Partial<Pick<PrismaClient, 'accountRestriction'>>;
  device: Pick<PrimaryDeviceClient, 'hello' | 'inventory' | 'verifyInventory' | 'linkedDevices' | 'viewport'>;
  onboarding: Pick<PrimaryDeviceOnboardingService, 'running' | 'latestFor' | 'recent' | 'workspaceLinking' | 'placement' | 'identityContext'>;
  audit?: Pick<AuditLogger, 'record'> | undefined;
  /** Exits for identities of their own, managed through the host (primaryDeviceExits.ts); absent without its folder. */
  exits?: Pick<PrimaryDeviceExits, 'add' | 'key' | 'remove' | 'settings'> | null | undefined;
  log: (line: string) => void;
  now?: () => number;
}

/**
 * The primary device as operators manage it: whether it runs and what it does now, which account each of its
 * WhatsApp slots holds, and two device steps an operator may ask for (reading the slots again, listing an
 * account's linked devices). Both steps hold the device for a minute or two, like any of its own steps: viewers
 * on Primary move to Web meanwhile. Connecting, linking and moving accounts stay with the onboarding service.
 */
/** A name a person gave, not a number or an empty string. */
function readableName(value: string | null | undefined): string | null {
  const name = value?.trim();
  return name && !/^[+\d\s().-]+$/.test(name) ? name : null;
}

export class PrimaryDeviceManagementService {
  private readonly now: () => number;
  private check: (DeviceCheckView & { run?: Promise<void> | undefined }) | null = null;
  private readonly linkedDevices = new Map<string, LinkedDevicesView>();
  private hello: { at: number; value: Hello | null } | null = null;

  constructor(private readonly deps: PrimaryDeviceManagementDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Read the sidecar's recorded slots without opening the phone or verifying accounts. */
  async accountInventory() {
    const inventory = await this.deps.device.inventory();
    const slots = await this.slotViews(inventory.slots);
    const holders = new Map(slots.flatMap(slot => slot.account ? [[slot.key, slot.account.whatsAppAccountId] as const] : []));
    // Keep recorded registrations visible when the device or policy is unavailable.
    const preview = await this.previewPlacement({}, inventory.slots, holders).catch(() => null);
    return { available: true, slots, preview };
  }

  /** A forecast only. Never verify the apps, publish an identity plan, reserve an exit or save a draft. */
  async previewPlacement(raw: unknown, recorded?: Slot[], knownHolders?: Map<string, string>) {
    const input = placementPreviewSchema.safeParse(raw);
    if (!input.success) throw new OnboardingError(400, 'Invalid placement settings.');
    const { policy: draft, app } = input.data;
    const [hello, current, slots] = await Promise.all([
      this.cachedHello(), this.placement.read(), recorded ?? this.deps.device.inventory().then(result => result.slots)
    ]);
    if (!hello) throw new OnboardingError(503, 'Device status is unavailable.');
    if (draft && draft.revision !== current.revision) {
      throw new OnboardingError(409, 'Placement rules changed. Reopen the editor to see the latest rules.');
    }
    const policy = { ...current, ...draft, separateIdentities: draft?.separateIdentities ?? current.separateIdentities };
    const users = placementUsers(hello, slots);
    const request = accountRequest(policy, null, app);
    const identities = await this.deps.onboarding.identityContext(slots, users, policy, false, request);
    const holders = knownHolders ?? await slotHolders(this.deps.db, slots);
    const result = placeAccount(slots, users, policy, request, holders, identities?.plan);
    const target = result.slot;
    const sharing = target && slots.find(slot => slot.androidUser === target.androidUser && slot.app === target.app
      && slot.state === 'registered');
    const activity = this.activity(hello, null, [], this.deps.onboarding.running(), this.deps.onboarding.workspaceLinking());
    return { next: nextView(result), shared: Boolean(sharing), activity, businessShare: policy.businessShare };
  }

  async status(): Promise<PrimaryDeviceStatusView> {
    const job = this.deps.onboarding.running();
    const workspaceLink = this.deps.onboarding.workspaceLinking();
    const base: PrimaryDeviceStatusView = {
      available: true, revision: null, device: null, viewport: null, slots: [], capacity: [], placement: null,
      activity: { kind: 'unknown', text: 'Not known' },
      job, workspaceLink, recent: this.deps.onboarding.recent(), check: this.checkView()
    };
    let hello: Hello;
    try {
      hello = await this.deps.device.hello();
    } catch (error) {
      return { ...base, problem: `The primary-device service did not answer (${redactedErrorMessage(error)}).`,
        activity: { kind: 'offline', text: 'The primary-device service does not answer' } };
    }
    const [inventory, viewport, policy] = await Promise.all([
      this.deps.device.inventory().then((value) => value.slots).catch((error: unknown) => redactedErrorMessage(error)),
      this.deps.device.viewport().catch(() => null),
      this.placement.read().catch(() => null)
    ]);
    const slots = typeof inventory === 'string' ? [] : await this.slotViews(inventory);
    const apps: App[] = ['whatsapp', 'business'];
    const users = placementUsers(hello, typeof inventory === 'string' ? [] : inventory);
    let placement: PlacementView | null = null;
    if (policy && typeof inventory !== 'string') {
      const holders = await slotHolders(this.deps.db, inventory);
      const identities = await this.deps.onboarding.identityContext(inventory, users, policy);
      placement = placementView(inventory, users, policy, await this.accountNames([...new Set([...Object.keys(policy.accounts), ...holders.values()])]),
        holders, identities);
    }
    return {
      ...base,
      ...(typeof inventory === 'string' ? { problem: `The primary device's accounts could not be read (${inventory}).` } : {}),
      revision: hello.revision,
      device: {
        reachable: hello.device.reachable,
        booted: hello.device.booted,
        androidUsers: hello.device.androidUsers.map((user) => ({
          id: user.id, running: user.running, label: androidUserName(users.find((known) => known.id === user.id) ?? { id: user.id, kind: 'unknown' })
        })),
        apps: [
          { app: 'whatsapp', name: APP_NAMES.whatsapp, version: hello.device.whatsappVersion },
          ...(hello.device.businessVersion !== undefined ? [{ app: 'business' as const, name: APP_NAMES.business, version: hello.device.businessVersion }] : [])
        ]
      },
      activity: this.activity(hello, viewport, slots, job, workspaceLink),
      viewport: viewport ? { available: viewport.available, input: viewport.input, resizable: viewport.resizable, width: viewport.width, height: viewport.height } : null,
      slots,
      placement,
      capacity: apps.filter((app) => slots.some((slot) => slot.app === app)).map((app) => {
        const own = slots.filter((slot) => slot.app === app);
        return { app, name: APP_NAMES[app], free: own.filter((slot) => slot.state === 'free').length,
          used: own.filter((slot) => slot.state === 'registered' || slot.state === 'registering').length, total: own.length };
      })
    };
  }

  /**
   * Reads the slots from the device itself instead of the service's record: which account each app holds now,
   * after someone used the device by hand or WhatsApp logged an account out. Runs in the background.
   */
  startCheck(): DeviceCheckView {
    if (this.check?.state === 'checking') return this.checkView()!;
    this.refuseWhileBusy();
    const check: DeviceCheckView & { run?: Promise<void> | undefined } = { state: 'checking', startedAt: this.iso() };
    this.check = check;
    check.run = this.deps.device.verifyInventory()
      .then(() => {
        Object.assign(check, { state: 'done', finishedAt: this.iso() });
        this.deps.log('[primary-device] An operator checked the primary device\'s accounts.');
      })
      .catch((error: unknown) => {
        Object.assign(check, { state: 'failed', finishedAt: this.iso(), error: redactedErrorMessage(error) });
        this.deps.log(`[primary-device] Checking the primary device's accounts failed: ${redactedErrorMessage(error)}`);
      })
      .finally(() => { check.run = undefined; });
    return this.checkView()!;
  }

  async account(whatsAppSessionId: string): Promise<PrimaryDeviceAccountView> {
    const number = await this.sessionNumber(whatsAppSessionId);
    const accountId = await this.sessionAccountId(whatsAppSessionId);
    const policy = await this.placement.read().catch(() => null);
    const own = policy && accountId ? policy.accounts[accountId] : undefined;
    const request = policy ? accountRequest(policy, accountId) : null;
    const empty: PrimaryDeviceAccountView = {
      available: true, slot: null, app: null, moveTo: [],
      companion: this.deps.companions ? await this.deps.companions.view(accountId, whatsAppSessionId) : null,
      placement: policy && request && accountId ? {
        ...own, effectiveApp: request.app ?? (policy.businessShare >= 100 ? 'business' : policy.businessShare <= 0 ? 'whatsapp' : null), effectiveSharing: request.appSharing,
        businessShare: policy.businessShare, policySharing: policy.appSharing, separateIdentities: policy.separateIdentities, revision: policy.revision
      } : null,
      job: number ? this.deps.onboarding.latestFor(number) : null,
      relinks: await this.relinks(whatsAppSessionId), linkedDevices: this.linkedDevicesView(whatsAppSessionId)
    };
    const running = this.deps.onboarding.running();
    if (running && running.whatsAppSessionId !== whatsAppSessionId && running.phoneNumber !== (number ? formattedPhoneNumber(number) : null)) {
      empty.busyWith = `The primary device is ${running.moveTo ? 'moving' : 'connecting'} ${running.displayName}.`;
    }
    if (!number) return empty;
    let slots: Slot[];
    try {
      slots = (await this.deps.device.inventory()).slots;
    } catch (error) {
      return { ...empty, problem: `The primary-device service did not answer (${redactedErrorMessage(error)}).` };
    }
    const held = slotHolding(slots, number);
    if (!held) return empty;
    const [slot] = await this.slotViews([held], slots);
    const registered = held.state === 'registered';
    const hello = await this.cachedHello();
    const users = placementUsers(hello, slots);
    const user = users.find((candidate) => candidate.id === held.androidUser);
    const app = held.app === 'business' ? 'whatsapp' : 'business';
    const move = registered && policy && request
      ? placeAccount(slots, users, policy, { app, otherApp: false, nearUser: held.androidUser, appSharing: request.appSharing },
        await slotHolders(this.deps.db, slots), (await this.deps.onboarding.identityContext(slots, users, policy, false, { app, otherApp: false }))?.plan)
      : null;
    return {
      ...empty,
      slot: slot ?? null,
      app: registered ? held.app : null,
      moveTo: move?.slot ? [app] : [],
      ...(move?.slot ? { moveDestination: androidUserName(move.user) } : {}),
      ...(user ? { androidUserLabel: androidUserName(user) } : {})
    };
  }

  /** Changes where new accounts go: the share of them in WhatsApp Business, app sharing, and separate identities. */
  /** Exits, for any provider: added from a config (sealed for the host), a key the host makes, removed, settings. */
  async addExit(raw: unknown): Promise<ExitResult> {
    return this.exits().add(raw);
  }

  async makeExitKey(raw: unknown): Promise<ExitResult> {
    return this.exits().key(raw);
  }

  async removeExit(name: string): Promise<ExitResult> {
    return this.exits().remove(name);
  }

  async updateExitSettings(raw: unknown): Promise<ExitResult> {
    return this.exits().settings(raw);
  }

  private exits(): NonNullable<PrimaryDeviceManagementDeps['exits']> {
    if (!this.deps.exits) throw new OnboardingError(404, 'This console cannot reach the host\'s exits (no primary-device folder).');
    return this.deps.exits;
  }

  async updatePolicy(raw: unknown): Promise<PlacementView | null> {
    const parsed = policyUpdateSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Choose the share of accounts in WhatsApp Business (0 to 100 %), whether accounts share an app, and separate identities.');
    const next = await this.placement.update(parsed.data.revision, (current) => ({
      businessShare: parsed.data.businessShare, appSharing: parsed.data.appSharing,
      separateIdentities: parsed.data.separateIdentities ?? current.separateIdentities, accounts: current.accounts
    })).catch(rethrowPolicyError);
    this.deps.log(`[primary-device] Placement policy changed: ${next.businessShare} % of accounts in ${APP_NAMES.business}, app sharing ${SHARING_WORDS[next.appSharing]}, `
      + `separate identities ${IDENTITY_WORDS[next.separateIdentities]}.`);
    await this.deps.audit?.record({
      action: 'operator_console.primary_device.placement_changed',
      targetJson: { setting: 'primaryDevice.placement' },
      metadataJson: { businessShare: next.businessShare, appSharing: next.appSharing, separateIdentities: next.separateIdentities, revision: next.revision }
    }).catch(() => undefined);
    await this.deps.companions?.sync().catch(() => this.deps.log('[primary-device] Companion policy publish deferred.'));
    return (await this.status()).placement;
  }

  /** A phone outside the managed device can have an explicit companion exit. */
  async updateCompanionExit(sessionId: string, raw: unknown): Promise<PrimaryDeviceAccountView> {
    const accountId = await this.sessionAccountId(sessionId);
    if (!this.deps.companions || !await this.deps.db.whatsAppSession.findUnique({ where: { id: sessionId }, select: { id: true } })) {
      throw new OnboardingError(404, 'Companion routes unavailable.');
    }
    const number = await this.sessionNumber(sessionId);
    const slots = (await this.deps.device.inventory()).slots;
    if (number && slotHolding(slots, number)?.state === 'registered') {
      throw new OnboardingError(409, 'This account inherits the route of its registered primary.');
    }
    await this.deps.companions.setManual(accountId, sessionId, raw);
    await this.deps.audit?.record({ action: 'operator_console.primary_device.companion_exit_changed', targetJson: { accountId, sessionId } });
    return this.account(sessionId);
  }

  async updateAccountPlacement(whatsAppSessionId: string, raw: unknown): Promise<PrimaryDeviceAccountView> {
    const parsed = accountPlacementUpdateSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new OnboardingError(400, 'Choose the account\'s WhatsApp app and app sharing.');
    const accountId = await this.sessionAccountId(whatsAppSessionId);
    if (!accountId) throw new OnboardingError(404, 'The account was not found.');
    let entry: AccountPlacement = {};
    const next = await this.placement.update(parsed.data.revision, (current) => {
      // A page from before app sharing sends none: the account keeps the setting it has.
      const appSharing = parsed.data.appSharing === undefined ? current.accounts[accountId]?.appSharing : parsed.data.appSharing ?? undefined;
      entry = {
        ...(parsed.data.app ? { app: parsed.data.app } : {}),
        ...(parsed.data.otherApp ? { otherApp: true } : {}),
        ...(appSharing ? { appSharing } : {})
      };
      const accounts = { ...current.accounts };
      if (Object.keys(entry).length) accounts[accountId] = entry;
      else delete accounts[accountId];
      return { businessShare: current.businessShare, appSharing: current.appSharing, separateIdentities: current.separateIdentities, accounts };
    }).catch(rethrowPolicyError);
    this.deps.log(`[primary-device] Placement of an account changed (session ${whatsAppSessionId}): ${entry.app ? APP_NAMES[entry.app] : 'the policy\'s share'}${entry.otherApp ? ', or the other app when full' : ''}${entry.appSharing ? `, app sharing ${SHARING_WORDS[entry.appSharing]}` : ''}.`);
    await this.deps.audit?.record({
      action: 'operator_console.primary_device.account_placement_changed',
      targetJson: { whatsAppSessionId, whatsAppAccountId: accountId },
      metadataJson: { app: entry.app ?? null, otherApp: Boolean(entry.otherApp), appSharing: entry.appSharing ?? null, revision: next.revision }
    }).catch(() => undefined);
    return this.account(whatsAppSessionId);
  }

  /** Lists the account's linked devices from WhatsApp on the primary device. Runs in the background. */
  async startLinkedDevices(whatsAppSessionId: string): Promise<LinkedDevicesView> {
    const current = this.linkedDevices.get(whatsAppSessionId);
    if (current?.state === 'checking') return { ...current };
    this.refuseWhileBusy();
    const number = await this.sessionNumber(whatsAppSessionId);
    if (!number) throw new OnboardingError(404, 'The account has no number the primary device could look up.');
    const view: LinkedDevicesView = { state: 'checking', startedAt: this.iso(), devices: current?.devices ?? [] };
    this.linkedDevices.set(whatsAppSessionId, view);
    void this.deps.device.linkedDevices(number)
      .then((result) => Object.assign(view, { state: 'done', finishedAt: this.iso(), devices: result.devices }))
      .catch((error: unknown) => Object.assign(view, { state: 'failed', finishedAt: this.iso(), error: redactedErrorMessage(error) }));
    return { ...view };
  }

  private refuseWhileBusy(): void {
    const running = this.deps.onboarding.running();
    if (running) throw new OnboardingError(409, `The primary device is ${running.moveTo ? 'moving' : 'connecting'} ${running.displayName}. Try again when it finishes.`);
    if (this.deps.onboarding.workspaceLinking()) throw new OnboardingError(409, 'The primary device is linking a WhatsApp Web workspace. Try again when it finishes.');
    if (this.check?.state === 'checking') throw new OnboardingError(409, 'The primary device is checking its accounts. Try again when it finishes.');
    if ([...this.linkedDevices.values()].some((view) => view.state === 'checking')) {
      throw new OnboardingError(409, 'The primary device is listing an account\'s linked devices. Try again when it finishes.');
    }
  }

  private activity(hello: Hello, viewport: ViewportStatus | null, slots: PrimaryDeviceSlotView[], job: OnboardingView | null,
    workspaceLink: WorkspaceLinkView | null): PrimaryDeviceActivity {
    if (!hello.device.reachable) return { kind: 'offline', text: 'Not reachable: Android is not running' };
    if (!hello.device.booted) return { kind: 'offline', text: 'Android is starting' };
    if (job) {
      return { kind: 'step', text: job.moveTo ? `Moving ${job.displayName} to ${APP_NAMES[job.moveTo]}` : `Connecting ${job.displayName}` };
    }
    if (workspaceLink) {
      const account = slots.find((slot) => slot.account?.whatsAppSessionId === workspaceLink.whatsAppSessionId)?.account;
      return { kind: 'step', text: `Linking WhatsApp Web for ${account?.displayName ?? 'an account'}`, ...(account ? { account } : {}) };
    }
    if (this.check?.state === 'checking') return { kind: 'step', text: 'Checking which accounts it holds' };
    const listing = [...this.linkedDevices.entries()].find(([, view]) => view.state === 'checking');
    if (listing) {
      const account = slots.find((slot) => slot.account?.whatsAppSessionId === listing[0])?.account;
      return { kind: 'step', text: `Listing the linked devices of ${account?.displayName ?? 'an account'}`, ...(account ? { account } : {}) };
    }
    const holder = hello.holder !== undefined ? hello.holder : hello.busy ? 'journey' : null;
    const shown = viewport?.session ? slots.find((slot) => slot.key === viewport.session?.slot)?.account : undefined;
    if (holder === 'journey') return { kind: 'step', text: 'Running a background step (linking, a check or a backup)' };
    if (holder === 'viewport-control' || viewport?.session?.control) {
      return { kind: 'operator', text: `An operator is using ${shown?.displayName ?? 'an account'} on Primary`, ...(shown ? { account: shown } : {}) };
    }
    if (holder === 'viewport-show' || viewport?.session) {
      return { kind: 'showing', text: `Showing ${shown?.displayName ?? 'an account'} on Primary`, ...(shown ? { account: shown } : {}) };
    }
    return { kind: 'idle', text: 'Idle' };
  }

  private async slotViews(slots: readonly Slot[], all: readonly Slot[] = slots): Promise<PrimaryDeviceSlotView[]> {
    const accounts = await this.accountsByNumber(slots.flatMap((slot) => (slot.number ? [slot.number] : [])));
    const accountRestriction = this.deps.db.accountRestriction;
    if (accountRestriction) for (const slot of slots) {
      if (!slot.number || !slot.notice || slotHolding([...all], slot.number)?.key !== slot.key) continue;
      const account = accounts.get(slot.number);
      if (account) await observeRestriction({ accountRestriction }, account.whatsAppAccountId, { ...slot.notice, source: 'primary' });
    }
    return [...slots]
      .sort((a, b) => a.androidUser - b.androidUser || (a.app === b.app ? 0 : a.app === 'whatsapp' ? -1 : 1) || a.index - b.index)
      .map((slot) => {
        const destination = movedTo(all, slot);
        return {
          key: slot.key,
          androidUser: slot.androidUser,
          app: slot.app,
          index: slot.index,
          state: slot.state,
          ...(destination ? { movedTo: destination } : {}),
          checkedAt: slot.checkedAt,
          profileName: slot.profileName,
          phoneNumber: slot.number ? formattedPhoneNumber(slot.number) : null,
          account: slot.number ? accounts.get(slot.number) ?? null : null,
          takesAccount: slotTakesAccount([...all], slot)
        };
      });
  }

  /** Console accounts by their number (E.164 digits), with the session their bot runs. */
  private async accountsByNumber(numbers: string[]): Promise<Map<string, PrimaryDeviceSlotAccount>> {
    const result = new Map<string, PrimaryDeviceSlotAccount>();
    if (!numbers.length) return result;
    const wanted = new Set(numbers);
    const accounts = await this.deps.db.whatsAppAccount.findMany({
      where: { phoneNumber: { not: null } },
      select: {
        id: true, displayName: true, phoneNumber: true,
        runtimeBinding: { select: { whatsAppSessionId: true, displayName: true } },
        sessions: { orderBy: { updatedAt: 'desc' }, take: 1, select: { id: true } }
      }
    });
    for (const account of accounts) {
      const number = primaryDeviceNumber(normalizePhoneNumber(account.phoneNumber));
      if (!number || !wanted.has(number)) continue;
      result.set(number, {
        whatsAppAccountId: account.id,
        whatsAppSessionId: account.runtimeBinding?.whatsAppSessionId ?? account.sessions[0]?.id ?? null,
        // The account's own name first: a binding's name is often just the number it was created with.
        displayName: readableName(account.displayName) ?? readableName(account.runtimeBinding?.displayName) ?? (formattedPhoneNumber(number) || number)
      });
    }
    return result;
  }

  /**
   * The device's hello, at most 10 s old: each one runs three shell commands on the device, and an account page polls
   * every 3 s while the device works on the account.
   */
  private async cachedHello(): Promise<Hello | null> {
    if (this.hello && this.now() - this.hello.at < 10_000) return this.hello.value;
    const value = await this.deps.device.hello().catch(() => null);
    this.hello = { at: this.now(), value };
    return value;
  }

  private get placement(): PlacementPolicyStore {
    return this.deps.onboarding.placement;
  }

  /** The WhatsApp account of a session: its own, else the one its bot runs. */
  private async sessionAccountId(whatsAppSessionId: string): Promise<string | null> {
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { whatsAppAccountId: true, runtimeBindings: { select: { whatsAppAccountId: true }, take: 1 } }
    });
    return session?.whatsAppAccountId ?? session?.runtimeBindings?.[0]?.whatsAppAccountId ?? null;
  }

  /** Names of the accounts the policy has entries for. */
  private async accountNames(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const accounts = await this.deps.db.whatsAppAccount.findMany({
      where: { id: { in: ids } },
      select: { id: true, displayName: true, phoneNumber: true, runtimeBinding: { select: { displayName: true } } }
    });
    return new Map(accounts.filter((account) => ids.includes(account.id)).map((account) => [account.id,
      readableName(account.displayName) ?? readableName(account.runtimeBinding?.displayName) ?? (formattedPhoneNumber(normalizePhoneNumber(account.phoneNumber) ?? '') || 'Unnamed account')]));
  }

  private async sessionNumber(whatsAppSessionId: string): Promise<string | null> {
    const session = await this.deps.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { account: { select: { phoneNumber: true } }, runtimeBindings: { select: { account: { select: { phoneNumber: true } } }, take: 1 } }
    });
    const phone = session?.account?.phoneNumber ?? session?.runtimeBindings?.[0]?.account?.phoneNumber ?? null;
    return primaryDeviceNumber(normalizePhoneNumber(phone));
  }

  private async relinks(whatsAppSessionId: string): Promise<ProviderRelinkView[]> {
    const row = await this.deps.db.botSetting.findUnique({ where: { key: RELINK_STATE_KEY } }).catch(() => null);
    const state = parseRelinkState(row?.valueJson);
    const now = this.now();
    return RELINK_PROVIDERS.flatMap((providerId) => {
      const record = state.providers[relinkRecordKey(whatsAppSessionId, providerId)];
      if (!record) return [];
      const attempts = record.attempts.map((t) => Date.parse(t)).filter((t) => Number.isFinite(t) && now - t < DAY);
      if (!attempts.length && !record.streak) return [];
      const decision = relinkDecision(record, now);
      return [{
        providerId,
        attempts: attempts.length,
        limit: RELINK_DAILY_LIMIT,
        streak: record.streak,
        ...(record.lastResult ? { lastResult: record.lastResult } : {}),
        ...(attempts.length ? { lastAttemptAt: new Date(Math.max(...attempts)).toISOString() } : {}),
        ...(decision.due ? {} : { nextAt: new Date(decision.nextAt).toISOString(), waiting: decision.reason })
      }];
    });
  }

  private linkedDevicesView(whatsAppSessionId: string): LinkedDevicesView | null {
    const view = this.linkedDevices.get(whatsAppSessionId);
    return view ? { ...view, devices: view.devices.map((device) => ({ ...device })) } : null;
  }

  private checkView(): DeviceCheckView | null {
    if (!this.check) return null;
    const { run: _run, ...view } = this.check;
    return { ...view };
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

function rethrowPolicyError(error: unknown): never {
  if (error instanceof PlacementPolicyError) throw new OnboardingError(error.statusCode, error.message);
  throw error;
}
