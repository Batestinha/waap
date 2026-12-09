import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';
import { findTransportRateLimitError } from './transportErrors';
import { structuralTrafficBounds, type TrafficLimitBounds } from './trafficLimitBounds';
import { bucketIsFull, bucketLevel, bucketReadyAt, bucketTake, paceReserve, type PaceBucket, type PaceBucketPolicy, type PaceTier } from './pace';

/**
 * Account-wide pace of messages, enforced for every sender at the transport router.
 *
 * WhatsApp restricts accounts whose private messages look like bulk or automated messaging: many people messaged first,
 * identical texts, bursts. A bot is far better off slow than restricted, so every sender (plugins, flows, the assistant,
 * operator sends and scripts) is held to this pace.
 *
 * User 12-09: rates, not hourly or daily quotas ("it simply prevents quick bursts ... no more quota, just a rate"). Each
 * kind of message has a token bucket (pace.ts): a long-run interval and a burst, plus a minimum gap. What is over the pace
 * waits its turn; nothing fills up for the hour or the day. The figures come from WhatsApp's documentation, field
 * reports of other WhatsApp clients and this deployment's own rate limits (docs/private-message-safety.md):
 * - anyone: private messages 2 s (+ up to 2 s) apart, one per 3 s in the long run, 10 at once; to one person, one per
 *   6 s, 5 at once (Meta's pair rate);
 * - people who never wrote privately (first contacts, newcomers and requesters alike: since July 2026 WhatsApp
 *   time-locks linked devices that message them, and counts every unanswered message against a monthly cap): a new
 *   person every 90 minutes, 3 at once, at least 10 minutes apart, and one message each until they reply. After
 *   WhatsApp throttles a private send, they pause (6 hours, doubling);
 * - group messages and message operations (edits, deletes, pins, poll votes): 2 s apart, one per 6 s, 10 at once,
 *   and in one chat one per 6 s, 5 at once.
 */
export interface PrivateMessageSafetyPolicy {
  /** Minimum time between any two private messages of the account. */
  privateSpacingMs: number;
  /** Random extra time added to the private and group spacing. */
  spacingJitterMs: number;
  /** Private messages to anyone: one per interval in the long run, up to the burst back to back. */
  privateIntervalMs: number;
  privateBurst: number;
  /** Private messages to one person. */
  personIntervalMs: number;
  personBurst: number;
  /** People who never wrote privately: a new one per interval, up to the burst; 0 stops them entirely. */
  newPersonIntervalMs: number;
  newPersonBurst: number;
  /** Minimum time between two new people. */
  newPersonSpacingMs: number;
  /** Messages someone who never wrote privately may get until they reply. */
  messagesUntilReply: number;
  /** People who never wrote stop for this long after WhatsApp throttles a private send; repeats double it. */
  throttlePauseMs: number;
  maxThrottlePauseMs: number;
  /** A throttle streak resets after this long without throttling. */
  strikeResetAfterMs: number;
  /** How long a command or assistant invocation marks the person as a requester (crew routing keeps them with the bot). */
  requesterWindowMs: number;
  /** How long after joining a managed group someone counts as a newcomer. */
  newcomerWindowMs: number;
  /** A wait shorter than this is waited out inline; anything longer holds the message. */
  maxInlineWaitMs: number;
  /** Minimum time between two group messages or message operations. */
  groupMessageSpacingMs: number;
  /** Group messages and message operations, all chats: one per interval, up to the burst. */
  groupMessageIntervalMs: number;
  groupMessageBurst: number;
  /** Group messages and message operations in one chat. */
  groupChatIntervalMs: number;
  groupChatBurst: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY: PrivateMessageSafetyPolicy = Object.freeze({
  privateSpacingMs: 2_000,
  spacingJitterMs: 2_000,
  privateIntervalMs: 3_000,
  privateBurst: 10,
  personIntervalMs: 6_000,
  personBurst: 5,
  newPersonIntervalMs: 90 * MINUTE,
  newPersonBurst: 3,
  newPersonSpacingMs: 10 * MINUTE,
  messagesUntilReply: 1,
  throttlePauseMs: 6 * HOUR,
  maxThrottlePauseMs: DAY,
  strikeResetAfterMs: DAY,
  requesterWindowMs: 6 * HOUR,
  newcomerWindowMs: DAY,
  maxInlineWaitMs: 15_000,
  groupMessageSpacingMs: 2_000,
  groupMessageIntervalMs: 6_000,
  groupMessageBurst: 10,
  groupChatIntervalMs: 6_000,
  groupChatBurst: 5
});

/** Preset values; Standard is the default. Slower presets double and quadruple the waits and shrink the bursts. */
export const PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES: Record<'standard' | 'cautious' | 'extra-cautious', PrivateMessageSafetyPolicy> = {
  standard: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  cautious: {
    ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
    privateSpacingMs: 4_000,
    spacingJitterMs: 4_000,
    privateIntervalMs: 6_000,
    privateBurst: 5,
    personIntervalMs: 12_000,
    personBurst: 3,
    newPersonIntervalMs: 3 * HOUR,
    newPersonBurst: 2,
    newPersonSpacingMs: 20 * MINUTE,
    throttlePauseMs: 12 * HOUR,
    groupMessageSpacingMs: 4_000,
    groupMessageIntervalMs: 12_000,
    groupMessageBurst: 5,
    groupChatIntervalMs: 12_000,
    groupChatBurst: 3
  },
  'extra-cautious': {
    ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
    privateSpacingMs: 8_000,
    spacingJitterMs: 8_000,
    privateIntervalMs: 12_000,
    privateBurst: 3,
    personIntervalMs: 24_000,
    personBurst: 2,
    newPersonIntervalMs: 6 * HOUR,
    newPersonBurst: 1,
    newPersonSpacingMs: 40 * MINUTE,
    throttlePauseMs: DAY,
    groupMessageSpacingMs: 8_000,
    groupMessageIntervalMs: 24_000,
    groupMessageBurst: 3,
    groupChatIntervalMs: 24_000,
    groupChatBurst: 2
  }
};

/**
 * The pace keys (user 12-09): missing from a policy saved before them, they take the values of the preset it was saved
 * from instead of Standard's.
 */
export const HUMAN_PACE_PRIVATE_KEYS = [
  'privateIntervalMs', 'privateBurst', 'personIntervalMs', 'personBurst', 'newPersonIntervalMs', 'newPersonBurst', 'newPersonSpacingMs',
  'groupMessageSpacingMs', 'groupMessageIntervalMs', 'groupMessageBurst', 'groupChatIntervalMs', 'groupChatBurst'
] as const satisfies ReadonlyArray<keyof PrivateMessageSafetyPolicy>;

/** Burst sizes and counts, not durations. */
export const PRIVATE_MESSAGE_BURST_KEYS = ['privateBurst', 'personBurst', 'newPersonBurst', 'messagesUntilReply', 'groupMessageBurst', 'groupChatBurst'] as const satisfies ReadonlyArray<keyof PrivateMessageSafetyPolicy>;

/** Hourly and daily budgets replaced by rates on 12-09; still found in saved settings and dropped when read. */
export const RETIRED_PRIVATE_MESSAGE_SAFETY_POLICY_KEYS = [
  'firstContactsPerDay', 'firstContactSpacingMs', 'messagesPerFirstContactPerDay', 'newChatMessagesPerHour', 'newcomersPerDay',
  'privateMessagesPerHour', 'peopleMessagedPerHour', 'peopleMessagedPerDay', 'groupMessagesPerHour', 'groupMessagesPerDay'
] as const;

/**
 * Which preset a saved policy was made from. Before 12-09 its first-contact limit told (it differs between all three);
 * after, its private spacing does.
 */
export function presetForPrivatePolicy(saved: Record<string, unknown>): 'standard' | 'cautious' | 'extra-cautious' {
  const firstContacts = saved.firstContactsPerDay;
  if (typeof firstContacts === 'number') {
    if (firstContacts <= 1) return 'extra-cautious';
    if (firstContacts <= 2) return 'cautious';
    return 'standard';
  }
  const spacing = typeof saved.privateSpacingMs === 'number' ? saved.privateSpacingMs : DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.privateSpacingMs;
  if (spacing >= PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES['extra-cautious'].privateSpacingMs) return 'extra-cautious';
  if (spacing >= PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious.privateSpacingMs) return 'cautious';
  return 'standard';
}

/**
 * The default traffic limits of message safety: how low or high each value may be set for an account until its traffic
 * limits (`transport.trafficLimits`) say otherwise. By default no pace goes past double Standard's.
 */
export const PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS: Record<keyof PrivateMessageSafetyPolicy, TrafficLimitBounds> = {
  privateSpacingMs: { min: 1_000, max: MINUTE },
  spacingJitterMs: { min: 0, max: MINUTE },
  privateIntervalMs: { min: 1_500, max: HOUR },
  privateBurst: { min: 1, max: 20 },
  personIntervalMs: { min: 3_000, max: HOUR },
  personBurst: { min: 1, max: 10 },
  newPersonIntervalMs: { min: 45 * MINUTE, max: 7 * DAY },
  newPersonBurst: { min: 0, max: 6 },
  newPersonSpacingMs: { min: 5 * MINUTE, max: DAY },
  messagesUntilReply: { min: 1, max: 3 },
  throttlePauseMs: { min: 30 * MINUTE, max: DAY },
  maxThrottlePauseMs: { min: 30 * MINUTE, max: 3 * DAY },
  strikeResetAfterMs: { min: HOUR, max: 3 * DAY },
  requesterWindowMs: { min: 10 * MINUTE, max: DAY },
  newcomerWindowMs: { min: HOUR, max: 3 * DAY },
  maxInlineWaitMs: { min: 0, max: MINUTE },
  groupMessageSpacingMs: { min: 1_000, max: MINUTE },
  groupMessageIntervalMs: { min: 3_000, max: HOUR },
  groupMessageBurst: { min: 1, max: 20 },
  groupChatIntervalMs: { min: 3_000, max: HOUR },
  groupChatBurst: { min: 1, max: 10 }
};

const PRIVATE_MESSAGE_SAFETY_STRUCTURAL_BOUNDS = structuralTrafficBounds(PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS);

/** Only what keeps the policy meaningful (whole numbers, timer-sized); how far each value may go is the traffic limits'. */
export function validatePrivateMessageSafetyPolicy(policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyPolicy {
  for (const [key, bounds] of Object.entries(PRIVATE_MESSAGE_SAFETY_STRUCTURAL_BOUNDS) as Array<[keyof PrivateMessageSafetyPolicy, TrafficLimitBounds]>) {
    const value = policy[key];
    if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      throw new Error(`Private message safety ${key} must be an integer from ${bounds.min} to ${bounds.max}.`);
    }
  }
  if (policy.maxThrottlePauseMs < policy.throttlePauseMs) {
    throw new Error('Private message safety maxThrottlePauseMs must be at least throttlePauseMs.');
  }
  return policy;
}

export type PrivateMessageAudience = 'contact' | 'requester' | 'newcomer' | 'first-contact';
/** A held message's audience: a private one's, or 'group' for group messages and message operations. */
export type HeldMessageAudience = PrivateMessageAudience | 'group';
export type PrivateMessageHoldReason =
  | 'throttle-pause'
  | 'awaiting-reply'
  | 'new-people-stopped'
  | 'new-person-pace'
  | 'person-pace'
  | 'private-pace'
  | 'group-pace'
  | 'group-chat-pace'
  | 'spacing'
  | 'safety-unavailable'
  /** WhatsApp rate-limited the account: all of its traffic pauses (pace gate). */
  | 'whatsapp-stop';

/** Nothing was sent. The message may be retried at `retryAt`; durable senders reschedule it. */
export class PrivateMessageHeldError extends Error {
  readonly code = 'private_message_held';
  readonly retryAt: Date;
  readonly reason: PrivateMessageHoldReason;
  readonly audience: HeldMessageAudience;

  constructor(input: { retryAt: Date; reason: PrivateMessageHoldReason; audience: HeldMessageAudience }) {
    super(input.audience === 'group'
      ? `Group message held by the account's message pace (${input.reason}) until ${input.retryAt.toISOString()}.`
      : `Private message held by the account's private message safety (${input.reason}) until ${input.retryAt.toISOString()}.`);
    this.name = 'PrivateMessageHeldError';
    this.retryAt = input.retryAt;
    this.reason = input.reason;
    this.audience = input.audience;
  }
}

export function isPrivateMessageHeldError(error: unknown): error is PrivateMessageHeldError {
  return error instanceof PrivateMessageHeldError
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'private_message_held'
      && (error as { retryAt?: unknown }).retryAt instanceof Date);
}

const PRIVATE_SEND_METHODS = new Set(['sendNativeAlbumPart','sendNativeWebMessage','sendNativePrompt', 'sendText', 'sendPoll', 'sendMedia', 'sendDocument', 'sendStickerPack', 'sendContacts', 'sendScheduledEvent']);

/**
 * Message operations that count against the group-message pace wherever they happen: they are messages to
 * WhatsApp (an edit, a deletion, a pin, a vote), not new private conversations.
 */
const MESSAGE_OPERATION_METHODS = new Set(['editMessage', 'deleteMessage', 'pinMessage', 'unpinMessage', 'voteInPoll', 'sendGroupHistoryBundle']);

/** Whether a transport invocation is a group message or a message operation (human pace, Core API 0.3.61). */
export function isGroupMessageOperation(methodName: string, args: readonly unknown[]): boolean {
  if (MESSAGE_OPERATION_METHODS.has(methodName)) return true;
  return PRIVATE_SEND_METHODS.has(methodName) && typeof args[0] === 'string' && privateSendTargetChatId(methodName, args) === undefined;
}

/** The group chat a group message or message operation goes to, when its first argument names one. */
export function groupMessageTargetChatId(args: readonly unknown[]): string | undefined {
  const chatId = args[0];
  return typeof chatId === 'string' && chatId.trim().toLowerCase().endsWith('@g.us') ? chatId.trim() : undefined;
}

/** The private chat a transport invocation sends a new message to, if any. */
export function privateSendTargetChatId(methodName: string, args: readonly unknown[]): string | undefined {
  if (!PRIVATE_SEND_METHODS.has(methodName)) return undefined;
  const chatId = args[0];
  if (typeof chatId !== 'string') return undefined;
  const normalized = chatId.trim().toLowerCase();
  if (!normalized.includes('@') || normalized.endsWith('@g.us') || normalized.endsWith('@broadcast')
    || normalized.endsWith('@newsletter')) return undefined;
  return chatId.trim();
}

/** How long an unanswered message to someone who never wrote is remembered (WhatsApp's unanswered-message cap is monthly). */
export const UNANSWERED_MEMORY_MS = 30 * DAY;

/**
 * Durable per-account state. Buckets that are full again and old entries are dropped on every decision. Fields of the
 * hourly and daily budgets before 12-09 (newChatSends, firstContacts, recipientSends, newcomerSends, privateSends, people,
 * groupSends) are carried into the pace once, then dropped.
 */
export interface PrivateMessageSafetyState {
  v: 1;
  lastSendAt?: number | undefined;
  pauseUntil?: number | undefined;
  strikes?: { count: number; lastAt: number } | undefined;
  /** Requesters until the given time. */
  requesters: Record<string, number>;
  /** Newcomers (joined a managed group) until the given time. */
  newcomers?: Record<string, number> | undefined;
  /** Private messages to anyone. */
  privateBucket?: PaceBucket | undefined;
  /** Private messages per person. */
  personBuckets?: Record<string, PaceBucket> | undefined;
  /** New people (never wrote privately), and when the last one was messaged. */
  newPersonBucket?: PaceBucket | undefined;
  lastNewPersonAt?: number | undefined;
  /** People who never wrote: messages sent since, and the last one's time (kept UNANSWERED_MEMORY_MS). */
  unanswered?: Record<string, { n: number; at: number }> | undefined;
  /** Group messages and message operations, all chats and per chat. */
  groupBucket?: PaceBucket | undefined;
  groupChatBuckets?: Record<string, PaceBucket> | undefined;
  lastGroupSendAt?: number | undefined;
  /** Before 12-09; read once (see above). */
  newChatSends?: number[] | undefined;
  firstContacts?: Array<[string, number]> | undefined;
  recipientSends?: Record<string, number[]> | undefined;
  newcomerSends?: Array<[string, number]> | undefined;
  privateSends?: number[] | undefined;
  people?: Record<string, number> | undefined;
  groupSends?: number[] | undefined;
}

export function emptyPrivateMessageSafetyState(): PrivateMessageSafetyState {
  return { v: 1, requesters: {}, newcomers: {}, personBuckets: {}, unanswered: {}, groupChatBuckets: {} };
}

export type PrivateMessageSafetyOutcome =
  | { kind: 'send'; audience: PrivateMessageAudience }
  /** The pace allows it at `untilMs`: a short wait is waited out inline, a long one holds the message. */
  | { kind: 'wait'; untilMs: number; reason: PrivateMessageHoldReason; audience: PrivateMessageAudience }
  /** Held, never waited out inline; `untilMs` is Infinity when only a reply can release it. */
  | { kind: 'hold'; untilMs: number; reason: PrivateMessageHoldReason; audience: PrivateMessageAudience };

const bucketOf = (intervalMs: number, burst: number): PaceBucketPolicy => ({ intervalMs, burst });

function keptBuckets(buckets: Record<string, PaceBucket> | undefined, now: number, policy: PaceBucketPolicy): Record<string, PaceBucket> {
  const kept: Record<string, PaceBucket> = {};
  for (const [key, bucket] of Object.entries(buckets ?? {})) {
    if (!bucketIsFull(bucket, now, policy)) kept[key] = bucket;
  }
  return kept;
}

function keptBucket(bucket: PaceBucket | undefined, now: number, policy: PaceBucketPolicy): PaceBucket | undefined {
  return bucketIsFull(bucket, now, policy) ? undefined : bucket;
}

/** A state from before 12-09: its last day's sends become the pace's starting point, so an upgrade hands out no fresh burst. */
function carriedOver(state: PrivateMessageSafetyState, now: number, policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyState {
  const legacy = state.newChatSends || state.firstContacts || state.recipientSends || state.newcomerSends || state.privateSends
    || state.people || state.groupSends;
  if (!legacy) return state;
  const unanswered = { ...state.unanswered };
  for (const [chatId, times] of Object.entries(state.recipientSends ?? {})) {
    const recent = times.filter((time) => time > now - DAY);
    if (recent.length && !unanswered[chatId]) unanswered[chatId] = { n: recent.length, at: Math.max(...recent) };
  }
  const newPeople = [...(state.firstContacts ?? []), ...(state.newcomerSends ?? [])].map(([, time]) => time)
    .filter((time) => time > now - policy.newPersonIntervalMs * Math.max(1, policy.newPersonBurst));
  const privateRecent = (state.privateSends ?? []).filter((time) => time > now - policy.privateIntervalMs * policy.privateBurst).length;
  const groupRecent = (state.groupSends ?? []).filter((time) => time > now - policy.groupMessageIntervalMs * policy.groupMessageBurst).length;
  const {
    newChatSends: _a, firstContacts: _b, recipientSends: _c, newcomerSends: _d, privateSends: _e, people: _f, groupSends: _g, ...rest
  } = state;
  return {
    ...rest,
    unanswered,
    ...(newPeople.length ? { newPersonBucket: { tokens: Math.max(0, policy.newPersonBurst - newPeople.length), at: now },
      lastNewPersonAt: Math.max(...newPeople) } : {}),
    ...(privateRecent ? { privateBucket: { tokens: Math.max(0, policy.privateBurst - privateRecent), at: now } } : {}),
    ...(groupRecent ? { groupBucket: { tokens: Math.max(0, policy.groupMessageBurst - groupRecent), at: now } } : {})
  };
}

function pruned(previous: PrivateMessageSafetyState, now: number, policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyState {
  const state = carriedOver(previous, now, policy);
  const requesters: Record<string, number> = {};
  for (const [chatId, until] of Object.entries(state.requesters ?? {})) {
    if (until > now) requesters[chatId] = until;
  }
  const newcomers: Record<string, number> = {};
  for (const [chatId, until] of Object.entries(state.newcomers ?? {})) {
    if (until > now) newcomers[chatId] = until;
  }
  const unanswered: Record<string, { n: number; at: number }> = {};
  for (const [chatId, entry] of Object.entries(state.unanswered ?? {})) {
    if (entry.at > now - UNANSWERED_MEMORY_MS) unanswered[chatId] = entry;
  }
  const privateBucket = keptBucket(state.privateBucket, now, bucketOf(policy.privateIntervalMs, policy.privateBurst));
  const newPersonBucket = keptBucket(state.newPersonBucket, now, bucketOf(policy.newPersonIntervalMs, Math.max(1, policy.newPersonBurst)));
  const groupBucket = keptBucket(state.groupBucket, now, bucketOf(policy.groupMessageIntervalMs, policy.groupMessageBurst));
  return {
    v: 1,
    ...(state.lastSendAt !== undefined ? { lastSendAt: state.lastSendAt } : {}),
    ...(state.pauseUntil !== undefined && state.pauseUntil > now ? { pauseUntil: state.pauseUntil } : {}),
    ...(state.strikes && now - state.strikes.lastAt < policy.strikeResetAfterMs ? { strikes: state.strikes } : {}),
    requesters,
    newcomers,
    ...(privateBucket ? { privateBucket } : {}),
    personBuckets: keptBuckets(state.personBuckets, now, bucketOf(policy.personIntervalMs, policy.personBurst)),
    ...(newPersonBucket ? { newPersonBucket } : {}),
    ...(state.lastNewPersonAt !== undefined && state.lastNewPersonAt > now - policy.newPersonSpacingMs ? { lastNewPersonAt: state.lastNewPersonAt } : {}),
    unanswered,
    ...(groupBucket ? { groupBucket } : {}),
    groupChatBuckets: keptBuckets(state.groupChatBuckets, now, bucketOf(policy.groupChatIntervalMs, policy.groupChatBurst)),
    ...(state.lastGroupSendAt !== undefined ? { lastGroupSendAt: state.lastGroupSendAt } : {})
  };
}

/**
 * Host-only marker for the MFA service's login-code sends (the code and its explanation): the pace gate sends them as
 * critical work (pace.ts tiers). It is a Symbol on purpose: plugin send options cross a JSON bridge and can't carry one,
 * so no plugin can claim it. `sensitiveContent` keeps only its archive/origin meaning.
 */
export const HOST_AUTHENTICATION_CODE_SEND: unique symbol = Symbol('wabp.host-authentication-code-send');

/** Spread into the send options of a host login-code send. */
export function hostAuthenticationCodeSend(): { [HOST_AUTHENTICATION_CODE_SEND]: true } {
  return { [HOST_AUTHENTICATION_CODE_SEND]: true };
}

/**
 * A private send whose pace was already taken on this account's state (by its crew employer choosing it as the
 * sender, see reservePrivateSend). The pace gate doesn't take it twice (WhatsApp's stop still holds it); nothing else
 * may set it.
 */
export const CREW_RESERVED_PRIVATE_SEND: unique symbol = Symbol('wabp.crew-reserved-private-send');

export function crewReservedPrivateSend(): { [CREW_RESERVED_PRIVATE_SEND]: true } {
  return { [CREW_RESERVED_PRIVATE_SEND]: true };
}

/** Who the person is to this account right now (contact, requester, newcomer or first contact), without changing anything. */
export async function peekPrivateAudience(input: {
  store: PrivateMessageSafetyStore; accountId: string; chatId: string; isContact: boolean; now: number;
  /** The person's other addresses (persistedPrivateChatAliases). */
  aliases?: readonly string[] | undefined;
}): Promise<PrivateMessageAudience> {
  if (input.isContact) return 'contact';
  const keys = personKeys(input.chatId, input.aliases);
  return input.store.update(input.accountId, (state) => ({
    state,
    result: latestOf(state.requesters, keys) > input.now ? 'requester'
      : latestOf(state.newcomers, keys) > input.now ? 'newcomer' : 'first-contact'
  }));
}

/** Messages still unanswered by someone who never wrote to this account (crew hand-offs carry the count). */
export async function peekUnanswered(input: {
  store: PrivateMessageSafetyStore; accountId: string; chatId: string; now: number; aliases?: readonly string[] | undefined;
}): Promise<number> {
  const keys = personKeys(input.chatId, input.aliases);
  return input.store.update(input.accountId, (state) => ({
    state,
    result: keys.reduce((sum, key) => {
      const entry = state.unanswered?.[key];
      return sum + (entry && entry.at > input.now - UNANSWERED_MEMORY_MS ? entry.n : 0);
    }, 0)
  }));
}

/** The person's state keys: the address used, then their other saved addresses. */
function personKeys(chatId: string, aliases: readonly string[] | undefined): string[] {
  return [...new Set([chatId, ...(aliases ?? [])])];
}

/** The latest "until" any of the person's addresses has in a requester or newcomer map. */
function latestOf(map: Record<string, number> | undefined, keys: readonly string[]): number {
  return Math.max(0, ...keys.map((key) => map?.[key] ?? 0));
}

/**
 * Takes one private send's pace on an account's state if it allows the send right now (spacing included), and reports
 * the audience; otherwise changes nothing and returns undefined. `newcomer` first records the person as a newcomer on
 * that account (they joined a group the crew manages). `unansweredElsewhere`: messages the person already got from other
 * bots of the crew without replying, so a hand-off can't reset "one message until they reply".
 */
export async function reservePrivateSend(input: {
  store: PrivateMessageSafetyStore; accountId: string; chatId: string; isContact: boolean; now: number;
  policy: PrivateMessageSafetyPolicy; newcomer?: boolean | undefined; unansweredElsewhere?: number | undefined;
  aliases?: readonly string[] | undefined;
}): Promise<PrivateMessageAudience | undefined> {
  const policy = validatePrivateMessageSafetyPolicy({ ...input.policy });
  return input.store.update(input.accountId, (state) => {
    const seeded = input.newcomer && !input.isContact ? markPrivateNewcomer(state, input.chatId, input.now, policy) : state;
    const decided = decidePrivateMessage(seeded, { chatId: input.chatId, isContact: input.isContact, now: input.now, jitterMs: 0, policy,
      unansweredElsewhere: input.unansweredElsewhere, aliases: input.aliases });
    return decided.outcome.kind === 'send'
      ? { state: decided.state, result: decided.outcome.audience }
      : { state, result: undefined };
  });
}

/**
 * Decides one private message and, when it may be sent, records it. Holds come before waits so a long hold never waits
 * inline first. Recording happens on admission, before the send: a message that then fails still counts, which errs on
 * the slow side.
 */
export function decidePrivateMessage(
  previous: PrivateMessageSafetyState,
  input: {
    chatId: string; isContact: boolean; now: number; jitterMs: number; policy: PrivateMessageSafetyPolicy;
    /** Who is waiting (pace.ts tiers). Critical work (login codes, plugins an operator granted queue priority) skips the
     * account-wide spacing and pace, the new-person pace and "one message until they reply", and still counts; a throttle
     * pause still holds it. Background work leaves the reserve; a reply to a requester counts as interactive. */
    tier?: PaceTier | undefined;
    /** Unanswered messages from other bots of the crew (see reservePrivateSend). */
    unansweredElsewhere?: number | undefined;
    /** The person's other saved addresses (phone number or @lid): their unanswered messages and marks count too. */
    aliases?: readonly string[] | undefined;
  }
): { state: PrivateMessageSafetyState; outcome: PrivateMessageSafetyOutcome } {
  const { chatId, now, policy } = input;
  const state = pruned(previous, now, policy);
  const keys = personKeys(chatId, input.aliases);
  const audience: PrivateMessageAudience = input.isContact ? 'contact'
    : latestOf(state.requesters, keys) > now ? 'requester'
      : latestOf(state.newcomers, keys) > now ? 'newcomer' : 'first-contact';
  const hold = (untilMs: number, reason: PrivateMessageHoldReason) => ({ state, outcome: { kind: 'hold' as const, untilMs, reason, audience } });
  const wait = (untilMs: number, reason: PrivateMessageHoldReason) => ({ state, outcome: { kind: 'wait' as const, untilMs, reason, audience } });
  const critical = input.tier === 'critical';
  // Someone who just used a command or the assistant is waiting for this reply.
  const tier: PaceTier = critical ? 'critical' : audience === 'requester' ? 'interactive' : input.tier ?? 'background';
  const neverWrote = audience !== 'contact';

  const unanswered = neverWrote
    ? keys.reduce((sum, key) => sum + (state.unanswered?.[key]?.n ?? 0), 0) + Math.max(0, input.unansweredElsewhere ?? 0) : 0;
  const newPerson = neverWrote && unanswered === 0;
  const newPersonPolicy = bucketOf(policy.newPersonIntervalMs, policy.newPersonBurst);
  // After WhatsApp throttled a private send, nobody who never wrote gets one (login codes included) until the pause ends.
  if (neverWrote && state.pauseUntil !== undefined) return hold(state.pauseUntil, 'throttle-pause');
  if (neverWrote && !critical) {
    if (unanswered >= policy.messagesUntilReply) return hold(Number.POSITIVE_INFINITY, 'awaiting-reply');
    if (newPerson) {
      if (policy.newPersonBurst <= 0) return hold(now + DAY, 'new-people-stopped');
      const spacedAt = state.lastNewPersonAt !== undefined ? state.lastNewPersonAt + policy.newPersonSpacingMs : now;
      const readyAt = Math.max(spacedAt, bucketReadyAt(state.newPersonBucket, now, newPersonPolicy, paceReserve(tier, policy.newPersonBurst)));
      if (readyAt > now) return wait(readyAt, 'new-person-pace');
    }
  }
  const personPolicy = bucketOf(policy.personIntervalMs, policy.personBurst);
  const personBucket = state.personBuckets?.[chatId];
  const personReadyAt = bucketReadyAt(personBucket, now, personPolicy, paceReserve(tier, policy.personBurst));
  if (personReadyAt > now) return wait(personReadyAt, 'person-pace');
  const privatePolicy = bucketOf(policy.privateIntervalMs, policy.privateBurst);
  if (!critical) {
    const privateReadyAt = bucketReadyAt(state.privateBucket, now, privatePolicy, paceReserve(tier, policy.privateBurst));
    if (privateReadyAt > now) return wait(privateReadyAt, 'private-pace');
    if (state.lastSendAt !== undefined) {
      const allowedAt = state.lastSendAt + policy.privateSpacingMs + Math.max(0, Math.floor(input.jitterMs));
      if (allowedAt > now) return wait(allowedAt, 'spacing');
    }
  }
  const next: PrivateMessageSafetyState = {
    ...state,
    lastSendAt: now,
    privateBucket: bucketTake(state.privateBucket, now, privatePolicy),
    personBuckets: { ...state.personBuckets, [chatId]: bucketTake(personBucket, now, personPolicy) }
  };
  if (neverWrote) {
    next.unanswered = { ...state.unanswered, [chatId]: { n: (state.unanswered?.[chatId]?.n ?? 0) + 1, at: now } };
    if (newPerson) {
      // A critical message's new person still uses the pace (the bucket may go below zero), so other new people slow down.
      next.newPersonBucket = { tokens: bucketLevel(state.newPersonBucket, now, bucketOf(policy.newPersonIntervalMs, Math.max(1, policy.newPersonBurst))) - 1, at: now };
      next.lastNewPersonAt = now;
    }
  }
  return { state: next, outcome: { kind: 'send', audience } };
}

export type GroupMessagePaceOutcome =
  | { kind: 'send' }
  | { kind: 'wait'; untilMs: number; reason: Extract<PrivateMessageHoldReason, 'group-pace' | 'group-chat-pace' | 'spacing'> };

/**
 * The pace of group messages and message operations (edits, deletes, pins, poll votes, in any chat): spacing, the
 * account's bucket and the chat's bucket. Records the send when it may go now.
 */
export function decideGroupMessage(
  previous: PrivateMessageSafetyState,
  input: { now: number; jitterMs: number; policy: PrivateMessageSafetyPolicy; chatId?: string | undefined; tier?: PaceTier | undefined }
): { state: PrivateMessageSafetyState; outcome: GroupMessagePaceOutcome } {
  const { now, policy, chatId } = input;
  const tier = input.tier ?? 'background';
  const state = pruned(previous, now, policy);
  const groupPolicy = bucketOf(policy.groupMessageIntervalMs, policy.groupMessageBurst);
  const chatPolicy = bucketOf(policy.groupChatIntervalMs, policy.groupChatBurst);
  const chatBucket = chatId ? state.groupChatBuckets?.[chatId] : undefined;
  // Critical work (pace.ts tiers) doesn't wait; it still counts, so the buckets may go below zero.
  if (tier !== 'critical') {
    const groupReadyAt = bucketReadyAt(state.groupBucket, now, groupPolicy, paceReserve(tier, policy.groupMessageBurst));
    if (groupReadyAt > now) return { state, outcome: { kind: 'wait', untilMs: groupReadyAt, reason: 'group-pace' } };
    if (chatId) {
      const chatReadyAt = bucketReadyAt(chatBucket, now, chatPolicy, paceReserve(tier, policy.groupChatBurst));
      if (chatReadyAt > now) return { state, outcome: { kind: 'wait', untilMs: chatReadyAt, reason: 'group-chat-pace' } };
    }
  }
  if (tier !== 'critical' && state.lastGroupSendAt !== undefined) {
    const allowedAt = state.lastGroupSendAt + policy.groupMessageSpacingMs + Math.max(0, Math.floor(input.jitterMs));
    if (allowedAt > now) return { state, outcome: { kind: 'wait', untilMs: allowedAt, reason: 'spacing' } };
  }
  return {
    state: {
      ...state,
      groupBucket: bucketTake(state.groupBucket, now, groupPolicy),
      ...(chatId ? { groupChatBuckets: { ...state.groupChatBuckets, [chatId]: bucketTake(chatBucket, now, chatPolicy) } } : {}),
      lastGroupSendAt: now
    },
    outcome: { kind: 'send' }
  };
}

/** A private send was throttled: pause people who never wrote, doubling on a streak. */
export function notePrivateThrottle(previous: PrivateMessageSafetyState, now: number, policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyState {
  const state = pruned(previous, now, policy);
  const count = (state.strikes?.count ?? 0) + 1;
  const pauseMs = Math.min(policy.throttlePauseMs * 2 ** (count - 1), policy.maxThrottlePauseMs);
  return { ...state, strikes: { count, lastAt: now }, pauseUntil: Math.max(state.pauseUntil ?? 0, now + pauseMs) };
}

/** Someone joined (or was approved into, or added to) a managed group: for a while they count as a newcomer. */
export function markPrivateNewcomer(previous: PrivateMessageSafetyState, chatId: string, now: number, policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyState {
  const state = pruned(previous, now, policy);
  return { ...state, newcomers: { ...state.newcomers, [chatId]: Math.max(state.newcomers?.[chatId] ?? 0, now + policy.newcomerWindowMs) } };
}

export function markPrivateRequester(previous: PrivateMessageSafetyState, chatId: string, now: number, policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyState {
  const state = pruned(previous, now, policy);
  return { ...state, requesters: { ...state.requesters, [chatId]: Math.max(state.requesters[chatId] ?? 0, now + policy.requesterWindowMs) } };
}

/** Serialized read-modify-write of one account's state, shared by every process of that account. */
export interface PrivateMessageSafetyStore {
  update<T>(accountId: string, change: (state: PrivateMessageSafetyState) => { state: PrivateMessageSafetyState; result: T }): Promise<T>;
  /** The account's state as last written, without the lock (forecasts and crew routing, paceOutlook.ts). */
  peek?(accountId: string): Promise<PrivateMessageSafetyState>;
  close(): Promise<void>;
}

export class MemoryPrivateMessageSafetyStore implements PrivateMessageSafetyStore {
  private readonly states = new Map<string, PrivateMessageSafetyState>();
  private queue: Promise<unknown> = Promise.resolve();

  async update<T>(accountId: string, change: (state: PrivateMessageSafetyState) => { state: PrivateMessageSafetyState; result: T }): Promise<T> {
    const run = this.queue.catch(() => undefined).then(() => {
      const { state, result } = change(structuredClone(this.states.get(accountId) ?? emptyPrivateMessageSafetyState()));
      this.states.set(accountId, state);
      return result;
    });
    this.queue = run;
    return run;
  }

  snapshot(accountId: string): PrivateMessageSafetyState | undefined {
    return structuredClone(this.states.get(accountId));
  }

  async peek(accountId: string): Promise<PrivateMessageSafetyState> {
    return structuredClone(this.states.get(accountId) ?? emptyPrivateMessageSafetyState());
  }

  async close(): Promise<void> {}
}

const REDIS_OPERATION_TIMEOUT_MS = 2_000;
const LOCK_TTL_MS = 3_000;
const LOCK_WAIT_MS = 2_500;
const STATE_TTL_MS = 2 * DAY;
const RELEASE_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

type RedisSafetyClient = Pick<Redis, 'get' | 'set' | 'eval'>;

/** Redis persistence: one JSON state per account, changed under a short per-account lock. */
export class RedisPrivateMessageSafetyStore implements PrivateMessageSafetyStore {
  constructor(private readonly redis: RedisSafetyClient, private readonly sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) {}

  async update<T>(accountId: string, change: (state: PrivateMessageSafetyState) => { state: PrivateMessageSafetyState; result: T }): Promise<T> {
    const key = `wabp:private-message-safety:v1:${accountId}`;
    const lock = `${key}:lock`;
    const token = randomBytes(12).toString('hex');
    const deadline = Date.now() + LOCK_WAIT_MS;
    while ((await this.redis.set(lock, token, 'PX', LOCK_TTL_MS, 'NX')) !== 'OK') {
      if (Date.now() > deadline) throw new Error('Private message safety state is busy.');
      await this.sleep(25);
    }
    try {
      const { state, result } = change(await this.peek(accountId));
      await this.redis.set(key, JSON.stringify(state), 'PX', STATE_TTL_MS);
      return result;
    } finally {
      await this.redis.eval(RELEASE_SCRIPT, 1, lock, token).catch(() => undefined);
    }
  }

  async peek(accountId: string): Promise<PrivateMessageSafetyState> {
    const raw = await this.redis.get(`wabp:private-message-safety:v1:${accountId}`);
    const parsed = raw ? JSON.parse(raw) as PrivateMessageSafetyState : emptyPrivateMessageSafetyState();
    return parsed?.v === 1 ? parsed : emptyPrivateMessageSafetyState();
  }

  async close(): Promise<void> {}
}

export function createRedisPrivateMessageSafetyStore(redisUrl: string): PrivateMessageSafetyStore {
  const redis = new Redis(redisUrl, {
    autoResendUnfulfilledCommands: false,
    commandTimeout: REDIS_OPERATION_TIMEOUT_MS,
    connectTimeout: REDIS_OPERATION_TIMEOUT_MS,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    socketTimeout: REDIS_OPERATION_TIMEOUT_MS
  });
  redis.on('error', () => undefined);
  const store = new RedisPrivateMessageSafetyStore(redis);
  return {
    update: (accountId, change) => store.update(accountId, change),
    peek: (accountId) => store.peek(accountId),
    close: async () => {
      if (redis.status === 'end') return;
      if (redis.status === 'wait') { redis.disconnect(); return; }
      try { await redis.quit(); } catch { redis.disconnect(); }
    }
  };
}

export interface PrivateMessageSafetyOptions {
  accountId: string;
  store: PrivateMessageSafetyStore;
  policy: () => PrivateMessageSafetyPolicy | Promise<PrivateMessageSafetyPolicy>;
  /** Whether the person has ever written to this account privately (on any of their addresses). */
  isKnownContact: (chatId: string) => Promise<boolean>;
  /** The person's saved addresses (persistedPrivateChatAliases); without it, each address counts on its own. */
  chatAliases?: ((chatId: string) => Promise<readonly string[]>) | undefined;
  logger?: { info(object: unknown, message: string): void; warn(object: unknown, message: string): void } | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

const KNOWN_CONTACT_CACHE_LIMIT = 10_000;
const SAFETY_UNAVAILABLE_RETRY_MS = 5 * MINUTE;
/** A message held until the person replies is tried again this often (its deadline, if any, ends it sooner). */
export const AWAITING_REPLY_RECHECK_MS = 6 * HOUR;

export class PrivateMessageSafety {
  private readonly knownContacts = new Set<string>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly options: PrivateMessageSafetyOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
  }

  /**
   * Waits out a short wait; throws PrivateMessageHeldError when the message must not go now. Critical work (a login code
   * and its explanation, with their own recipient and account limits in the MFA service) skips the account-wide waits and
   * the new-person rules (see decidePrivateMessage), and still counts as a send.
   */
  async admit(chatId: string, options: { tier?: PaceTier | undefined } = {}): Promise<PrivateMessageAudience> {
    const tier = options.tier;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    const isContact = await this.isKnownContact(chatId);
    const aliases = isContact ? [] : await (this.options.chatAliases?.(chatId) ?? Promise.resolve([])).catch(() => []);
    const jitterMs = Math.floor(this.random() * (policy.spacingJitterMs + 1));
    const deadline = this.now() + policy.maxInlineWaitMs;
    for (;;) {
      let outcome: PrivateMessageSafetyOutcome;
      try {
        outcome = await this.options.store.update(this.options.accountId, (state) => {
          const decided = decidePrivateMessage(state, { chatId, isContact, now: this.now(), jitterMs, policy, tier, aliases });
          return { state: decided.state, result: decided.outcome };
        });
      } catch (error) {
        // Without the shared state, replies to known contacts still go; everyone else waits.
        if (isContact) return 'contact';
        this.options.logger?.warn({ error }, 'Private message safety state unavailable; holding a message to someone who never wrote');
        throw new PrivateMessageHeldError({ retryAt: new Date(this.now() + SAFETY_UNAVAILABLE_RETRY_MS), reason: 'safety-unavailable', audience: 'first-contact' });
      }
      if (outcome.kind === 'send') return outcome.audience;
      if (outcome.kind === 'wait' && outcome.untilMs <= deadline) {
        await this.sleep(Math.max(0, outcome.untilMs - this.now()));
        continue;
      }
      const retryAt = new Date(Number.isFinite(outcome.untilMs) ? outcome.untilMs : this.now() + AWAITING_REPLY_RECHECK_MS);
      this.options.logger?.info({ reason: outcome.reason, audience: outcome.audience, retryAt: retryAt.toISOString() },
        'Private message held by private message safety');
      throw new PrivateMessageHeldError({ retryAt, reason: outcome.reason, audience: outcome.audience });
    }
  }

  /**
   * A group message or message operation (edit, delete, pin, poll vote): waits out short spacing; throws
   * PrivateMessageHeldError (audience 'group') when the account's group pace says it must not go now.
   */
  async admitGroupMessage(chatId?: string | undefined, options: { tier?: PaceTier | undefined } = {}): Promise<void> {
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    const jitterMs = Math.floor(this.random() * (policy.spacingJitterMs + 1));
    const deadline = this.now() + policy.maxInlineWaitMs;
    for (;;) {
      let outcome: GroupMessagePaceOutcome;
      try {
        outcome = await this.options.store.update(this.options.accountId, (state) => {
          const decided = decideGroupMessage(state, { now: this.now(), jitterMs, policy, chatId, tier: options.tier });
          return { state: decided.state, result: decided.outcome };
        });
      } catch (error) {
        this.options.logger?.warn({ error }, 'Message pace state unavailable; holding a group message');
        throw new PrivateMessageHeldError({ retryAt: new Date(this.now() + SAFETY_UNAVAILABLE_RETRY_MS), reason: 'safety-unavailable', audience: 'group' });
      }
      if (outcome.kind === 'send') return;
      if (outcome.kind === 'wait' && outcome.untilMs <= deadline) {
        await this.sleep(Math.max(0, outcome.untilMs - this.now()));
        continue;
      }
      this.options.logger?.info({ reason: outcome.reason, retryAt: new Date(outcome.untilMs).toISOString() }, 'Group message held by the message pace');
      throw new PrivateMessageHeldError({ retryAt: new Date(outcome.untilMs), reason: outcome.reason, audience: 'group' });
    }
  }

  /** Call when a private send failed; a WhatsApp throttle pauses people who never wrote. */
  async noteSendFailure(error: unknown): Promise<void> {
    if (!findTransportRateLimitError(error)) return;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    await this.options.store.update(this.options.accountId, (state) => ({ state: notePrivateThrottle(state, this.now(), policy), result: undefined }))
      .then(() => this.options.logger?.warn({}, 'WhatsApp throttled a private message; people who never wrote are paused'))
      .catch((failure: unknown) => this.options.logger?.warn({ error: failure }, 'Could not record a private message throttle'));
  }

  /**
   * WhatsApp time-locked the account for messaging people who never wrote (a 463 on a send, or its notice): people
   * who never wrote wait until the lock ends. Without a known end it counts as a throttle (6 hours, doubling). A
   * notice that the lock is over changes nothing: the pause runs out on its own.
   */
  async noteReachoutTimelock(lock: ReachoutTimelock): Promise<void> {
    if (!lock.active) return;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    const now = this.now();
    await this.options.store.update(this.options.accountId, (state) => ({
      state: lock.endsAt !== undefined && lock.endsAt > now
        ? { ...state, pauseUntil: Math.max(state.pauseUntil ?? 0, lock.endsAt) }
        : notePrivateThrottle(state, now, policy),
      result: undefined
    }))
      .then(() => this.options.logger?.warn({ endsAt: lock.endsAt }, 'WhatsApp time-locked messages to new people; people who never wrote are paused'))
      .catch((failure: unknown) => this.options.logger?.warn({ error: failure }, 'Could not record a WhatsApp time-lock'));
  }

  /** The person invoked a command or the assistant: the bot may answer them privately for a while. */
  async markRequester(chatId: string | undefined): Promise<void> {
    if (!chatId || !privateSendTargetChatId('sendText', [chatId])) return;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    await this.options.store.update(this.options.accountId, (state) => ({ state: markPrivateRequester(state, chatId, this.now(), policy), result: undefined }))
      .catch((error: unknown) => this.options.logger?.warn({ error }, 'Could not record a private message requester'));
  }

  /** The person just joined a managed group: a welcome to them uses the newcomer budget, not the first-contact cap. */
  async markNewcomer(chatId: string | undefined): Promise<void> {
    if (!chatId || !privateSendTargetChatId('sendText', [chatId])) return;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    await this.options.store.update(this.options.accountId, (state) => ({ state: markPrivateNewcomer(state, chatId, this.now(), policy), result: undefined }))
      .catch((error: unknown) => this.options.logger?.warn({ error }, 'Could not record a private message newcomer'));
  }

  async close(): Promise<void> {
    await this.options.store.close();
  }

  private async isKnownContact(chatId: string): Promise<boolean> {
    if (this.knownContacts.has(chatId)) return true;
    const known = await this.options.isKnownContact(chatId).catch(() => false);
    if (known) {
      if (this.knownContacts.size >= KNOWN_CONTACT_CACHE_LIMIT) this.knownContacts.clear();
      this.knownContacts.add(chatId);
    }
    return known;
  }
}

/** WhatsApp's time-lock on messaging people who never wrote (error 463, or its notice). `endsAt` in ms, when known. */
export interface ReachoutTimelock {
  active: boolean;
  endsAt?: number | undefined;
}

/** A send WhatsApp refused with 463: the account is time-locked for messaging people who never wrote. */
export function isReachoutTimelockError(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown };
    if (record.code === 'reachout_timelock') return true;
    current = record.cause;
  }
  return false;
}

let activePrivateMessageSafety: PrivateMessageSafety | undefined;

/** The account runtime's guard, for host code that marks requesters (commands, the assistant). */
export function setActivePrivateMessageSafety(safety: PrivateMessageSafety | undefined): void {
  activePrivateMessageSafety = safety;
}

export function markPrivateMessageRequester(chatId: string | undefined): Promise<void> {
  return activePrivateMessageSafety?.markRequester(chatId) ?? Promise.resolve();
}

export function markPrivateMessageNewcomer(chatId: string | undefined): Promise<void> {
  return activePrivateMessageSafety?.markNewcomer(chatId) ?? Promise.resolve();
}

/**
 * Known contacts from the archive: someone who sent this binding a private message at least once. With `aliasesOf`, on
 * any of the person's addresses: a reply often arrives on their @lid while the bot writes to their phone number.
 */
export function archivedPrivateContactLookup(
  db: { waMessage: { findFirst(args: { where: { runtimeBindingId: string; chatId: string | { in: string[] }; fromMe: boolean }; select: { id: true } }): Promise<{ id: string } | null> } },
  runtimeBindingId: string,
  aliasesOf?: ((chatId: string) => Promise<readonly string[]>) | undefined
): (chatId: string) => Promise<boolean> {
  return async (chatId) => {
    const aliases = aliasesOf ? await aliasesOf(chatId) : [];
    const chatIds = [...new Set([chatId, ...aliases])];
    return Boolean(await db.waMessage.findFirst({
      where: { runtimeBindingId, chatId: chatIds.length > 1 ? { in: chatIds } : chatId, fromMe: false },
      select: { id: true }
    }));
  };
}

const CHAT_ALIAS_CACHE_MS = 10 * MINUTE;
const CHAT_ALIAS_CACHE_LIMIT = 5_000;

/**
 * Every private address WABP has saved for the person behind `chatId` (their phone number and @lid jids), `chatId`
 * first, from the identity service (IdentityAddressService.savedPrivateAddresses). Reads saved identities only, never
 * asks WhatsApp; an unknown or unreadable one is just `[chatId]`. Cached for 10 minutes.
 */
export function persistedPrivateChatAliases(
  identities: { savedPrivateAddresses(wid: string): Promise<string[] | undefined> },
  now: () => number = Date.now
): (chatId: string) => Promise<string[]> {
  const cache = new Map<string, { aliases: string[]; until: number }>();
  return async (chatId) => {
    const id = chatId.trim();
    if (!privateSendTargetChatId('sendText', [id])) return [id];
    const cached = cache.get(id);
    if (cached && cached.until > now()) return cached.aliases;
    let saved: string[] | undefined;
    let readable = true;
    try {
      saved = await identities.savedPrivateAddresses(id);
    } catch {
      readable = false;
    }
    const aliases = [...new Set([id, ...(saved ?? []).map((wid) => wid.trim())
      .filter((wid) => privateSendTargetChatId('sendText', [wid]) !== undefined)])];
    if (readable) {
      if (cache.size >= CHAT_ALIAS_CACHE_LIMIT) cache.clear();
      cache.set(id, { aliases, until: now() + CHAT_ALIAS_CACHE_MS });
    }
    return aliases;
  };
}
