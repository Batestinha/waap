import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';
import { findTransportRateLimitError } from './transportErrors';
import { structuralTrafficBounds, type TrafficLimitBounds } from './trafficLimitBounds';

/**
 * Account-wide limits on private messages, enforced for every sender at the transport router.
 *
 * WhatsApp restricts accounts whose private messages look like bulk or automated messaging: many
 * people messaged first, identical texts, bursts. A bot is far better off slow than restricted, so the
 * defaults are very conservative and every sender (plugins, flows, the assistant, operator sends and
 * scripts) is held to them. Three audiences:
 * - contact: the person has written to the bot privately before. Only the spacing applies.
 * - requester: the person invoked a command or the assistant recently but never wrote privately.
 *   Spacing and the hourly limit apply.
 * - first contact: neither. Every limit applies, and first contacts pause after WhatsApp throttles.
 *
 * Human pace (Core API 0.3.61, user 12-03: "wabp should never ever permit calling native whatsapp apis at
 * super human speeds … for strangers, even more so"): everyone, contacts included, also counts against
 * hourly budgets of private messages and of different people messaged (and a daily one of people). The
 * stricter limits above stay on top for people who never wrote to the bot. Group messages and message
 * operations (edits, deletes, pins, poll votes) have their own spacing and hourly and daily budgets.
 */
export interface PrivateMessageSafetyPolicy {
  /** Distinct people messaged first in any rolling 24 hours. 0 stops first contacts entirely. */
  firstContactsPerDay: number;
  /** Minimum time between two new first contacts. */
  firstContactSpacingMs: number;
  /** Messages one first contact may receive in any rolling 24 hours. */
  messagesPerFirstContactPerDay: number;
  /** Messages per rolling hour to everyone who never wrote privately (requesters and first contacts). */
  newChatMessagesPerHour: number;
  /** Minimum time between any two private messages of the account. */
  privateSpacingMs: number;
  /** Random extra time added to the private spacing. */
  spacingJitterMs: number;
  /** First contacts stop for this long after WhatsApp throttles a private send; repeats double it. */
  throttlePauseMs: number;
  maxThrottlePauseMs: number;
  /** A throttle streak resets after this long without throttling. */
  strikeResetAfterMs: number;
  /** How long a command or assistant invocation lets the bot answer the requester privately. */
  requesterWindowMs: number;
  /**
   * People who just joined a managed group chose to be there but never wrote to the bot. Their
   * messages (a welcome) don't use the first-contact cap; they have this daily budget of their own,
   * still inside the hourly new-chat budget and the per-person daily limit.
   */
  newcomersPerDay: number;
  /** How long after joining someone counts as a newcomer. */
  newcomerWindowMs: number;
  /** Spacing shorter than this is waited out inline; anything longer holds the message. */
  maxInlineWaitMs: number;
  /** Private messages to anyone, contacts included, in any rolling hour. */
  privateMessagesPerHour: number;
  /** Different people messaged privately (anyone) in any rolling hour. */
  peopleMessagedPerHour: number;
  /** Different people messaged privately (anyone) in any rolling 24 hours. */
  peopleMessagedPerDay: number;
  /** Minimum time between two group messages or message operations (edits, deletes, pins, poll votes). */
  groupMessageSpacingMs: number;
  /** Group messages and message operations in any rolling hour. */
  groupMessagesPerHour: number;
  /** Group messages and message operations in any rolling 24 hours. */
  groupMessagesPerDay: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY: PrivateMessageSafetyPolicy = Object.freeze({
  firstContactsPerDay: 3,
  firstContactSpacingMs: 20 * MINUTE,
  messagesPerFirstContactPerDay: 3,
  newChatMessagesPerHour: 20,
  privateSpacingMs: 2_000,
  spacingJitterMs: 2_000,
  throttlePauseMs: 6 * HOUR,
  maxThrottlePauseMs: DAY,
  strikeResetAfterMs: DAY,
  requesterWindowMs: 6 * HOUR,
  maxInlineWaitMs: 15_000,
  newcomersPerDay: 15,
  newcomerWindowMs: DAY,
  privateMessagesPerHour: 60,
  peopleMessagedPerHour: 20,
  peopleMessagedPerDay: 100,
  groupMessageSpacingMs: 1_500,
  groupMessagesPerHour: 60,
  groupMessagesPerDay: 400
});

/** Preset values; Standard is the default. Slower presets halve and quarter the budgets. */
export const PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES: Record<'standard' | 'cautious' | 'extra-cautious', PrivateMessageSafetyPolicy> = {
  standard: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  cautious: {
    ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
    firstContactsPerDay: 2,
    firstContactSpacingMs: 45 * MINUTE,
    newChatMessagesPerHour: 10,
    privateSpacingMs: 4_000,
    spacingJitterMs: 4_000,
    throttlePauseMs: 12 * HOUR,
    newcomersPerDay: 8,
    privateMessagesPerHour: 40,
    peopleMessagedPerHour: 12,
    peopleMessagedPerDay: 60,
    groupMessageSpacingMs: 3_000,
    groupMessagesPerHour: 40,
    groupMessagesPerDay: 250
  },
  'extra-cautious': {
    ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
    firstContactsPerDay: 1,
    firstContactSpacingMs: 2 * HOUR,
    messagesPerFirstContactPerDay: 2,
    newChatMessagesPerHour: 5,
    privateSpacingMs: 8_000,
    spacingJitterMs: 8_000,
    throttlePauseMs: DAY,
    newcomersPerDay: 4,
    privateMessagesPerHour: 20,
    peopleMessagedPerHour: 6,
    peopleMessagedPerDay: 30,
    groupMessageSpacingMs: 6_000,
    groupMessagesPerHour: 20,
    groupMessagesPerDay: 120
  }
};

/**
 * The human-pace budgets (Core API 0.3.61) of the preset an older saved policy was made from: a policy saved
 * before they existed keeps its preset's pace for them instead of falling back to Standard. The preset is told
 * by the first-contact limit, which differs between all three.
 */
export const HUMAN_PACE_PRIVATE_KEYS = [
  'privateMessagesPerHour', 'peopleMessagedPerHour', 'peopleMessagedPerDay', 'groupMessageSpacingMs', 'groupMessagesPerHour', 'groupMessagesPerDay'
] as const satisfies ReadonlyArray<keyof PrivateMessageSafetyPolicy>;

export function presetForPrivatePolicy(policy: Pick<PrivateMessageSafetyPolicy, 'firstContactsPerDay'>): 'standard' | 'cautious' | 'extra-cautious' {
  if (policy.firstContactsPerDay <= PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES['extra-cautious'].firstContactsPerDay) return 'extra-cautious';
  if (policy.firstContactsPerDay <= PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious.firstContactsPerDay) return 'cautious';
  return 'standard';
}

/** Hard bounds for operator-edited values: no setting can make the account fast. */
/**
 * The default traffic limits of private and group message safety: how low or high each value may be set for an account
 * until its traffic limits (`transport.trafficLimits`) say otherwise.
 */
export const PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS: Record<keyof PrivateMessageSafetyPolicy, TrafficLimitBounds> = {
  firstContactsPerDay: { min: 0, max: 20 },
  firstContactSpacingMs: { min: 5 * MINUTE, max: DAY },
  messagesPerFirstContactPerDay: { min: 1, max: 5 },
  newChatMessagesPerHour: { min: 1, max: 60 },
  privateSpacingMs: { min: 500, max: MINUTE },
  spacingJitterMs: { min: 0, max: MINUTE },
  throttlePauseMs: { min: 30 * MINUTE, max: DAY },
  maxThrottlePauseMs: { min: 30 * MINUTE, max: 3 * DAY },
  strikeResetAfterMs: { min: HOUR, max: 3 * DAY },
  requesterWindowMs: { min: 10 * MINUTE, max: DAY },
  maxInlineWaitMs: { min: 0, max: MINUTE },
  newcomersPerDay: { min: 0, max: 40 },
  newcomerWindowMs: { min: HOUR, max: 3 * DAY },
  privateMessagesPerHour: { min: 1, max: 120 },
  peopleMessagedPerHour: { min: 1, max: 40 },
  peopleMessagedPerDay: { min: 1, max: 200 },
  groupMessageSpacingMs: { min: 1_000, max: MINUTE },
  groupMessagesPerHour: { min: 1, max: 120 },
  groupMessagesPerDay: { min: 1, max: 800 }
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
  | 'hourly-limit'
  | 'private-hourly-limit'
  | 'people-hourly-limit'
  | 'people-daily-limit'
  | 'group-hourly-limit'
  | 'group-daily-limit'
  | 'first-contact-daily-limit'
  | 'newcomer-daily-limit'
  | 'first-contact-spacing'
  | 'per-contact-daily-limit'
  | 'spacing'
  | 'safety-unavailable';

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
 * Message operations that count against the group-message budget wherever they happen: they are messages to
 * WhatsApp (an edit, a deletion, a pin, a vote), not new private conversations.
 */
const MESSAGE_OPERATION_METHODS = new Set(['editMessage', 'deleteMessage', 'pinMessage', 'unpinMessage', 'voteInPoll', 'sendGroupHistoryBundle']);

/** Whether a transport invocation is a group message or a message operation (human pace, Core API 0.3.61). */
export function isGroupMessageOperation(methodName: string, args: readonly unknown[]): boolean {
  if (MESSAGE_OPERATION_METHODS.has(methodName)) return true;
  return PRIVATE_SEND_METHODS.has(methodName) && typeof args[0] === 'string' && privateSendTargetChatId(methodName, args) === undefined;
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

/** Durable per-account state, pruned to the last 24 hours on every decision. */
export interface PrivateMessageSafetyState {
  v: 1;
  lastSendAt?: number | undefined;
  /** Times of messages to people who never wrote privately, last hour. */
  newChatSends: number[];
  /** First contacts of the last 24 hours: [chat, first message time]. */
  firstContacts: Array<[string, number]>;
  /** Message times per first contact, last 24 hours. */
  recipientSends: Record<string, number[]>;
  pauseUntil?: number | undefined;
  strikes?: { count: number; lastAt: number } | undefined;
  /** Requesters allowed until the given time. */
  requesters: Record<string, number>;
  /** Newcomers (joined a managed group) until the given time. */
  newcomers?: Record<string, number> | undefined;
  /** Newcomer messages of the last 24 hours: [chat, time]. */
  newcomerSends?: Array<[string, number]> | undefined;
  /** Human pace: every private message's time, last hour. */
  privateSends?: number[] | undefined;
  /** Human pace: the last private message to each person, last 24 hours. */
  people?: Record<string, number> | undefined;
  /** Human pace: group messages and message operations, last 24 hours. */
  groupSends?: number[] | undefined;
  lastGroupSendAt?: number | undefined;
}

export function emptyPrivateMessageSafetyState(): PrivateMessageSafetyState {
  return { v: 1, newChatSends: [], firstContacts: [], recipientSends: {}, requesters: {}, newcomers: {}, newcomerSends: [],
    privateSends: [], people: {}, groupSends: [] };
}

export type PrivateMessageSafetyOutcome =
  | { kind: 'send'; audience: PrivateMessageAudience }
  | { kind: 'wait'; untilMs: number; audience: PrivateMessageAudience }
  | { kind: 'hold'; untilMs: number; reason: PrivateMessageHoldReason; audience: PrivateMessageAudience };

function pruned(state: PrivateMessageSafetyState, now: number, policy: PrivateMessageSafetyPolicy): PrivateMessageSafetyState {
  const recipientSends: Record<string, number[]> = {};
  for (const [chatId, times] of Object.entries(state.recipientSends ?? {})) {
    const kept = times.filter((time) => time > now - DAY);
    if (kept.length) recipientSends[chatId] = kept;
  }
  const requesters: Record<string, number> = {};
  for (const [chatId, until] of Object.entries(state.requesters ?? {})) {
    if (until > now) requesters[chatId] = until;
  }
  const newcomers: Record<string, number> = {};
  for (const [chatId, until] of Object.entries(state.newcomers ?? {})) {
    if (until > now) newcomers[chatId] = until;
  }
  const people: Record<string, number> = {};
  for (const [chatId, at] of Object.entries(state.people ?? {})) {
    if (at > now - DAY) people[chatId] = at;
  }
  return {
    v: 1,
    ...(state.lastSendAt !== undefined ? { lastSendAt: state.lastSendAt } : {}),
    newChatSends: (state.newChatSends ?? []).filter((time) => time > now - HOUR),
    firstContacts: (state.firstContacts ?? []).filter(([, time]) => time > now - DAY),
    recipientSends,
    ...(state.pauseUntil !== undefined && state.pauseUntil > now ? { pauseUntil: state.pauseUntil } : {}),
    ...(state.strikes && now - state.strikes.lastAt < policy.strikeResetAfterMs ? { strikes: state.strikes } : {}),
    requesters,
    newcomers,
    newcomerSends: (state.newcomerSends ?? []).filter(([, time]) => time > now - DAY),
    privateSends: (state.privateSends ?? []).filter((time) => time > now - HOUR),
    people,
    groupSends: (state.groupSends ?? []).filter((time) => time > now - DAY),
    ...(state.lastGroupSendAt !== undefined ? { lastGroupSendAt: state.lastGroupSendAt } : {})
  };
}

/**
 * Decides one private message and, when it may be sent, records it. Holds come before spacing so a
 * long hold never waits inline first. Recording happens on admission, before the send: a message that
 * then fails still counts, which errs on the slow side.
 */
/**
 * Host-only marker for the MFA service's login-code sends (the code and its explanation). It is a
 * Symbol on purpose: plugin send options cross a JSON bridge and can't carry one, so no plugin can
 * claim the exemption. `sensitiveContent` keeps only its archive/origin meaning.
 */
export const HOST_AUTHENTICATION_CODE_SEND: unique symbol = Symbol('wabp.host-authentication-code-send');

/** Spread into the send options of a host login-code send. */
export function hostAuthenticationCodeSend(): { [HOST_AUTHENTICATION_CODE_SEND]: true } {
  return { [HOST_AUTHENTICATION_CODE_SEND]: true };
}

/**
 * A private send whose budget was already reserved on this account's state (by its crew employer choosing it
 * as the sender, see reservePrivateSend). The router skips admission for it; nothing else may set it.
 */
export const CREW_RESERVED_PRIVATE_SEND: unique symbol = Symbol('wabp.crew-reserved-private-send');

export function crewReservedPrivateSend(): { [CREW_RESERVED_PRIVATE_SEND]: true } {
  return { [CREW_RESERVED_PRIVATE_SEND]: true };
}

/** Who the person is to this account right now (contact, requester, newcomer or first contact), without changing anything. */
export async function peekPrivateAudience(input: {
  store: PrivateMessageSafetyStore; accountId: string; chatId: string; isContact: boolean; now: number;
}): Promise<PrivateMessageAudience> {
  if (input.isContact) return 'contact';
  return input.store.update(input.accountId, (state) => ({
    state,
    result: (state.requesters[input.chatId] ?? 0) > input.now ? 'requester'
      : (state.newcomers?.[input.chatId] ?? 0) > input.now ? 'newcomer' : 'first-contact'
  }));
}

/**
 * Counts one private send against an account's budget if its limits allow it right now (spacing included),
 * and reports the audience; otherwise changes nothing and returns undefined. `newcomer` first records the
 * person as a newcomer on that account (they joined a group the crew manages).
 */
export async function reservePrivateSend(input: {
  store: PrivateMessageSafetyStore; accountId: string; chatId: string; isContact: boolean; now: number;
  policy: PrivateMessageSafetyPolicy; newcomer?: boolean | undefined;
}): Promise<PrivateMessageAudience | undefined> {
  const policy = validatePrivateMessageSafetyPolicy({ ...input.policy });
  return input.store.update(input.accountId, (state) => {
    const seeded = input.newcomer && !input.isContact ? markPrivateNewcomer(state, input.chatId, input.now, policy) : state;
    const decided = decidePrivateMessage(seeded, { chatId: input.chatId, isContact: input.isContact, now: input.now, jitterMs: 0, policy });
    return decided.outcome.kind === 'send'
      ? { state: decided.state, result: decided.outcome.audience }
      : { state, result: undefined };
  });
}

export function decidePrivateMessage(
  previous: PrivateMessageSafetyState,
  input: {
    chatId: string; isContact: boolean; now: number; jitterMs: number; policy: PrivateMessageSafetyPolicy;
    /** Login codes: the account-wide spacing wait would outlast their delivery deadline. Holds still apply. */
    skipSpacing?: boolean | undefined;
  }
): { state: PrivateMessageSafetyState; outcome: PrivateMessageSafetyOutcome } {
  const { chatId, now, policy } = input;
  const state = pruned(previous, now, policy);
  const audience: PrivateMessageAudience = input.isContact ? 'contact'
    : (state.requesters[chatId] ?? 0) > now ? 'requester'
      : (state.newcomers?.[chatId] ?? 0) > now ? 'newcomer' : 'first-contact';
  const hold = (untilMs: number, reason: PrivateMessageHoldReason) =>
    ({ state, outcome: { kind: 'hold' as const, untilMs, reason, audience } });

  let newFirstContact = false;
  if ((audience === 'first-contact' || audience === 'newcomer') && state.pauseUntil !== undefined) return hold(state.pauseUntil, 'throttle-pause');
  if (audience !== 'contact' && state.newChatSends.length >= policy.newChatMessagesPerHour) {
    return hold(Math.min(...state.newChatSends) + HOUR, 'hourly-limit');
  }
  let newNewcomer = false;
  if (audience === 'newcomer') {
    const sends = state.recipientSends[chatId] ?? [];
    if (sends.length >= policy.messagesPerFirstContactPerDay) return hold(Math.min(...sends) + DAY, 'per-contact-daily-limit');
    const messaged = state.newcomerSends ?? [];
    newNewcomer = !messaged.some(([id]) => id === chatId);
    // The budget counts people, so a multi-part welcome to one newcomer is one.
    if (newNewcomer && messaged.length >= policy.newcomersPerDay) {
      return hold(Math.min(...messaged.map(([, time]) => time)) + DAY, 'newcomer-daily-limit');
    }
  }
  if (audience === 'first-contact') {
    const sends = state.recipientSends[chatId] ?? [];
    if (sends.length >= policy.messagesPerFirstContactPerDay) return hold(Math.min(...sends) + DAY, 'per-contact-daily-limit');
    newFirstContact = sends.length === 0 && !state.firstContacts.some(([id]) => id === chatId);
    if (newFirstContact) {
      if (policy.firstContactsPerDay === 0) return hold(now + DAY, 'first-contact-daily-limit');
      if (state.firstContacts.length >= policy.firstContactsPerDay) {
        return hold(Math.min(...state.firstContacts.map(([, time]) => time)) + DAY, 'first-contact-daily-limit');
      }
      const lastFirstContact = Math.max(-Infinity, ...state.firstContacts.map(([, time]) => time));
      if (lastFirstContact + policy.firstContactSpacingMs > now) {
        return hold(lastFirstContact + policy.firstContactSpacingMs, 'first-contact-spacing');
      }
    }
  }
  // Human pace, for everyone (contacts included): private messages per hour and different people per hour and day.
  const privateSends = state.privateSends ?? [];
  if (privateSends.length >= policy.privateMessagesPerHour) return hold(Math.min(...privateSends) + HOUR, 'private-hourly-limit');
  const people = state.people ?? {};
  const lastToPerson = people[chatId];
  const peopleThisHour = Object.values(people).filter((time) => time > now - HOUR);
  if (!(lastToPerson !== undefined && lastToPerson > now - HOUR) && peopleThisHour.length >= policy.peopleMessagedPerHour) {
    return hold(Math.min(...peopleThisHour) + HOUR, 'people-hourly-limit');
  }
  const peopleToday = Object.values(people);
  if (lastToPerson === undefined && peopleToday.length >= policy.peopleMessagedPerDay) {
    return hold(Math.min(...peopleToday) + DAY, 'people-daily-limit');
  }
  if (state.lastSendAt !== undefined && !input.skipSpacing) {
    const allowedAt = state.lastSendAt + policy.privateSpacingMs + Math.max(0, Math.floor(input.jitterMs));
    if (allowedAt > now) return { state, outcome: { kind: 'wait', untilMs: allowedAt, audience } };
  }
  const next: PrivateMessageSafetyState = { ...state, lastSendAt: now, privateSends: [...privateSends, now], people: { ...people, [chatId]: now } };
  if (audience !== 'contact') next.newChatSends = [...state.newChatSends, now];
  if (audience === 'first-contact' || audience === 'newcomer') {
    next.recipientSends = { ...state.recipientSends, [chatId]: [...(state.recipientSends[chatId] ?? []), now] };
    if (newFirstContact) next.firstContacts = [...state.firstContacts, [chatId, now]];
    if (newNewcomer) next.newcomerSends = [...(state.newcomerSends ?? []), [chatId, now]];
  }
  return { state: next, outcome: { kind: 'send', audience } };
}

export type GroupMessagePaceOutcome =
  | { kind: 'send' }
  | { kind: 'wait'; untilMs: number }
  | { kind: 'hold'; untilMs: number; reason: Extract<PrivateMessageHoldReason, 'group-hourly-limit' | 'group-daily-limit'> };

/**
 * Human pace for group messages and message operations (edits, deletes, pins, poll votes, in any chat): spacing,
 * and budgets per hour and per day. Records the send when it may go now.
 */
export function decideGroupMessage(
  previous: PrivateMessageSafetyState,
  input: { now: number; jitterMs: number; policy: PrivateMessageSafetyPolicy }
): { state: PrivateMessageSafetyState; outcome: GroupMessagePaceOutcome } {
  const { now, policy } = input;
  const state = pruned(previous, now, policy);
  const sends = state.groupSends ?? [];
  const thisHour = sends.filter((time) => time > now - HOUR);
  if (thisHour.length >= policy.groupMessagesPerHour) return { state, outcome: { kind: 'hold', untilMs: Math.min(...thisHour) + HOUR, reason: 'group-hourly-limit' } };
  if (sends.length >= policy.groupMessagesPerDay) return { state, outcome: { kind: 'hold', untilMs: Math.min(...sends) + DAY, reason: 'group-daily-limit' } };
  if (state.lastGroupSendAt !== undefined) {
    const allowedAt = state.lastGroupSendAt + policy.groupMessageSpacingMs + Math.max(0, Math.floor(input.jitterMs));
    if (allowedAt > now) return { state, outcome: { kind: 'wait', untilMs: allowedAt } };
  }
  return { state: { ...state, groupSends: [...sends, now], lastGroupSendAt: now }, outcome: { kind: 'send' } };
}

/** A private send was throttled: pause first contacts, doubling on a streak. Returns the pause end. */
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
      const raw = await this.redis.get(key);
      const parsed = raw ? JSON.parse(raw) as PrivateMessageSafetyState : emptyPrivateMessageSafetyState();
      const { state, result } = change(parsed?.v === 1 ? parsed : emptyPrivateMessageSafetyState());
      await this.redis.set(key, JSON.stringify(state), 'PX', STATE_TTL_MS);
      return result;
    } finally {
      await this.redis.eval(RELEASE_SCRIPT, 1, lock, token).catch(() => undefined);
    }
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
  /** Whether the person has ever written to this account privately. */
  isKnownContact: (chatId: string) => Promise<boolean>;
  logger?: { info(object: unknown, message: string): void; warn(object: unknown, message: string): void } | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

const KNOWN_CONTACT_CACHE_LIMIT = 10_000;
const SAFETY_UNAVAILABLE_RETRY_MS = 5 * MINUTE;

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

  /** Waits out short spacing; throws PrivateMessageHeldError when the message must not go now. */
  async admit(chatId: string, options: { hostAuthenticationCode?: boolean | undefined } = {}): Promise<PrivateMessageAudience> {
    // A host login code (and its explanation) has its own recipient and account limits in the MFA
    // service and must arrive within seconds; it skips only the spacing wait and still counts as a send.
    const skipSpacing = options.hostAuthenticationCode === true;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    const isContact = await this.isKnownContact(chatId);
    const jitterMs = Math.floor(this.random() * (policy.spacingJitterMs + 1));
    const deadline = this.now() + policy.maxInlineWaitMs;
    for (;;) {
      let outcome: PrivateMessageSafetyOutcome;
      try {
        outcome = await this.options.store.update(this.options.accountId, (state) => {
          const decided = decidePrivateMessage(state, { chatId, isContact, now: this.now(), jitterMs, policy, skipSpacing });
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
      const reason = outcome.kind === 'wait' ? 'spacing' : outcome.reason;
      this.options.logger?.info({ reason, audience: outcome.audience, retryAt: new Date(outcome.untilMs).toISOString() },
        'Private message held by private message safety');
      throw new PrivateMessageHeldError({ retryAt: new Date(outcome.untilMs), reason, audience: outcome.audience });
    }
  }

  /**
   * A group message or message operation (edit, delete, pin, poll vote): waits out short spacing; throws
   * PrivateMessageHeldError (audience 'group') when the account's group budgets say it must not go now.
   */
  async admitGroupMessage(): Promise<void> {
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    const jitterMs = Math.floor(this.random() * (policy.spacingJitterMs + 1));
    const deadline = this.now() + policy.maxInlineWaitMs;
    for (;;) {
      let outcome: GroupMessagePaceOutcome;
      try {
        outcome = await this.options.store.update(this.options.accountId, (state) => {
          const decided = decideGroupMessage(state, { now: this.now(), jitterMs, policy });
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
      const reason = outcome.kind === 'wait' ? 'spacing' : outcome.reason;
      this.options.logger?.info({ reason, retryAt: new Date(outcome.untilMs).toISOString() }, 'Group message held by the message pace');
      throw new PrivateMessageHeldError({ retryAt: new Date(outcome.untilMs), reason, audience: 'group' });
    }
  }

  /** Call when a private send failed; a WhatsApp throttle pauses first contacts. */
  async noteSendFailure(error: unknown): Promise<void> {
    if (!findTransportRateLimitError(error)) return;
    const policy = validatePrivateMessageSafetyPolicy({ ...await this.options.policy() });
    await this.options.store.update(this.options.accountId, (state) => ({ state: notePrivateThrottle(state, this.now(), policy), result: undefined }))
      .then(() => this.options.logger?.warn({}, 'WhatsApp throttled a private message; first contacts are paused'))
      .catch((failure: unknown) => this.options.logger?.warn({ error: failure }, 'Could not record a private message throttle'));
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

/** Known contacts from the archive: someone who sent this binding a private message at least once. */
export function archivedPrivateContactLookup(
  db: { waMessage: { findFirst(args: { where: { runtimeBindingId: string; chatId: string; fromMe: boolean }; select: { id: true } }): Promise<{ id: string } | null> } },
  runtimeBindingId: string
): (chatId: string) => Promise<boolean> {
  return async (chatId) => Boolean(await db.waMessage.findFirst({
    where: { runtimeBindingId, chatId, fromMe: false },
    select: { id: true }
  }));
}
