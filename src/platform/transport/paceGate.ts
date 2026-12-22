import { AsyncLocalStorage } from 'node:async_hooks';
import { TRANSPORT_METHOD_NAME_SET, type RoutedTransportMethodName } from './capabilities';
import type { GroupControlBudgetStore, GroupControlPaceClass } from './groupControlBudgetStore';
import { currentBotSendOrigin } from '../delivery/sendOrigin';
import { CACHED_GROUP_READS, type CachedGroupRead, type GroupSnapshotCache } from './groupSnapshotCache';
import {
  GroupControlGovernorClosedError,
  TRANSPORT_GROUP_CONTROL_POLICIES,
  groupControlBucketPolicy,
  type GroupControlGovernorPolicy,
  type GroupControlGovernorRunOptions,
  type GroupControlGovernorRuntime
} from './groupControlGovernor';
import { PACE_TIERS, paceReserve, type PaceTier } from './pace';
import {
  CREW_RESERVED_PRIVATE_SEND,
  HOST_AUTHENTICATION_CODE_SEND,
  PrivateMessageHeldError,
  groupMessageTargetChatId,
  isGroupMessageOperation,
  isReachoutTimelockError,
  privateSendTargetChatId,
  type PrivateMessageSafety
} from './privateMessageSafety';
import { TransportRateLimitError, findTransportRateLimitError } from './transportErrors';
import type { GroupParticipant, TransportAdapter, TransportEventHandlers } from './transportTypes';

/**
 * The pace gate (user 12-09: "the pacing can have no exceptions"). It is the one layer between WABP and WhatsApp: every
 * transport a process gets comes from createRuntimeTransport, wrapped here, and every call on it goes through one lane:
 *
 * - `governed`: group reads and changes, creations, contact and account changes. Queued one at a time by the account's
 *   group-control governor, with its spacing and buckets.
 * - `message`: private and group messages and message operations (edits, deletions, pins, reactions, votes): the account's
 *   message pace (privateMessageSafety.ts).
 * - `flow`: everything else that reaches WhatsApp (media downloads, read receipts, "typing…", requests to the phone,
 *   connecting and pairing): a bucket of its own, not queued.
 * - `local`: answered from WABP's or the daemon's own data; WhatsApp is not asked. Each says what it reads.
 *
 * Every lane first obeys WhatsApp's own stop: after WhatsApp rate-limits any call of the account, all of its traffic
 * pauses (at least 5 minutes, doubling), critical work included.
 *
 * Priority instead of exceptions (pace.ts tiers): critical work (login codes; plugins an operator granted queue
 * priority) never waits for the pace but always counts; interactive work goes first; background work leaves a reserve.
 *
 * Outside the gate, only the protocol's own housekeeping that every WhatsApp client does: keepalives, encryption
 * sessions and device lists, and acknowledging what arrives.
 */
export type TransportPaceRule =
  | { lane: 'local'; reads: string }
  | { lane: 'message' }
  | { lane: 'governed' }
  | { lane: 'flow'; paceClass: GroupControlPaceClass }
  | { lane: 'by-arguments'; resolve: (args: readonly unknown[]) => ResolvedPaceRule };

export type ResolvedPaceRule =
  | { lane: 'local' }
  /** `chatId`: where the message goes, when it isn't the first argument (a forward). `operation`: a reaction or a vote,
   * paced like edits and deletions wherever it happens. */
  | { lane: 'message'; chatId?: string | undefined; operation?: boolean | undefined }
  | { lane: 'governed'; paceClass?: GroupControlPaceClass | undefined }
  | { lane: 'flow'; paceClass: GroupControlPaceClass };

const LOCAL = (reads: string) => ({ lane: 'local', reads }) as const;
const MESSAGE = { lane: 'message' } as const;
const GOVERNED = { lane: 'governed' } as const;
const FLOW = (paceClass: GroupControlPaceClass) => ({ lane: 'flow', paceClass }) as const;

/** Chat operations: a lookup, a message, a read receipt, "typing…", or a change to the account's chat state. */
function chatOperationRule(args: readonly unknown[]): ResolvedPaceRule {
  const operation = args[1];
  const kind = isRecord(operation) && typeof operation.kind === 'string' ? operation.kind : '';
  switch (kind) {
    case 'inspect':
    case 'pinned-messages':
      return { lane: 'governed', paceClass: 'lookup' };
    case 'typing':
    case 'recording':
    case 'clear-presence':
      return { lane: 'flow', paceClass: 'presence' };
    case 'read':
      return { lane: 'flow', paceClass: 'receipt' };
    case 'location':
    case 'contacts':
      return { lane: 'message' };
    case 'message': {
      const action = isRecord(operation) && typeof operation.action === 'string' ? operation.action : '';
      if (action === 'forward') {
        const destination = isRecord(operation) && typeof operation.destinationChatId === 'string' ? operation.destinationChatId : undefined;
        return { lane: 'message', chatId: destination };
      }
      if (action === 'react' || action === 'vote') return { lane: 'message', operation: true };
      if (action === 'info' || action === 'reactions') return { lane: 'governed', paceClass: 'lookup' };
      // star, unstar, keep, unkeep, delete-local: the account's chat state.
      return { lane: 'governed', paceClass: 'contactSave' };
    }
    default:
      // archive, pin, unread, mute, labels, clear, delete...: the account's chat state (app state).
      return { lane: 'governed', paceClass: 'contactSave' };
  }
}

/**
 * Every transport method's lane. Exhaustive on purpose: a new method doesn't compile until it is decided here, and
 * there is no default lane. Checked against the whatsmeow daemon's handlers on 12-09.
 */
export const TRANSPORT_PACE_RULES = {
  // Group and community reads and changes, creations, contact and account changes: the governor.
  operateContact: GOVERNED,
  operateNativeAccount: GOVERNED,
  operateNativeContact: GOVERNED,
  operateNativeChatSettings: { lane: 'by-arguments', resolve: ([, operation]) => ({
    lane: 'governed',
    ...(isRecord(operation) && (operation.kind === 'chat-favorites' || operation.kind === 'chat-lists') ? { paceClass: 'lookup' } : {})
  }) },
  operateNativeGroupSettings: GOVERNED,
  subscribeChatPresence: FLOW('presence'),
  operateChat: { lane: 'by-arguments', resolve: chatOperationRule },
  setAccountDisplayName: GOVERNED,
  operateCommunitySuggestions: GOVERNED,
  rejectCommunityGroupSuggestion: GOVERNED,
  saveContactToAddressBook: GOVERNED,
  setFavoriteStickers: GOVERNED,
  createGroup: GOVERNED,
  createCommunitySubgroupCandidate: GOVERNED,
  createCommunity: GOVERNED,
  deactivateCommunity: GOVERNED,
  joinGroupByInvite: GOVERNED,
  addParticipant: GOVERNED,
  addRequiredGroupCreatorOnce: GOVERNED,
  addParticipantsWithHistory: GOVERNED,
  removeParticipant: GOVERNED,
  promoteParticipant: GOVERNED,
  demoteParticipant: GOVERNED,
  setGroupMemberTag: GOVERNED,
  approveMembershipRequest: GOVERNED,
  rejectMembershipRequest: GOVERNED,
  setGroupMessagesAdminsOnly: GOVERNED,
  setGroupInfoAdminsOnly: GOVERNED,
  setGroupAddMembersAdminsOnly: GOVERNED,
  setGroupInviteLinkAdminsOnly: GOVERNED,
  setGroupMembershipApprovalMode: GOVERNED,
  setGroupDisappearingMessages: GOVERNED,
  reconcileGroupSettings: GOVERNED,
  setGroupReportToAdminMode: GOVERNED,
  setGroupHistoryShareMode: GOVERNED,
  setCommunityMemberAddEveryoneAllowed: GOVERNED,
  setCommunityGroupCreateEveryoneAllowed: GOVERNED,
  setGroupSubject: GOVERNED,
  setGroupDescription: GOVERNED,
  setGroupPicture: GOVERNED,
  deleteGroupPicture: GOVERNED,
  revokeGroupInvite: GOVERNED,
  rearmNeverAttemptedCommunitySubgroupLink: GOVERNED,
  clearCommunityPendingInviteV4Participants: GOVERNED,
  linkCommunityGroup: GOVERNED,
  unlinkCommunityGroup: GOVERNED,
  leaveGroup: GOVERNED,
  deleteChat: GOVERNED,
  downloadProfilePicture: GOVERNED,
  readProfilePicture: GOVERNED,
  getKnownGroups: GOVERNED,
  getCommunityLinkedGroups: GOVERNED,
  listCommunityGroupSuggestions: GOVERNED,
  getBusinessCatalog: GOVERNED,
  getUserProfileNames: GOVERNED,
  getGroupMetadataSnapshot: GOVERNED,
  getGroupParticipants: GOVERNED,
  getGroupParticipantSnapshot: GOVERNED,
  getGroupCapabilities: GOVERNED,
  getGroupMembershipRequests: GOVERNED,
  getGroupInviteCode: GOVERNED,
  probeCommunitySubgroupLink: GOVERNED,

  // Messages and message operations: the message pace.
  sendText: MESSAGE,
  sendPoll: MESSAGE,
  sendMedia: MESSAGE,
  sendStickerPack: MESSAGE,
  sendContacts: MESSAGE,
  sendDocument: MESSAGE,
  sendScheduledEvent: MESSAGE,
  sendNativeWebMessage: MESSAGE,
  sendNativePrompt: MESSAGE,
  sendNativeAlbumPart: MESSAGE,
  sendGroupHistoryBundle: MESSAGE,
  voteInPoll: MESSAGE,
  deleteMessage: MESSAGE,
  editMessage: MESSAGE,
  pinMessage: MESSAGE,
  unpinMessage: MESSAGE,

  // Other traffic to WhatsApp: a bucket each.
  downloadMedia: FLOW('media'),
  getFavoriteSticker: FLOW('media'),
  markMessageRead: FLOW('receipt'),
  // These may ask the phone for history or for messages this device lacks (a message to the account's own phone).
  syncChatHistory: FLOW('lookup'),
  prepareChatHistoryForArchive: FLOW('lookup'),
  getQuotedMessageChain: FLOW('lookup'),
  canRenderNativeCarousel: FLOW('lookup'),
  // May fetch app state from WhatsApp.
  listFavoriteStickers: FLOW('lookup'),
  listQuickReplies: FLOW('lookup'),
  start: FLOW('session'),
  requestPairingCode: FLOW('session'),
  unpair: FLOW('session'),

  // Local: WhatsApp is not asked.
  stop: LOCAL('closes the connection'),
  getPollSendReceipt: LOCAL('poll send receipts kept by the daemon'),
  releasePollSendReceipt: LOCAL('poll send receipts kept by the daemon'),
  releasePollSendReceiptsByOwner: LOCAL('poll send receipts kept by the daemon'),
  reactivatePollSendHistoryOwner: LOCAL('poll send receipts kept by the daemon'),
  getPrivateProbeStatuses: LOCAL('nothing: no provider supports it'),
  getPollVotes: LOCAL('votes the daemon received'),
  deleteArchiveShadows: LOCAL('the daemon\'s archive copies'),
  pruneArchiveShadows: LOCAL('the daemon\'s archive copies'),
  getChatMessages: LOCAL('messages the daemon holds'),
  getChatHistoryForArchive: LOCAL('messages the daemon holds'),
  getPendingObjectStateUpdates: LOCAL('updates the daemon received'),
  acknowledgeObjectStateUpdates: LOCAL('updates the daemon received'),
  getCurrentBotWid: LOCAL('the session\'s own address'),
  getContactAliases: LOCAL('the session\'s contact store'),
  getKnownContacts: LOCAL('the session\'s contact store'),
  getKnownChats: LOCAL('the session\'s chat store'),
  getArchiveRecoveryMessages: LOCAL('the session\'s durable inbound message record'),
  isKnownContact: LOCAL('the session\'s contact store'),
  getAppStateStatus: LOCAL('the session\'s app-state store'),
  canSendGroupHistoryBundle: LOCAL('a feature flag'),
  claimRequiredGroupCreatorAdd: LOCAL('a claim kept by the daemon')
} as const satisfies Record<RoutedTransportMethodName, TransportPaceRule>;

/**
 * The router's own controls (not transport methods). Anything else the router has stays hidden behind the gate, so
 * nothing can call a provider around it.
 */
export const ROUTER_CONTROL_PACE_RULES = {
  getTransportStatus: LOCAL('the provider\'s status'),
  hasProviderFor: LOCAL('the router\'s configuration')
} as const satisfies Record<string, TransportPaceRule>;

type ControlName = keyof typeof ROUTER_CONTROL_PACE_RULES;

export function resolvePaceRule(method: RoutedTransportMethodName | ControlName, args: readonly unknown[]): ResolvedPaceRule {
  const rule: TransportPaceRule = method in TRANSPORT_PACE_RULES
    ? TRANSPORT_PACE_RULES[method as RoutedTransportMethodName]
    : ROUTER_CONTROL_PACE_RULES[method as ControlName];
  return rule.lane === 'by-arguments' ? rule.resolve(args) : rule;
}

// A membership mutation needs fresh participant evidence before and after the write.
// This only changes cache selection. The same governor and account budgets apply.
const freshEvidence = new AsyncLocalStorage<boolean>();
export const requiresFreshGroupEvidence = () => freshEvidence.getStore() === true;
export function withFreshGroupEvidence<T>(read: () => T): T {
  return freshEvidence.run(true, read);
}

const tierContext = new AsyncLocalStorage<PaceTier>();

/**
 * Runs `operation` with every WhatsApp call it makes at this tier (pace.ts). Commands, the assistant and operator actions
 * run as interactive work; the host's login codes and plugins an operator granted queue priority run as critical.
 */
export function runWithPaceTier<T>(tier: PaceTier, operation: () => T): T {
  return tierContext.run(tier, operation);
}

export function currentPaceTier(): PaceTier | undefined {
  return tierContext.getStore();
}

function higherTier(left: PaceTier, right: PaceTier | undefined): PaceTier {
  if (!right) return left;
  return PACE_TIERS.indexOf(right) < PACE_TIERS.indexOf(left) ? right : left;
}

/** The index of a send method's options argument. */
function sendOptionsIndex(method: string): number | undefined {
  if (method === 'sendPoll') return 3;
  if (method === 'sendText' || method === 'sendMedia' || method === 'sendStickerPack' || method === 'sendContacts' || method === 'sendDocument') return 2;
  return undefined;
}

/** Options of a read that asks for interactive priority or carries a deadline (GroupControlReadOptions). */
function readOptions(method: string, args: readonly unknown[]): { interactive: boolean; signal?: AbortSignal | undefined } {
  const options = args[1];
  if (!isRecord(options)) return { interactive: false };
  const signal = isAbortSignal(options.signal) ? options.signal : undefined;
  return {
    interactive: options.governorPriority === 'interactive' && READ_OPTION_METHODS.has(method),
    ...(signal && READ_OPTION_METHODS.has(method) ? { signal } : {})
  };
}

const READ_OPTION_METHODS = new Set<string>([
  'getGroupMetadataSnapshot', 'getGroupParticipants', 'getGroupParticipantSnapshot', 'getGroupCapabilities'
]);

export interface PaceGateOptions {
  automationHold?: () => Promise<Date | null>;
  onCooldown?: (until: number) => Promise<void>;
  accountId: string;
  governor: GroupControlGovernorRuntime;
  /** The message pace. Without it, the gate refuses messages: no process may send unpaced. */
  privateMessageSafety?: PrivateMessageSafety | undefined;
  /** The buckets of the flow lane, shared with the governor's (same store, same keys). */
  budgetStore: GroupControlBudgetStore;
  policy: () => GroupControlGovernorPolicy | Promise<GroupControlGovernorPolicy>;
  /** Group snapshots (groupSnapshotCache.ts): the four group reads answered from what was read in the last 5 minutes. */
  snapshots?: GroupSnapshotCache | undefined;
  /**
   * Whether a plugin has queue priority on this account (declared and granted; pluginQueuePriority.ts). Work started by
   * a plugin that has it runs at the critical tier.
   */
  pluginQueuePriority?: ((pluginId: string) => boolean | Promise<boolean>) | undefined;
  /**
   * Step 3 (user 12-09): show "typing…" (or "recording…" for a voice note) before a text or media send, as a person
   * would, for about as long as the text takes to type (TYPING_MIN_MS to TYPING_MAX_MS). On the typing pace; skipped
   * when that is used up, for critical sends, and on any failure: it never holds a message back.
   */
  typing?: boolean | undefined;
  random?: (() => number) | undefined;
  /** The bot's own address, to tell whether another bot's member list shows it (local, no WhatsApp call). */
  currentBotWid?: (() => Promise<string | undefined>) | undefined;
  logger?: { info(object: unknown, message: string): void; warn(object: unknown, message: string): void } | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

const CACHED_READ_SET = new Set<string>(CACHED_GROUP_READS);

/** "Typing…" before a send: about 30 ms a character (a quick typist), between 1 and 4 seconds, ±20%. */
export const TYPING_MIN_MS = 1_000;
export const TYPING_MAX_MS = 4_000;
const TYPING_MS_PER_CHARACTER = 30;

function typingKind(method: string, args: readonly unknown[]): 'typing' | 'recording' | undefined {
  if (method === 'sendText') return 'typing';
  if (method !== 'sendMedia') return undefined;
  const options = isRecord(args[2]) ? args[2] : {};
  if (options.sticker === true) return undefined;
  return options.voice === true ? 'recording' : 'typing';
}

function typingLength(method: string, args: readonly unknown[]): number {
  if (method === 'sendText') return typeof args[1] === 'string' ? [...args[1]].length : 0;
  const caption = isRecord(args[2]) ? args[2].caption : undefined;
  return typeof caption === 'string' ? [...caption].length : 0;
}

/** Group reads are whatsmeow's (AGENTS.md): snapshots answer those, and a read pinned to another provider goes live. */
function whatsmeowRead(options: unknown): boolean {
  const required = isRecord(options) ? options.requiredProviderId : undefined;
  return required === undefined || required === 'whatsmeow';
}

/** How long a message waits inline for WhatsApp's stop to end before it is held (durable senders retry it then). */
const MESSAGE_STOP_INLINE_MS = 15_000;

export class PaceGateClosedError extends GroupControlGovernorClosedError {}

export class PaceGate {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly inFlight = new Set<Promise<unknown>>();
  private transport: TransportAdapter | undefined;
  /** Per group, how often its snapshots were dropped in this process: a read that started before isn't stored. */
  private readonly snapshotGenerations = new Map<string, number>();
  private closed = false;

  constructor(private readonly options: PaceGateOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** The tier a call runs at: the highest of the caller's context, a host-only login-code marker and an interactive read. */
  /** The router behind the gate, for "typing…" before sends (createPacedTransport binds it). */
  bindTransport(transport: TransportAdapter): void {
    this.transport = transport;
  }

  private async showTyping(method: string, args: readonly unknown[], chatId: string | undefined): Promise<void> {
    const transport = this.transport;
    if (!this.options.typing || !transport?.operateChat || !chatId) return;
    const kind = typingKind(method, args);
    if (!kind) return;
    const typedMs = Math.min(TYPING_MAX_MS, Math.max(TYPING_MIN_MS, typingLength(method, args) * TYPING_MS_PER_CHARACTER));
    const jitter = 0.8 + 0.4 * (this.options.random ?? Math.random)();
    try {
      await this.run('operateChat', [chatId, { kind }], () => Promise.resolve(transport.operateChat!(chatId, { kind } as never)));
    } catch {
      return;
    }
    await this.sleep(Math.round(typedMs * jitter));
  }

  /** Critical when the plugin that started this work has queue priority on the account. */
  private async withPluginPriority(tier: PaceTier): Promise<PaceTier> {
    if (tier === 'critical' || !this.options.pluginQueuePriority) return tier;
    const pluginId = currentBotSendOrigin()?.pluginId;
    if (!pluginId) return tier;
    const granted = await Promise.resolve(this.options.pluginQueuePriority(pluginId)).catch(() => false);
    return granted ? 'critical' : tier;
  }

  tierFor(method: string, args: readonly unknown[]): PaceTier {
    let tier: PaceTier = higherTier('background', currentPaceTier());
    const optionsIndex = sendOptionsIndex(method);
    const options = optionsIndex !== undefined ? args[optionsIndex] : undefined;
    if (isRecord(options) && (options as Record<PropertyKey, unknown>)[HOST_AUTHENTICATION_CODE_SEND] === true) tier = 'critical';
    if (readOptions(method, args).interactive) tier = higherTier(tier, 'interactive');
    return tier;
  }

  async run(method: RoutedTransportMethodName | ControlName, args: readonly unknown[], operation: () => Promise<unknown>): Promise<unknown> {
    if (this.closed) throw new PaceGateClosedError(this.options.accountId);
    const rule = resolvePaceRule(method, args);
    if (rule.lane !== 'local' && method !== 'start' && this.options.automationHold) {
      const check = async () => {
        const retryAt = await this.options.automationHold!();
        if (retryAt) throw new PrivateMessageHeldError({ retryAt, reason: 'whatsapp-stop',
          audience: typeof args[0] === 'string' && args[0].endsWith('@g.us') ? 'group' : 'contact' });
      };
      await check();
      const send = operation;
      operation = async () => { await check(); return send(); };
    }
    const tier = await this.withPluginPriority(this.tierFor(method, args));
    if (rule.lane === 'governed') {
      // The governor queues it, obeys WhatsApp's stop and records a rate limit on its own.
      const read = readOptions(method, args);
      const runOptions: GroupControlGovernorRunOptions = {
        tier,
        ...(rule.paceClass ? { paceClass: rule.paceClass } : {}),
        ...(read.signal ? { signal: read.signal } : {})
      };
      const live = () => this.options.governor.run(method as RoutedTransportMethodName, operation, runOptions);
      const chatId = typeof args[0] === 'string' ? args[0] : undefined;
      if (chatId && this.options.snapshots && CACHED_READ_SET.has(method) && whatsmeowRead(args[1]) && !freshEvidence.getStore()) {
        return this.cachedRead(method as CachedGroupRead, chatId, live);
      }
      const isRead = rule.paceClass ? rule.paceClass === 'lookup'
        : (TRANSPORT_GROUP_CONTROL_POLICIES as Record<string, { lane: string; priority?: string }>)[method]?.priority === 'read';
      if (!isRead && chatId?.endsWith('@g.us')) {
        // The bot changes the group: nobody may read the old state from the cache afterwards.
        try {
          return await live();
        } finally {
          await this.dropSnapshots(chatId);
        }
      }
      return live();
    }
    return this.track(async () => {
      if (rule.lane === 'local') return operation();
      if (rule.lane === 'message') return this.runMessage(method, args, rule, tier, operation);
      return this.runFlow(method, rule.paceClass, tier, operation);
    });
  }

  /** The event handlers, dropping a group's snapshots before anyone hears of a member change in it. */
  observe(handlers: TransportEventHandlers): TransportEventHandlers {
    return {
      ...handlers,
      onParticipantChange: async (event) => {
        await this.dropSnapshots(event.chatId);
        return handlers.onParticipantChange?.(event);
      }
    };
  }

  private async cachedRead(method: CachedGroupRead, chatId: string, live: () => Promise<unknown>): Promise<unknown> {
    const cache = this.options.snapshots!;
    const accountId = this.options.accountId;
    const own = await cache.get(accountId, method, chatId).catch(() => undefined);
    if (own) return own.value;
    if (method === 'getGroupParticipants') {
      // Another bot's member list, only if it shows this bot as a member (a crew in the same group).
      const shared = await cache.getShared(chatId).catch(() => undefined);
      if (shared && shared.accountId !== accountId && await this.isListed(shared.participants)) return shared.participants;
    }
    const generation = this.snapshotGenerations.get(chatId) ?? 0;
    const value = await live();
    if ((this.snapshotGenerations.get(chatId) ?? 0) !== generation) return value;
    const at = this.now();
    const participants = method === 'getGroupParticipants' ? value
      : method === 'getGroupParticipantSnapshot' && isRecord(value) ? value.participants : undefined;
    await Promise.all([
      cache.set(accountId, method, chatId, value, at),
      ...(Array.isArray(participants) ? [cache.setShared(chatId, { participants: participants as GroupParticipant[], at, accountId })] : [])
    ]).catch((error: unknown) => this.options.logger?.warn({ error, chatId }, 'Could not keep a group snapshot'));
    return value;
  }

  private async isListed(participants: readonly GroupParticipant[]): Promise<boolean> {
    const own = await this.options.currentBotWid?.().catch(() => undefined);
    return Boolean(own) && participants.some((participant) => participant.wid === own);
  }

  private async dropSnapshots(chatId: string): Promise<void> {
    if (!this.options.snapshots) return;
    this.snapshotGenerations.set(chatId, (this.snapshotGenerations.get(chatId) ?? 0) + 1);
    if (this.snapshotGenerations.size > 10_000) this.snapshotGenerations.clear();
    await this.options.snapshots.invalidate(this.options.accountId, chatId)
      .catch((error: unknown) => this.options.logger?.warn({ error, chatId }, 'Could not drop a group snapshot'));
  }

  /** Stops admitting calls, then waits for the ones already admitted (the providers may be stopping meanwhile). */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.inFlight]);
  }

  private async track<T>(operation: () => Promise<T>): Promise<T> {
    const active = operation();
    this.inFlight.add(active);
    const forget = () => this.inFlight.delete(active);
    active.then(forget, forget);
    return active;
  }

  private async runMessage(
    method: string,
    args: readonly unknown[],
    rule: Extract<ResolvedPaceRule, { lane: 'message' }>,
    tier: PaceTier,
    operation: () => Promise<unknown>
  ): Promise<unknown> {
    const safety = this.options.privateMessageSafety;
    const target = rule.chatId ?? (typeof args[0] === 'string' ? args[0] : undefined);
    const privateChatId = rule.operation ? undefined
      : method === 'operateChat' ? (target ? privateSendTargetChatId('sendText', [target]) : undefined)
        : privateSendTargetChatId(method, args);
    const group = privateChatId === undefined;
    if (!safety) {
      throw new PrivateMessageHeldError({ retryAt: new Date(this.now() + 5 * 60_000), reason: 'safety-unavailable', audience: group ? 'group' : 'first-contact' });
    }
    await this.awaitWhatsAppStop(method, MESSAGE_STOP_INLINE_MS, (retryAt) =>
      new PrivateMessageHeldError({ retryAt, reason: 'whatsapp-stop', audience: group ? 'group' : 'contact' }));
    const sendOptions = method === 'sendText' ? args[2] as Record<PropertyKey, unknown> | undefined : undefined;
    if (privateChatId) {
      // A crew-reserved send took its pace on this account's state when its employer chose it.
      if (sendOptions?.[CREW_RESERVED_PRIVATE_SEND] !== true) await safety.admit(privateChatId, { tier });
    } else if (rule.operation || method === 'operateChat' || isGroupMessageOperation(method, args)) {
      await safety.admitGroupMessage(groupMessageTargetChatId([target]), { tier });
    } else {
      // A message the message pace can't place (no chat): paced as a group message without a chat.
      await safety.admitGroupMessage(undefined, { tier });
    }
    if (tier !== 'critical' && currentBotSendOrigin()?.kind !== 'operator') await this.showTyping(method, args, target);
    try {
      return await operation();
    } catch (error) {
      if (privateChatId) await safety.noteSendFailure(error);
      if (isReachoutTimelockError(error)) await safety.noteReachoutTimelock({ active: true });
      await this.noteRateLimit(method, error);
      throw error;
    }
  }

  private async runFlow(method: string, paceClass: GroupControlPaceClass, tier: PaceTier, operation: () => Promise<unknown>): Promise<unknown> {
    const policy = await this.options.policy();
    // Presence is disposable. Connecting can wait indefinitely and other flow calls use the governor's inline wait.
    const maxWaitMs = paceClass === 'presence' ? 0 : method === 'start' ? Number.POSITIVE_INFINITY : policy.maxEligibilityWaitMs;
    const refuse = (retryAt: Date, why: string) => new TransportRateLimitError({
      providerId: 'transport-governor',
      method,
      source: 'local_cooldown',
      outcome: 'not_attempted',
      retryAfterMs: Math.max(0, retryAt.getTime() - this.now()),
      retryAt,
      message: `WhatsApp method ${method} was not attempted: account ${this.options.accountId} ${why}; next at ${retryAt.toISOString()}.`
    });
    // Connecting asks nothing of anyone (it receives); holding it through a pause would leave the account deaf and fail
    // the runtime's start. It still keeps its own pace.
    if (method !== 'start') {
      await this.awaitWhatsAppStop(method, maxWaitMs, (retryAt) => refuse(retryAt, 'is paused after a WhatsApp rate limit'), paceClass !== 'presence');
    }
    const bucket = groupControlBucketPolicy(policy, paceClass);
    const deadline = this.now() + maxWaitMs;
    for (;;) {
      const taken = await this.options.budgetStore.take(this.options.accountId, paceClass, this.now(), bucket, {
        reserve: paceReserve(tier, bucket.burst),
        force: tier === 'critical' && paceClass !== 'presence'
      });
      if (taken.ok) break;
      if (maxWaitMs === 0 || taken.retryAtMs > deadline) throw refuse(new Date(taken.retryAtMs), `is at its pace for ${PACE_CLASS_NAMES[paceClass]}`);
      await this.sleep(Math.max(1, taken.retryAtMs - this.now()));
    }
    try {
      return await operation();
    } catch (error) {
      await this.noteRateLimit(method, error);
      throw error;
    }
  }

  /** Waits out WhatsApp's stop on the account, or throws when it lasts past `maxWaitMs` (pace gate: no exceptions). */
  private async awaitWhatsAppStop(method: string, maxWaitMs: number, refuse: (retryAt: Date) => Error, reportHold = true): Promise<void> {
    for (;;) {
      const until = await this.options.governor.stoppedUntil?.();
      if (until === undefined || until <= this.now()) return;
      if (until - this.now() > maxWaitMs) {
        if (reportHold) this.options.logger?.info({ method, retryAt: new Date(until).toISOString() }, 'WhatsApp call held: the account is paused after a rate limit');
        throw refuse(new Date(until));
      }
      await this.sleep(until - this.now());
    }
  }

  private async noteRateLimit(method: string, error: unknown): Promise<void> {
    const rateLimit = findTransportRateLimitError(error);
    if (rateLimit?.source !== 'provider') return;
    await this.options.governor.noteProviderRateLimit?.(method as RoutedTransportMethodName, rateLimit)
      .catch((failure: unknown) => this.options.logger?.warn({ error: failure, method }, 'Could not record a WhatsApp rate limit'));
    if (this.options.onCooldown) {
      const until = await this.options.governor.stoppedUntil?.();
      if (until) await this.options.onCooldown(until).catch(error => this.options.logger?.warn({ error }, 'Could not display cooldown'));
    }
  }
}

const PACE_CLASS_NAMES: Record<GroupControlPaceClass, string> = {
  lookup: 'lookups',
  groupChange: 'group changes',
  groupCreate: 'creations',
  contactSave: 'contact and account changes',
  media: 'media downloads',
  receipt: 'read receipts',
  presence: 'typing indicators',
  session: 'connections and pairing'
};

/**
 * The account's transport: the router behind the pace gate. Only methods and controls with a lane are reachable;
 * stopping fences the gate first, then closes the governor and the message pace while the providers stop.
 */
export function createPacedTransport(
  router: TransportAdapter,
  gate: PaceGate,
  options: { close: () => Promise<void> }
): TransportAdapter {
  gate.bindTransport(router);
  return new Proxy(router, {
    get(target, property, receiver) {
      if (typeof property !== 'string') return Reflect.get(target, property, receiver);
      if (property === 'start') {
        return (handlers: TransportEventHandlers) => gate.run('start', [handlers], () => target.start(gate.observe(handlers)));
      }
      if (property === 'stop') {
        return async () => {
          const results = await Promise.allSettled([gate.close(), options.close(), target.stop()]);
          const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
          if (failures.length === 1) throw failures[0];
          if (failures.length > 1) throw new AggregateError(failures, 'The pace gate and WhatsApp providers failed to stop.');
        };
      }
      const rule: TransportPaceRule | undefined = TRANSPORT_METHOD_NAME_SET.has(property as RoutedTransportMethodName)
        ? TRANSPORT_PACE_RULES[property as RoutedTransportMethodName]
        : property in ROUTER_CONTROL_PACE_RULES ? ROUTER_CONTROL_PACE_RULES[property as ControlName] : undefined;
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      if (!rule) return undefined;
      // Asks WhatsApp nothing: as it is (some of these are synchronous).
      if (rule.lane === 'local') return (...args: unknown[]) => value.apply(target, args);
      return (...args: unknown[]) => gate.run(property as RoutedTransportMethodName, args, () => Promise.resolve(value.apply(target, args)));
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value
    && typeof (value as AbortSignal).addEventListener === 'function';
}
