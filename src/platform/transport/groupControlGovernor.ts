import type { RoutedTransportMethodName } from './capabilities';
import type { TrafficLimitBounds } from './trafficLimitBounds';
import {
  GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS,
  GROUP_CONTROL_COOLDOWN_STORE_RETRY_BACKOFF_MS,
  adaptiveCooldown,
  type GroupControlCooldownState,
  type GroupControlCooldownStore
} from './groupControlCooldownStore';
import { MemoryGroupControlBudgetStore, type GroupControlBucketPolicy, type GroupControlBudgetStore, type GroupControlPaceClass } from './groupControlBudgetStore';
import { TransportRateLimitError, findTransportRateLimitError } from './transportErrors';
import { consumeTransportRateLimitObservation } from './transportRateLimitObservation';
import { paceReserve, type PaceTier } from './pace';

export type TransportGroupControlPolicy =
  | { lane: 'bypass' }
  | { lane: 'group_control'; priority: 'mutation' | 'read' };

const BYPASS = { lane: 'bypass' } as const;
const GROUP_MUTATION = { lane: 'group_control', priority: 'mutation' } as const;
const GROUP_READ = { lane: 'group_control', priority: 'read' } as const;

/**
 * Exhaustive platform traffic ownership. Adding a TransportAdapter method
 * requires deciding here whether it competes for WhatsApp group-control IO.
 */
export const TRANSPORT_GROUP_CONTROL_POLICIES = {
  operateContact: GROUP_MUTATION,
  operateNativeAccount: GROUP_MUTATION,
  canRenderNativeCarousel: BYPASS,
  sendNativeWebMessage: BYPASS,
  operateNativeContact: GROUP_MUTATION,
  operateNativeChatSettings: GROUP_MUTATION,
  operateNativeGroupSettings: GROUP_MUTATION,
  operateChat: GROUP_MUTATION,
  start: BYPASS,
  stop: BYPASS,
  requestPairingCode: BYPASS,
  unpair: BYPASS,
  sendNativePrompt: BYPASS,
  sendNativeAlbumPart: BYPASS,
  subscribeChatPresence: BYPASS,
  sendText: BYPASS,
  sendPoll: BYPASS,
  getPollSendReceipt: BYPASS,
  releasePollSendReceipt: BYPASS,
  releasePollSendReceiptsByOwner: BYPASS,
  reactivatePollSendHistoryOwner: BYPASS,
  getPrivateProbeStatuses: BYPASS,
  getPollVotes: BYPASS,
  voteInPoll: BYPASS,
  deleteArchiveShadows: BYPASS,
  pruneArchiveShadows: BYPASS,
  syncChatHistory: BYPASS,
  prepareChatHistoryForArchive: BYPASS,
  getChatMessages: BYPASS,
  getChatHistoryForArchive: BYPASS,
  getPendingObjectStateUpdates: BYPASS,
  acknowledgeObjectStateUpdates: BYPASS,
  getQuotedMessageChain: BYPASS,
  sendMedia: BYPASS,
  sendStickerPack: BYPASS,
  sendContacts: BYPASS,
  sendDocument: BYPASS,
  downloadMedia: BYPASS,
  downloadProfilePicture: GROUP_READ,
  readProfilePicture: GROUP_READ,
  deleteMessage: BYPASS,
  markMessageRead: BYPASS,
  editMessage: BYPASS,
  pinMessage: BYPASS,
  unpinMessage: BYPASS,
  getCurrentBotWid: BYPASS,
  setAccountDisplayName: GROUP_MUTATION,
  getContactAliases: BYPASS,
  getKnownGroups: GROUP_READ,
  getCommunityLinkedGroups: GROUP_READ,
  listCommunityGroupSuggestions: GROUP_READ,
  operateCommunitySuggestions: GROUP_MUTATION,
  rejectCommunityGroupSuggestion: GROUP_MUTATION,
  getKnownContacts: BYPASS,
  getBusinessCatalog: GROUP_READ,
  getKnownChats: BYPASS,
  getArchiveRecoveryMessages: BYPASS,
  isKnownContact: BYPASS,
  // Account changes (app state) are changes like group ones: human pace.
  saveContactToAddressBook: GROUP_MUTATION,
  setFavoriteStickers: GROUP_MUTATION,
  listFavoriteStickers: BYPASS,
  getFavoriteSticker: BYPASS,
  getAppStateStatus: BYPASS,
  listQuickReplies: BYPASS,
  // Asks WhatsApp's servers about people whose names it doesn't know yet (usync): a lookup, human pace.
  getUserProfileNames: GROUP_READ,
  createGroup: GROUP_MUTATION,
  createCommunitySubgroupCandidate: GROUP_MUTATION,
  createCommunity: GROUP_MUTATION,
  deactivateCommunity: GROUP_MUTATION,
  getGroupMetadataSnapshot: GROUP_READ,
  getGroupParticipants: GROUP_READ,
  getGroupParticipantSnapshot: GROUP_READ,
  getGroupCapabilities: GROUP_READ,
  getGroupMembershipRequests: GROUP_READ,
  joinGroupByInvite: GROUP_MUTATION,
  // This only checks a local WhatsApp Web feature flag. It must not occupy the
  // stable socket group-control lane while Web is starting or degraded.
  canSendGroupHistoryBundle: BYPASS,
  sendGroupHistoryBundle: BYPASS,
  addParticipant: GROUP_MUTATION,
  claimRequiredGroupCreatorAdd: BYPASS,
  addRequiredGroupCreatorOnce: GROUP_MUTATION,
  addParticipantsWithHistory: GROUP_MUTATION,
  removeParticipant: GROUP_MUTATION,
  promoteParticipant: GROUP_MUTATION,
  demoteParticipant: GROUP_MUTATION,
  setGroupMemberTag: GROUP_MUTATION,
  approveMembershipRequest: GROUP_MUTATION,
  rejectMembershipRequest: GROUP_MUTATION,
  setGroupMessagesAdminsOnly: GROUP_MUTATION,
  setGroupInfoAdminsOnly: GROUP_MUTATION,
  setGroupAddMembersAdminsOnly: GROUP_MUTATION,
  setGroupInviteLinkAdminsOnly: GROUP_MUTATION,
  setGroupMembershipApprovalMode: GROUP_MUTATION,
  setGroupDisappearingMessages: GROUP_MUTATION,
  reconcileGroupSettings: GROUP_MUTATION,
  setGroupReportToAdminMode: GROUP_MUTATION,
  setGroupHistoryShareMode: GROUP_MUTATION,
  setCommunityMemberAddEveryoneAllowed: GROUP_MUTATION,
  setCommunityGroupCreateEveryoneAllowed: GROUP_MUTATION,
  setGroupSubject: GROUP_MUTATION,
  setGroupDescription: GROUP_MUTATION,
  setGroupPicture: GROUP_MUTATION,
  deleteGroupPicture: GROUP_MUTATION,
  getGroupInviteCode: GROUP_READ,
  revokeGroupInvite: GROUP_MUTATION,
  probeCommunitySubgroupLink: GROUP_READ,
  rearmNeverAttemptedCommunitySubgroupLink: GROUP_MUTATION,
  clearCommunityPendingInviteV4Participants: GROUP_MUTATION,
  linkCommunityGroup: GROUP_MUTATION,
  unlinkCommunityGroup: GROUP_MUTATION,
  leaveGroup: GROUP_MUTATION,
  deleteChat: GROUP_MUTATION,
  sendScheduledEvent: BYPASS
} as const satisfies Record<RoutedTransportMethodName, TransportGroupControlPolicy>;

export interface GroupControlGovernorPolicy {
  mutationSpacingMs: number;
  readSpacingMs: number;
  spacingJitterMs: number;
  baseCooldownMs: number;
  maxCooldownMs: number;
  cooldownJitterMs: number;
  strikeResetAfterMs: number;
  maxEligibilityWaitMs: number;
  /**
   * Pace by rate (user 12-09): one token bucket per class (pace.ts). The interval is the long-run pace (one call per
   * interval), the burst how many may go back to back after a quiet spell.
   */
  lookupIntervalMs: number;
  lookupBurst: number;
  changeIntervalMs: number;
  changeBurst: number;
  createIntervalMs: number;
  createBurst: number;
  /** Minimum time between two group or community creations. */
  createSpacingMs: number;
  contactSaveIntervalMs: number;
  contactSaveBurst: number;
  /** Pace gate (user 12-09, no exceptions): media downloads (incoming media, sticker images). */
  mediaIntervalMs: number;
  mediaBurst: number;
  /** Read receipts ("blue ticks"). */
  firstReaderMinMs: number;
  firstReaderMaxMs: number;
  nextReaderMinMs: number;
  nextReaderMaxMs: number;
  receiptIntervalMs: number;
  receiptBurst: number;
  /** Presence: "typing…" and "recording…". */
  presenceIntervalMs: number;
  presenceBurst: number;
}

/** Burst sizes, not durations: a slower preset divides them instead of multiplying. */
export const GROUP_CONTROL_BUDGET_KEYS = ['lookupBurst', 'changeBurst', 'createBurst', 'contactSaveBurst', 'mediaBurst', 'receiptBurst',
  'presenceBurst'] as const satisfies ReadonlyArray<keyof GroupControlGovernorPolicy>;

/** Pace keys of the policy (user 12-09): a policy saved before them takes its preset's values for them. */
export const GROUP_CONTROL_PACE_KEYS = ['lookupIntervalMs', 'lookupBurst', 'changeIntervalMs', 'changeBurst', 'createIntervalMs', 'createBurst',
  'createSpacingMs', 'contactSaveIntervalMs', 'contactSaveBurst', 'mediaIntervalMs', 'mediaBurst', 'firstReaderMinMs', 'firstReaderMaxMs', 'nextReaderMinMs', 'nextReaderMaxMs', 'receiptIntervalMs', 'receiptBurst',
  'presenceIntervalMs', 'presenceBurst'] as const satisfies ReadonlyArray<keyof GroupControlGovernorPolicy>;

/** Hourly and daily budgets replaced by rates on 12-09; still found in saved settings and dropped when read. */
export const RETIRED_GROUP_CONTROL_POLICY_KEYS = ['mutationsPerHour', 'mutationsPerDay', 'readsPerHour'] as const;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Standard (user 12-09, from WhatsApp's documentation, field reports of other WhatsApp clients and this deployment's own
 * rate limits; docs/private-message-safety.md): lookups 1 s apart, one per 5 s, 10 at once; group changes 2 s apart, one
 * per 10 s, 4 at once; creations a minute apart, one an hour, 3 at once; contact and account changes one per 10 s, 5 at once.
 * The pace gate's classes (12-09, no exceptions): media downloads one per 2 s, 10 at once; read receipts one per 2 s, 20 at
 * once; "typing…" one per 2 s, 10 at once. After WhatsApp rate-limits the account, all of its traffic stops for 5 minutes,
 * doubling up to an hour (12-08: MAG was rate-limited again right after a 60 s pause).
 */
export const DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY = {
  mutationSpacingMs: 2_000,
  readSpacingMs: 1_000,
  spacingJitterMs: 500,
  baseCooldownMs: 5 * MINUTE,
  maxCooldownMs: HOUR,
  cooldownJitterMs: 5_000,
  strikeResetAfterMs: HOUR,
  maxEligibilityWaitMs: 10_000,
  lookupIntervalMs: 5_000,
  lookupBurst: 10,
  changeIntervalMs: 10_000,
  changeBurst: 4,
  createIntervalMs: HOUR,
  createBurst: 3,
  createSpacingMs: MINUTE,
  contactSaveIntervalMs: 10_000,
  contactSaveBurst: 5,
  mediaIntervalMs: 2_000,
  mediaBurst: 10,
  firstReaderMinMs: 1000,
  firstReaderMaxMs: 3000,
  nextReaderMinMs: 3000,
  nextReaderMaxMs: 12000,
  receiptIntervalMs: 2_000,
  receiptBurst: 20,
  presenceIntervalMs: 2_000,
  presenceBurst: 10
} as const satisfies GroupControlGovernorPolicy;

/**
 * The shortest pause after WhatsApp rate-limits the account (user 12-09: "at least 5 min, doubling"), whatever an account's
 * saved settings or limits say.
 */
export const WHATSAPP_STOP_MIN_MS = 5 * MINUTE;

/** Connecting, pairing and unlinking (pace gate): 3 at once, then one every 2 minutes. Not a setting. */
export const SESSION_PACE = { intervalMs: 2 * MINUTE, burst: 3, spacingMs: 0 } as const;

/**
 * The default traffic limits of the group-control policy: how low or high each value may be set for an account until
 * its traffic limits (`transport.trafficLimits`) say otherwise. By default no pace goes past double Standard's.
 */
export const GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS: Record<keyof GroupControlGovernorPolicy, TrafficLimitBounds> = {
  mutationSpacingMs: { min: 1_000, max: MINUTE },
  readSpacingMs: { min: 500, max: 10_000 },
  spacingJitterMs: { min: 0, max: 10_000 },
  baseCooldownMs: { min: WHATSAPP_STOP_MIN_MS, max: HOUR },
  maxCooldownMs: { min: WHATSAPP_STOP_MIN_MS, max: DAY },
  cooldownJitterMs: { min: 0, max: MINUTE },
  strikeResetAfterMs: { min: MINUTE, max: DAY },
  maxEligibilityWaitMs: { min: 0, max: MINUTE },
  lookupIntervalMs: { min: 2_500, max: HOUR },
  lookupBurst: { min: 1, max: 20 },
  changeIntervalMs: { min: 5_000, max: HOUR },
  changeBurst: { min: 1, max: 8 },
  createIntervalMs: { min: 30 * MINUTE, max: DAY },
  createBurst: { min: 1, max: 6 },
  createSpacingMs: { min: 30_000, max: DAY },
  contactSaveIntervalMs: { min: 5_000, max: HOUR },
  contactSaveBurst: { min: 1, max: 10 },
  mediaIntervalMs: { min: 1_000, max: HOUR },
  mediaBurst: { min: 1, max: 20 },
  firstReaderMinMs: { min: 1000, max: HOUR },
  firstReaderMaxMs: { min: 1000, max: HOUR },
  nextReaderMinMs: { min: 1000, max: HOUR },
  nextReaderMaxMs: { min: 1000, max: HOUR },
  receiptIntervalMs: { min: 1_000, max: HOUR },
  receiptBurst: { min: 1, max: 40 },
  presenceIntervalMs: { min: 1_000, max: HOUR },
  presenceBurst: { min: 1, max: 20 }
};

/** Which bucket a group-control method draws on. */
export function groupControlPaceClass(method: RoutedTransportMethodName): GroupControlPaceClass | undefined {
  const policy = TRANSPORT_GROUP_CONTROL_POLICIES[method] as TransportGroupControlPolicy;
  if (policy.lane === 'bypass') return undefined;
  if (policy.priority === 'read') return 'lookup';
  if (GROUP_CREATE_METHODS.has(method)) return 'groupCreate';
  if (ACCOUNT_CHANGE_METHODS.has(method)) return 'contactSave';
  return 'groupChange';
}

/** Creating groups and communities: "created too many groups" is a ban reason of its own. */
const GROUP_CREATE_METHODS = new Set<RoutedTransportMethodName>(['createGroup', 'createCommunity', 'createCommunitySubgroupCandidate']);

/** Contact and account changes (app state): 08-12, about 90 contact saves in a minute got rate-overlimit. */
const ACCOUNT_CHANGE_METHODS = new Set<RoutedTransportMethodName>(['saveContactToAddressBook', 'operateContact', 'operateNativeContact',
  'operateNativeAccount', 'setAccountDisplayName', 'setFavoriteStickers']);

/** The bucket of a class under a policy. */
export function groupControlBucketPolicy(policy: GroupControlGovernorPolicy, paceClass: GroupControlPaceClass): GroupControlBucketPolicy {
  switch (paceClass) {
    case 'lookup': return { intervalMs: policy.lookupIntervalMs, burst: policy.lookupBurst, spacingMs: 0 };
    case 'groupChange': return { intervalMs: policy.changeIntervalMs, burst: policy.changeBurst, spacingMs: 0 };
    case 'groupCreate': return { intervalMs: policy.createIntervalMs, burst: policy.createBurst, spacingMs: policy.createSpacingMs };
    case 'contactSave': return { intervalMs: policy.contactSaveIntervalMs, burst: policy.contactSaveBurst, spacingMs: 0 };
    case 'media': return { intervalMs: policy.mediaIntervalMs, burst: policy.mediaBurst, spacingMs: 0 };
    case 'receipt': return { intervalMs: policy.receiptIntervalMs, burst: policy.receiptBurst, spacingMs: 0 };
    case 'presence': return { intervalMs: policy.presenceIntervalMs, burst: policy.presenceBurst, spacingMs: 0 };
    case 'session': return { ...SESSION_PACE };
  }
}

const PACE_CLASS_LABELS: Record<GroupControlPaceClass, string> = {
  lookup: 'lookups',
  groupChange: 'group changes',
  groupCreate: 'group and community creations',
  contactSave: 'contact and account changes',
  media: 'media downloads',
  receipt: 'read receipts',
  presence: 'typing indicators',
  session: 'connections and pairing'
};

export interface GroupControlGovernorClock {
  now(): number;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

export interface GroupControlGovernorLogger {
  debug(bindings: Record<string, unknown>, message: string): void;
  warn(bindings: Record<string, unknown>, message: string): void;
}

export interface GroupControlGovernorOptions {
  accountId: string;
  cooldownStore: GroupControlCooldownStore;
  /** The pace buckets, shared by the account's processes. Default: kept in this process only. */
  budgetStore?: GroupControlBudgetStore | undefined;
  policy: () => GroupControlGovernorPolicy | Promise<GroupControlGovernorPolicy>;
  clock?: GroupControlGovernorClock | undefined;
  random?: (() => number) | undefined;
  logger?: GroupControlGovernorLogger | undefined;
  onEvent?: ((event: GroupControlGovernorEvent) => void) | undefined;
  /** The shortest pause after a rate limit. Default (and in production): WHATSAPP_STOP_MIN_MS. Tests of the pause's
   * mechanics may lower it. */
  minimumStopMs?: number | undefined;
}

export type GroupControlGovernorEventType =
  | 'queued'
  | 'waiting'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'provider_rate_limited'
  | 'locally_deferred'
  | 'closed';

export interface GroupControlGovernorEvent {
  type: GroupControlGovernorEventType;
  accountId: string;
  method: RoutedTransportMethodName;
  atMs: number;
  queueDepth: number;
  priority?: 'mutation' | 'read' | undefined;
  waitMs?: number | undefined;
  retryAtMs?: number | undefined;
  strikeCount?: number | undefined;
}

export interface GroupControlGovernorCounters {
  bypassed: number;
  queued: number;
  dispatched: number;
  completed: number;
  failed: number;
  providerRateLimits: number;
  localDeferrals: number;
  cooldownStoreFailures: number;
}

export interface GroupControlGovernorStatus {
  accountId: string;
  closed: boolean;
  queued: {
    total: number;
    mutations: number;
    reads: number;
  };
  inFlight?: {
    method: RoutedTransportMethodName;
    priority: 'mutation' | 'read';
    startedAtMs: number;
  } | undefined;
  waiting?: {
    method: RoutedTransportMethodName;
    priority: 'mutation' | 'read';
  } | undefined;
  nextDispatchAtMs?: number | undefined;
  cooldown?: GroupControlCooldownState | undefined;
  cooldownPersistence: {
    state: 'healthy' | 'degraded';
    lastSuccessAtMs?: number | undefined;
    lastFailureAtMs?: number | undefined;
  };
  counters: GroupControlGovernorCounters;
}

export interface GroupControlGovernorRuntime {
  run<T>(
    method: RoutedTransportMethodName,
    operation: () => Promise<T>,
    options?: GroupControlGovernorRunOptions
  ): Promise<T>;
  status(): GroupControlGovernorStatus;
  /** When calls of a pace class queued now would start and finish (read-only; see GroupControlGovernor.outlook). */
  outlook?(paceClass: GroupControlPaceClass, count?: number): Promise<{ startAt: number; doneAt: number; queued: number; pausedUntil?: number | undefined }>;
  /** Pace gate: when WhatsApp's stop on the account ends, if one is running (see GroupControlGovernor.stoppedUntil). */
  stoppedUntil?(): Promise<number | undefined>;
  /** Pace gate: WhatsApp rate-limited a call outside the governor's queue; the whole account stops. */
  noteProviderRateLimit?(method: RoutedTransportMethodName, error: TransportRateLimitError): Promise<void>;
  close(): Promise<void>;
}

export interface GroupControlGovernorRunOptions {
  /** An interactive read (governorPriority): the same as `tier: 'interactive'`, and only for reads. */
  priority?: 'interactive' | undefined;
  signal?: AbortSignal | undefined;
  /** Pace gate: who is waiting (pace.ts). Critical work goes first and never waits for the pace; interactive reads go ahead
   * of background ones; background work leaves the reserve. Default: background, or interactive with `priority`. */
  tier?: PaceTier | undefined;
  /** Pace gate: the class when the call's arguments decide it (operateChat: a lookup, a contact change...). */
  paceClass?: GroupControlPaceClass | undefined;
}

export function createGroupControlGovernorRuntime(
  governor: GroupControlGovernor,
  closeCooldownPersistence: () => Promise<void>
): GroupControlGovernorRuntime {
  return {
    run: (method, operation, options) => governor.run(method, operation, options),
    status: () => governor.status(),
    outlook: (paceClass, count) => governor.outlook(paceClass, count),
    stoppedUntil: () => governor.stoppedUntil(),
    noteProviderRateLimit: (method, error) => governor.noteProviderRateLimit(method, error),
    close: async () => {
      const failures: unknown[] = [];
      try {
        await governor.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        await closeCooldownPersistence();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) {
        throw failures[0];
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, 'The group-control governor and cooldown persistence failed to close.');
      }
    }
  };
}

export class GroupControlGovernorClosedError extends Error {
  constructor(readonly accountId: string) {
    super(`WhatsApp group-control governor for account ${accountId} is closed.`);
    this.name = 'GroupControlGovernorClosedError';
  }
}

class GroupControlCooldownStoreTimeoutError extends Error {
  constructor(operation: 'read' | 'record') {
    super(
      `WhatsApp group-control cooldown store ${operation} exceeded ` +
      `${GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS}ms.`
    );
    this.name = 'GroupControlCooldownStoreTimeoutError';
  }
}

interface QueuedOperation {
  method: RoutedTransportMethodName;
  priority: 'mutation' | 'read';
  /** Goes ahead of ordinary reads (an interactive or critical read). */
  interactive: boolean;
  tier: PaceTier;
  paceClass: GroupControlPaceClass;
  signal?: AbortSignal | undefined;
  abortListener?: (() => void) | undefined;
  operation: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const SYSTEM_CLOCK: GroupControlGovernorClock = {
  now: () => Date.now(),
  sleep: (milliseconds, signal) => abortableSleep(milliseconds, signal)
};

/**
 * Serializes the group/community control plane for one WhatsApp account.
 * Message delivery and other bypass traffic remain concurrent and are merely
 * tracked so close() can drain work already admitted.
 */
export class GroupControlGovernor {
  readonly accountId: string;

  private readonly queue: QueuedOperation[] = [];
  private readonly bypassInFlight = new Set<Promise<unknown>>();
  private readonly clock: GroupControlGovernorClock;
  private readonly random: () => number;
  private readonly cooldownStore: GroupControlCooldownStore;
  private readonly budgetStore: GroupControlBudgetStore;
  private readonly policyProvider: GroupControlGovernorOptions['policy'];
  private readonly logger: GroupControlGovernorLogger | undefined;
  private readonly onEvent: GroupControlGovernorOptions['onEvent'];
  private readonly minimumStopMs: number;
  private readonly counters: GroupControlGovernorCounters = {
    bypassed: 0,
    queued: 0,
    dispatched: 0,
    completed: 0,
    failed: 0,
    providerRateLimits: 0,
    localDeferrals: 0,
    cooldownStoreFailures: 0
  };

  private pumpPromise: Promise<void> | undefined;
  private waitController: AbortController | undefined;
  private cooldownStoreWaitController: AbortController | undefined;
  private cooldownStoreWaitOperation: 'read' | 'record' | undefined;
  private currentWaiting: QueuedOperation | undefined;
  private inFlight: { entry: QueuedOperation; startedAtMs: number } | undefined;
  private cachedCooldown: GroupControlCooldownState | undefined;
  private cooldownPersistence: GroupControlGovernorStatus['cooldownPersistence'] = {
    state: 'healthy'
  };
  private lastCooldownStoreWarningAtMs: number | undefined;
  private cooldownStoreRetryAtMs = 0;
  private nextDispatchAtMs = 0;
  private consecutiveInteractiveReads = 0;
  private closed = false;

  constructor(options: GroupControlGovernorOptions) {
    const accountId = options.accountId.trim();
    if (!accountId) {
      throw new Error('Group-control governor account ID is required.');
    }
    this.accountId = accountId;
    this.cooldownStore = options.cooldownStore;
    this.budgetStore = options.budgetStore ?? new MemoryGroupControlBudgetStore();
    this.policyProvider = options.policy;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.random = options.random ?? Math.random;
    this.logger = options.logger;
    this.onEvent = options.onEvent;
    this.minimumStopMs = options.minimumStopMs ?? WHATSAPP_STOP_MIN_MS;
  }

  run<T>(
    method: RoutedTransportMethodName,
    operation: () => Promise<T>,
    options: GroupControlGovernorRunOptions = {}
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new GroupControlGovernorClosedError(this.accountId));
    }
    const tablePolicy = TRANSPORT_GROUP_CONTROL_POLICIES[method] as TransportGroupControlPolicy;
    // The pace gate may name the class from the call's arguments; such a call is always queued.
    const trafficPolicy: TransportGroupControlPolicy = options.paceClass
      ? { lane: 'group_control', priority: options.paceClass === 'lookup' ? 'read' : 'mutation' }
      : tablePolicy;
    if (options.priority === 'interactive' && trafficPolicy.lane !== 'bypass' && trafficPolicy.priority !== 'read') {
      return Promise.reject(new Error('Interactive group-control priority is only available for reads.'));
    }
    if (trafficPolicy.lane === 'bypass') {
      this.counters.bypassed += 1;
      const active = Promise.resolve().then(operation);
      this.bypassInFlight.add(active);
      active.then(
        () => this.bypassInFlight.delete(active),
        () => this.bypassInFlight.delete(active)
      );
      return active;
    }

    this.counters.queued += 1;
    const result = new Promise<T>((resolve, reject) => {
      const tier: PaceTier = options.tier ?? (options.priority === 'interactive' ? 'interactive' : 'background');
      const entry: QueuedOperation = {
        method,
        priority: trafficPolicy.priority,
        // Changes keep their order (two changes to one group must not swap); only critical ones go first.
        interactive: tier === 'critical' || (tier === 'interactive' && trafficPolicy.priority === 'read'),
        tier,
        paceClass: options.paceClass ?? groupControlPaceClass(method) ?? (trafficPolicy.priority === 'read' ? 'lookup' : 'groupChange'),
        ...(options.signal ? { signal: options.signal } : {}),
        operation,
        resolve: (value) => resolve(value as T),
        reject
      };
      if (entry.signal?.aborted) {
        reject(groupControlAbortReason(entry.signal));
        return;
      }
      if (entry.signal) {
        entry.abortListener = () => this.abortQueuedEntry(entry);
        entry.signal.addEventListener('abort', entry.abortListener, { once: true });
      }
      this.queue.push(entry);
      this.emit('queued', entry);
      this.ensurePump();
    });
    return result;
  }

  status(): GroupControlGovernorStatus {
    const waitingMutation = this.currentWaiting?.priority === 'mutation' ? 1 : 0;
    const waitingRead = this.currentWaiting?.priority === 'read' ? 1 : 0;
    const mutations = this.queue.filter((entry) => entry.priority === 'mutation').length + waitingMutation;
    const reads = this.queue.filter((entry) => entry.priority === 'read').length + waitingRead;
    return {
      accountId: this.accountId,
      closed: this.closed,
      queued: {
        total: mutations + reads,
        mutations,
        reads
      },
      ...(this.inFlight ? {
        inFlight: {
          method: this.inFlight.entry.method,
          priority: this.inFlight.entry.priority,
          startedAtMs: this.inFlight.startedAtMs
        }
      } : {}),
      ...(this.currentWaiting ? {
        waiting: {
          method: this.currentWaiting.method,
          priority: this.currentWaiting.priority
        }
      } : {}),
      ...(this.nextDispatchAtMs > 0 ? { nextDispatchAtMs: this.nextDispatchAtMs } : {}),
      ...(this.cachedCooldown ? { cooldown: { ...this.cachedCooldown } } : {}),
      cooldownPersistence: { ...this.cooldownPersistence },
      counters: { ...this.counters }
    };
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.waitController?.abort();
      if (this.cooldownStoreWaitOperation !== 'record') {
        this.cooldownStoreWaitController?.abort(new GroupControlGovernorClosedError(this.accountId));
      }
      this.rejectQueued(new GroupControlGovernorClosedError(this.accountId));
    }
    await this.pumpPromise;
    await Promise.allSettled([...this.bypassInFlight]);
  }

  private ensurePump(): void {
    if (this.pumpPromise) {
      return;
    }
    const pump = this.pumpQueues();
    this.pumpPromise = pump;
    void pump.finally(() => {
      if (this.pumpPromise === pump) {
        this.pumpPromise = undefined;
      }
      if (!this.closed && this.queue.length > 0) {
        this.ensurePump();
      }
    });
  }

  private async pumpQueues(): Promise<void> {
    while (!this.closed) {
      const entry = this.takeNextEntry();
      if (!entry) {
        return;
      }
      this.currentWaiting = entry;
      try {
        await this.execute(entry);
      } finally {
        if (this.currentWaiting === entry) {
          this.currentWaiting = undefined;
        }
      }
    }
  }

  private async execute(entry: QueuedOperation): Promise<void> {
    let policy: GroupControlGovernorPolicy;
    try {
      policy = validatePolicy(await this.policyProvider());
      throwIfGroupControlAborted(entry.signal);
      await this.waitUntilEligible(entry, policy);
      throwIfGroupControlAborted(entry.signal);
    } catch (error) {
      this.counters.failed += 1;
      this.detachAbortListener(entry);
      entry.reject(this.closed ? new GroupControlGovernorClosedError(this.accountId) : error);
      return;
    }
    if (this.closed) {
      this.counters.failed += 1;
      entry.reject(new GroupControlGovernorClosedError(this.accountId));
      return;
    }

    this.currentWaiting = undefined;
    this.detachAbortListener(entry);
    this.inFlight = { entry, startedAtMs: this.now() };
    this.counters.dispatched += 1;
    this.emit('dispatched', entry);
    let rateLimitError: TransportRateLimitError | undefined;
    try {
      const value = await entry.operation();
      rateLimitError = consumeTransportRateLimitObservation(value);
      if (rateLimitError?.source === 'provider') {
        this.counters.providerRateLimits += 1;
        try {
          await this.recordProviderRateLimit(entry, rateLimitError, policy);
        } catch (error) {
          // Returning an already-created resource takes precedence over
          // persistence/telemetry failure. The in-memory cooldown is installed
          // before recordProviderRateLimit performs external IO.
          this.logger?.warn({
            accountId: this.accountId,
            method: entry.method,
            error
          }, 'WhatsApp partial-success rate-limit observation could not be fully recorded');
        }
      }
      this.counters.completed += 1;
      this.emit('completed', entry);
      entry.resolve(value);
    } catch (caught) {
      rateLimitError = findTransportRateLimitError(caught);
      this.counters.failed += 1;
      if (rateLimitError?.source === 'provider') {
        this.counters.providerRateLimits += 1;
        await this.recordProviderRateLimit(entry, rateLimitError, policy);
      }
      this.emit('failed', entry);
      entry.reject(caught);
    } finally {
      this.inFlight = undefined;
      const completedAtMs = this.now();
      const spacingMs = entry.priority === 'mutation'
        ? policy.mutationSpacingMs + randomMilliseconds(this.random, policy.spacingJitterMs)
        : policy.readSpacingMs;
      this.nextDispatchAtMs = Math.max(this.nextDispatchAtMs, completedAtMs + spacingMs);
      if (rateLimitError?.source === 'provider') {
        this.logger?.warn({
          accountId: this.accountId,
          method: entry.method,
          outcome: rateLimitError.outcome,
          retryAtMs: this.cachedCooldown?.untilMs,
          strikeCount: this.cachedCooldown?.strikeCount
        }, 'WhatsApp provider opened the account group-control cooldown');
      }
    }
  }

  private async waitUntilEligible(
    entry: QueuedOperation,
    policy: GroupControlGovernorPolicy
  ): Promise<void> {
    while (true) {
      throwIfGroupControlAborted(entry.signal);
      if (this.closed) {
        throw new GroupControlGovernorClosedError(this.accountId);
      }
      if (this.shouldAttemptCooldownStore()) {
        try {
          const persisted = await this.runCooldownStoreOperation(
            'read',
            () => this.cooldownStore.read(this.accountId)
          );
          this.cachedCooldown = mergeCooldown(this.cachedCooldown, persisted);
          this.noteCooldownStoreSuccess();
        } catch (error) {
          if (this.closed) {
            throw new GroupControlGovernorClosedError(this.accountId);
          }
          this.noteCooldownStoreFailure(entry, error);
        }
      }
      throwIfGroupControlAborted(entry.signal);
      const nowMs = this.now();
      const retryAtMs = Math.max(
        this.nextDispatchAtMs,
        this.cachedCooldown?.untilMs ?? 0
      );
      let waitMs = Math.max(0, retryAtMs - nowMs);
      let budgetRetryAtMs: number | undefined;
      if (waitMs === 0) {
        budgetRetryAtMs = await this.takeBudget(entry, policy, nowMs);
        if (budgetRetryAtMs === undefined) {
          return;
        }
        waitMs = Math.max(1, budgetRetryAtMs - nowMs);
      }
      if (budgetRetryAtMs !== undefined && waitMs > policy.maxEligibilityWaitMs) {
        this.counters.localDeferrals += 1;
        this.emit('locally_deferred', entry, { waitMs, retryAtMs: budgetRetryAtMs });
        const what = PACE_CLASS_LABELS[entry.paceClass];
        throw new TransportRateLimitError({
          providerId: 'transport-governor',
          method: entry.method,
          source: 'local_cooldown',
          outcome: 'not_attempted',
          retryAfterMs: waitMs,
          retryAt: new Date(budgetRetryAtMs),
          message: `WhatsApp method ${entry.method} was not attempted: account ${this.accountId} is at its pace for ${what}; next at ${new Date(budgetRetryAtMs).toISOString()} (human pace).`
        });
      }
      if (waitMs > policy.maxEligibilityWaitMs) {
        this.counters.localDeferrals += 1;
        this.emit('locally_deferred', entry, {
          waitMs,
          retryAtMs,
          strikeCount: this.cachedCooldown?.strikeCount
        });
        throw new TransportRateLimitError({
          providerId: 'transport-governor',
          method: entry.method,
          source: 'local_cooldown',
          outcome: 'not_attempted',
          retryAfterMs: waitMs,
          retryAt: new Date(retryAtMs),
          message: `WhatsApp group-control method ${entry.method} was not attempted because account ${this.accountId} is cooling down.`
        });
      }
      this.emit('waiting', entry, {
        waitMs,
        retryAtMs,
        strikeCount: this.cachedCooldown?.strikeCount
      });
      const controller = new AbortController();
      this.waitController = controller;
      try {
        await this.clock.sleep(waitMs, controller.signal);
      } finally {
        if (this.waitController === controller) {
          this.waitController = undefined;
        }
      }
    }
  }

  /**
   * Takes one token from the call's pace bucket; returns when to retry if the pace doesn't allow a call now. Background
   * calls leave the reserve; critical calls take a token whatever the level (pace.ts tiers).
   */
  private async takeBudget(entry: QueuedOperation, policy: GroupControlGovernorPolicy, nowMs: number): Promise<number | undefined> {
    const bucket = groupControlBucketPolicy(policy, entry.paceClass);
    const taken = await this.budgetStore.take(this.accountId, entry.paceClass, nowMs, bucket, {
      reserve: paceReserve(entry.tier, bucket.burst),
      force: entry.tier === 'critical'
    });
    return taken.ok ? undefined : taken.retryAtMs;
  }

  /**
   * When WhatsApp's stop on the account ends, if one is running (pace gate, user 12-09: no exceptions): after a rate limit
   * on any of the account's traffic, nothing of it goes, critical work included, until the pause is over. Read from the
   * shared store, so every process of the account sees it.
   */
  async stoppedUntil(): Promise<number | undefined> {
    if (this.shouldAttemptCooldownStore()) {
      try {
        const persisted = await this.runCooldownStoreOperation('read', () => this.cooldownStore.read(this.accountId));
        this.cachedCooldown = mergeCooldown(this.cachedCooldown, persisted);
        this.noteCooldownStoreSuccess();
      } catch (error) {
        if (!this.closed) this.noteCooldownStoreFailure(this.syntheticEntry('getKnownGroups'), error);
      }
    }
    const untilMs = this.cachedCooldown?.untilMs;
    return untilMs !== undefined && untilMs > this.now() ? untilMs : undefined;
  }

  /** Pace gate: WhatsApp rate-limited a call outside the queue (a message, a download...). The whole account stops. */
  async noteProviderRateLimit(method: RoutedTransportMethodName, error: TransportRateLimitError): Promise<void> {
    if (error.source !== 'provider') return;
    this.counters.providerRateLimits += 1;
    const policy = validatePolicy(await this.policyProvider());
    await this.recordProviderRateLimit(this.syntheticEntry(method), error, policy);
    this.logger?.warn({
      accountId: this.accountId,
      method,
      outcome: error.outcome,
      retryAtMs: this.cachedCooldown?.untilMs,
      strikeCount: this.cachedCooldown?.strikeCount
    }, 'WhatsApp rate-limited the account; all of its WhatsApp traffic pauses');
  }

  /** A stand-in queue entry for events about calls that never were in the queue. */
  private syntheticEntry(method: RoutedTransportMethodName): QueuedOperation {
    return {
      method, priority: 'mutation', interactive: false, tier: 'background', paceClass: 'groupChange',
      operation: async () => undefined, resolve: () => undefined, reject: () => undefined
    };
  }

  /**
   * When `count` calls of a class queued now would start and finish at the account's pace (crew routing, 12-09
   * agreement with the crew session); read-only. A running WhatsApp cooldown delays the start.
   */
  async outlook(paceClass: GroupControlPaceClass, count = 1): Promise<{ startAt: number; doneAt: number; queued: number; pausedUntil?: number | undefined }> {
    const policy = validatePolicy(await this.policyProvider());
    const nowMs = this.now();
    const classPolicy = groupControlBucketPolicy(policy, paceClass);
    // The governor's own gap between two reads or two changes applies on top of the class's.
    const bucket = { ...classPolicy, spacingMs: Math.max(classPolicy.spacingMs, paceClass === 'lookup' ? policy.readSpacingMs : policy.mutationSpacingMs) };
    const pausedUntil = this.cachedCooldown && this.cachedCooldown.untilMs > nowMs ? this.cachedCooldown.untilMs : undefined;
    const sameClass = (entry: QueuedOperation | undefined) => entry !== undefined && groupControlPaceClass(entry.method) === paceClass;
    const queued = this.queue.filter(sameClass).length + (sameClass(this.currentWaiting) ? 1 : 0);
    const from = Math.max(nowMs, pausedUntil ?? nowMs);
    const startAt = (await this.budgetStore.outlook(this.accountId, paceClass, from, bucket, queued + 1)).doneAt;
    const doneAt = count > 1 ? (await this.budgetStore.outlook(this.accountId, paceClass, from, bucket, queued + count)).doneAt : startAt;
    return { startAt, doneAt, queued, ...(pausedUntil !== undefined ? { pausedUntil } : {}) };
  }

  private async recordProviderRateLimit(
    entry: QueuedOperation,
    error: TransportRateLimitError,
    policy: GroupControlGovernorPolicy
  ): Promise<void> {
    const nowMs = this.now();
    const retryAtDelayMs = error.retryAt
      ? Math.max(0, error.retryAt.getTime() - nowMs)
      : 0;
    const providerRetryAfterMs = Math.max(error.retryAfterMs ?? 0, retryAtDelayMs);
    const jitterUnit = randomUnit(this.random);
    const prior = this.cachedCooldown;
    const fallbackStrikeCount = prior && nowMs - prior.lastRateLimitAtMs <= policy.strikeResetAfterMs
      ? prior.strikeCount + 1
      : 1;
    // User 12-09: at least 5 minutes, doubling, whatever the account's settings and limits say.
    const recordInput = {
      nowMs,
      baseCooldownMs: Math.max(policy.baseCooldownMs, this.minimumStopMs),
      maxCooldownMs: Math.max(policy.maxCooldownMs, policy.baseCooldownMs, this.minimumStopMs),
      jitterMs: policy.cooldownJitterMs,
      jitterUnit,
      strikeResetAfterMs: policy.strikeResetAfterMs,
      providerRetryAfterMs
    };
    const fallbackUntilMs = Math.max(
      prior?.untilMs ?? 0,
      nowMs + adaptiveCooldown(recordInput, fallbackStrikeCount)
    );
    this.cachedCooldown = {
      untilMs: fallbackUntilMs,
      strikeCount: fallbackStrikeCount,
      lastRateLimitAtMs: nowMs
    };
    if (this.shouldAttemptCooldownStore()) {
      try {
        const persisted = await this.runCooldownStoreOperation(
          'record',
          () => this.cooldownStore.recordRateLimit(this.accountId, recordInput)
        );
        this.cachedCooldown = mergeCooldown(this.cachedCooldown, persisted);
        this.noteCooldownStoreSuccess();
      } catch (persistenceError) {
        if (!this.closed) {
          this.noteCooldownStoreFailure(entry, persistenceError);
        }
      }
    }
    const activeCooldown = this.cachedCooldown;
    if (!activeCooldown) {
      throw new Error('Group-control provider rate limit did not establish a cooldown.');
    }
    this.emit('provider_rate_limited', entry, {
      retryAtMs: activeCooldown.untilMs,
      strikeCount: activeCooldown.strikeCount
    });
  }

  private rejectQueued(error: Error): void {
    const waiting = this.currentWaiting;
    for (const entry of this.queue) {
      this.counters.failed += 1;
      this.detachAbortListener(entry);
      entry.reject(error);
    }
    this.queue.length = 0;
    if (waiting) {
      this.emit('closed', waiting);
    }
  }

  private takeNextEntry(): QueuedOperation | undefined {
    // Critical work (pace.ts tiers) always goes first.
    const criticalIndex = this.queue.findIndex((entry) => entry.tier === 'critical');
    if (criticalIndex >= 0) return this.queue.splice(criticalIndex, 1)[0];
    const interactiveIndex = this.queue.findIndex((entry) => entry.interactive);
    const ordinaryIndex = this.queue.findIndex((entry) => !entry.interactive);
    const useInteractive = interactiveIndex >= 0 && (
      this.consecutiveInteractiveReads < 2 || ordinaryIndex < 0
    );
    const index = useInteractive ? interactiveIndex : ordinaryIndex;
    if (index < 0) {
      return undefined;
    }
    const [entry] = this.queue.splice(index, 1);
    if (!entry) {
      return undefined;
    }
    if (entry.interactive) {
      this.consecutiveInteractiveReads += 1;
    } else {
      this.consecutiveInteractiveReads = 0;
    }
    return entry;
  }

  private abortQueuedEntry(entry: QueuedOperation): void {
    const error = groupControlAbortReason(entry.signal);
    const queueIndex = this.queue.indexOf(entry);
    if (queueIndex >= 0) {
      this.queue.splice(queueIndex, 1);
      this.counters.failed += 1;
      this.detachAbortListener(entry);
      this.emit('failed', entry);
      entry.reject(error);
      return;
    }
    if (this.currentWaiting === entry) {
      this.waitController?.abort(error);
    }
  }

  private detachAbortListener(entry: QueuedOperation): void {
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener('abort', entry.abortListener);
      entry.abortListener = undefined;
    }
  }

  private noteCooldownStoreSuccess(): void {
    this.cooldownStoreRetryAtMs = 0;
    this.cooldownPersistence = {
      state: 'healthy',
      lastSuccessAtMs: this.now(),
      ...(this.cooldownPersistence.lastFailureAtMs !== undefined
        ? { lastFailureAtMs: this.cooldownPersistence.lastFailureAtMs }
        : {})
    };
  }

  private noteCooldownStoreFailure(entry: QueuedOperation, error: unknown): void {
    const nowMs = this.now();
    this.cooldownStoreRetryAtMs = Math.min(
      Number.MAX_SAFE_INTEGER,
      nowMs + GROUP_CONTROL_COOLDOWN_STORE_RETRY_BACKOFF_MS
    );
    this.counters.cooldownStoreFailures += 1;
    this.cooldownPersistence = {
      state: 'degraded',
      ...(this.cooldownPersistence.lastSuccessAtMs !== undefined
        ? { lastSuccessAtMs: this.cooldownPersistence.lastSuccessAtMs }
        : {}),
      lastFailureAtMs: nowMs
    };
    if (
      this.lastCooldownStoreWarningAtMs === undefined ||
      nowMs - this.lastCooldownStoreWarningAtMs >= GROUP_CONTROL_COOLDOWN_STORE_RETRY_BACKOFF_MS
    ) {
      this.lastCooldownStoreWarningAtMs = nowMs;
      this.logger?.warn({
        accountId: this.accountId,
        method: entry.method,
        error
      }, 'WhatsApp group-control cooldown persistence is degraded; retaining in-memory pacing');
    }
  }

  private shouldAttemptCooldownStore(): boolean {
    return this.now() >= this.cooldownStoreRetryAtMs;
  }

  private async runCooldownStoreOperation<T>(
    operationName: 'read' | 'record',
    operation: () => Promise<T>
  ): Promise<T> {
    if (this.closed && operationName === 'read') {
      throw new GroupControlGovernorClosedError(this.accountId);
    }
    const controller = new AbortController();
    this.cooldownStoreWaitController = controller;
    this.cooldownStoreWaitOperation = operationName;
    try {
      const timeout = this.clock
        .sleep(GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS, controller.signal)
        .then(() => {
          throw new GroupControlCooldownStoreTimeoutError(operationName);
        });
      return await Promise.race([
        Promise.resolve().then(operation),
        timeout
      ]);
    } finally {
      if (this.cooldownStoreWaitController === controller) {
        this.cooldownStoreWaitController = undefined;
        this.cooldownStoreWaitOperation = undefined;
      }
      controller.abort();
    }
  }

  private emit(
    type: GroupControlGovernorEventType,
    entry: QueuedOperation,
    details: {
      waitMs?: number | undefined;
      retryAtMs?: number | undefined;
      strikeCount?: number | undefined;
    } = {}
  ): void {
    const event: GroupControlGovernorEvent = {
      type,
      accountId: this.accountId,
      method: entry.method,
      atMs: this.now(),
      queueDepth: this.queue.length + (this.currentWaiting ? 1 : 0),
      priority: entry.priority,
      ...details
    };
    try {
      this.onEvent?.(event);
    } catch (error) {
      this.logger?.warn({ accountId: this.accountId, error }, 'WhatsApp group-control event observer failed');
    }
    this.logger?.debug({
      accountId: event.accountId,
      method: event.method,
      event: event.type,
      queueDepth: event.queueDepth,
      waitMs: event.waitMs,
      retryAtMs: event.retryAtMs,
      strikeCount: event.strikeCount
    }, 'WhatsApp group-control governor state changed');
  }

  private now(): number {
    const value = this.clock.now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error('Group-control governor clock must return a non-negative integer timestamp.');
    }
    return value;
  }
}

export function validatePolicy(policy: GroupControlGovernorPolicy): GroupControlGovernorPolicy {
  requireNonNegativeInteger(policy.mutationSpacingMs, 'mutation spacing');
  requireNonNegativeInteger(policy.readSpacingMs, 'read spacing');
  requireNonNegativeInteger(policy.spacingJitterMs, 'spacing jitter');
  requirePositiveInteger(policy.baseCooldownMs, 'base cooldown');
  requirePositiveInteger(policy.maxCooldownMs, 'maximum cooldown');
  requireNonNegativeInteger(policy.cooldownJitterMs, 'cooldown jitter');
  requirePositiveInteger(policy.strikeResetAfterMs, 'strike reset interval');
  requireNonNegativeInteger(policy.maxEligibilityWaitMs, 'maximum eligibility wait');
  requirePositiveInteger(policy.lookupIntervalMs, 'lookup interval');
  requirePositiveInteger(policy.lookupBurst, 'lookup burst');
  requirePositiveInteger(policy.changeIntervalMs, 'group change interval');
  requirePositiveInteger(policy.changeBurst, 'group change burst');
  requirePositiveInteger(policy.createIntervalMs, 'creation interval');
  requirePositiveInteger(policy.createBurst, 'creation burst');
  requireNonNegativeInteger(policy.createSpacingMs, 'creation spacing');
  requirePositiveInteger(policy.contactSaveIntervalMs, 'contact change interval');
  requirePositiveInteger(policy.contactSaveBurst, 'contact change burst');
  requirePositiveInteger(policy.mediaIntervalMs, 'media download interval');
  requirePositiveInteger(policy.mediaBurst, 'media download burst');
  if (policy.firstReaderMinMs > policy.firstReaderMaxMs || policy.nextReaderMinMs > policy.nextReaderMaxMs)
    throw new Error('Minimum read delay must not exceed maximum.');
  requirePositiveInteger(policy.receiptIntervalMs, 'read receipt interval');
  requirePositiveInteger(policy.receiptBurst, 'read receipt burst');
  requirePositiveInteger(policy.presenceIntervalMs, 'typing indicator interval');
  requirePositiveInteger(policy.presenceBurst, 'typing indicator burst');
  if (policy.maxCooldownMs < policy.baseCooldownMs) {
    throw new Error('Group-control maximum cooldown must be at least the base cooldown.');
  }
  return { ...policy };
}

function mergeCooldown(
  current: GroupControlCooldownState | undefined,
  persisted: GroupControlCooldownState | undefined
): GroupControlCooldownState | undefined {
  if (!current) return persisted ? { ...persisted } : undefined;
  if (!persisted) return current;
  if (persisted.lastRateLimitAtMs > current.lastRateLimitAtMs) return { ...persisted };
  if (persisted.lastRateLimitAtMs < current.lastRateLimitAtMs) return current;
  return {
    untilMs: Math.max(current.untilMs, persisted.untilMs),
    strikeCount: Math.max(current.strikeCount, persisted.strikeCount),
    lastRateLimitAtMs: current.lastRateLimitAtMs
  };
}

function randomMilliseconds(random: () => number, maximum: number): number {
  return Math.floor(randomUnit(random) * maximum);
}

function randomUnit(random: () => number): number {
  const value = random();
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new Error('Group-control governor random source must return a value in [0, 1).');
  }
  return value;
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Group-control ${label} must be a positive integer.`);
  }
}

function requireNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Group-control ${label} must be a non-negative integer.`);
  }
}

function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('Group-control wait aborted.'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Group-control wait aborted.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfGroupControlAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw groupControlAbortReason(signal);
  }
}

function groupControlAbortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new Error('Group-control read was canceled before completion.');
}
