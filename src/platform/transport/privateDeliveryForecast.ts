import {
  decidePrivateMessage,
  markPrivateNewcomer,
  validatePrivateMessageSafetyPolicy,
  type PrivateMessageAudience,
  type PrivateMessageSafetyPolicy,
  type PrivateMessageSafetyState
} from './privateMessageSafety';

/**
 * Replays the account's private-message rules forward in time, without changing anything: when would each of
 * these messages go out if they were queued now? It uses the same decision as the transport router
 * (decidePrivateMessage) on a copy of each account's state, so a plugin asks WABP how long its private messages
 * would take instead of guessing at the limits.
 *
 * Messages already waiting on the account go first. With a crew, a message to someone who doesn't talk to the
 * employer goes to the first member whose own limits allow it, as CrewPrivateDelivery routes it. Each try uses
 * the full spacing jitter, so the answer errs on the slow side. WhatsApp throttling (a pause that starts only
 * when it happens) can't be foreseen; a pause already running is.
 */
export interface ForecastMember {
  /** Binding or account id; only used to tell members apart. */
  id: string;
  state: PrivateMessageSafetyState;
  policy: PrivateMessageSafetyPolicy;
  /** Whether the person has written privately to this member. */
  isContact: (chatId: string) => boolean;
}

export interface ForecastMessage {
  chatId: string;
  /** Messages for this person, sent one after another. */
  messages: number;
  /** Not before this time (a held message's next attempt). */
  notBefore?: number | undefined;
}

export interface ForecastResult {
  /** One per requested recipient, in order. */
  recipients: Array<{ chatId: string; audience: PrivateMessageAudience; deliveredAt: number | null }>;
  /** End of the simulated time: a message not out by then has deliveredAt null. */
  horizonEnd: number;
  /** People who never wrote are paused (WhatsApp throttled the account) until then. */
  pausedUntil?: number | undefined;
}

const MAX_STEPS = 200_000;

interface Pending { chatId: string; left: number; tryAt: number; order: number; recipient: number | null }

/** Who the person is to the employer right now, as the router would see them. */
function audienceOf(state: PrivateMessageSafetyState, chatId: string, isContact: boolean, now: number): PrivateMessageAudience {
  if (isContact) return 'contact';
  if ((state.requesters[chatId] ?? 0) > now) return 'requester';
  return (state.newcomers?.[chatId] ?? 0) > now ? 'newcomer' : 'first-contact';
}

export function forecastPrivateDeliveries(input: {
  /** The employer (the account that queues the messages) first, then its "private messages" workers. */
  members: ForecastMember[];
  /** Private messages already waiting on the employer, oldest first. */
  queued: ForecastMessage[];
  recipients: ForecastMessage[];
  now: number;
  horizonMs: number;
  /** Members' order for one recipient (contacts of a worker first, as the crew routes). Default: as given. */
  memberOrder?: ((chatId: string, members: ForecastMember[]) => ForecastMember[]) | undefined;
}): ForecastResult {
  if (!input.members.length) throw new Error('forecastPrivateDeliveries needs the sending account.');
  const now = input.now;
  const horizonEnd = now + input.horizonMs;
  const members = input.members.map((member) => ({ ...member, policy: validatePrivateMessageSafetyPolicy({ ...member.policy }),
    state: structuredClone(member.state) }));
  const employer = members[0]!;
  const pauseNow = input.members[0]!.state.pauseUntil;
  const result: ForecastResult['recipients'] = input.recipients.map((recipient) => ({
    chatId: recipient.chatId, audience: audienceOf(employer.state, recipient.chatId, employer.isContact(recipient.chatId), now), deliveredAt: null
  }));
  const pending: Pending[] = [];
  let order = 0;
  for (const message of input.queued) {
    if (message.messages > 0) pending.push({ chatId: message.chatId, left: message.messages, tryAt: Math.max(now, message.notBefore ?? now), order: order++, recipient: null });
  }
  input.recipients.forEach((message, index) => {
    if (message.messages > 0) pending.push({ chatId: message.chatId, left: message.messages, tryAt: Math.max(now, message.notBefore ?? now), order: order++, recipient: index });
    else result[index]!.deliveredAt = now;
  });

  let steps = 0;
  while (pending.length && steps < MAX_STEPS) {
    steps += 1;
    let at = 0;
    for (let index = 1; index < pending.length; index += 1) {
      const a = pending[index]!, b = pending[at]!;
      if (a.tryAt < b.tryAt || (a.tryAt === b.tryAt && a.order < b.order)) at = index;
    }
    const item = pending[at]!;
    if (item.tryAt > horizonEnd) break;
    const t = item.tryAt;
    const employerIsContact = employer.isContact(item.chatId);
    const audience = audienceOf(employer.state, item.chatId, employerIsContact, t);
    // Someone who talks to the employer stays with it; anyone else may go to any member whose limits allow it now.
    const candidates = audience === 'contact' || audience === 'requester' || members.length === 1
      ? [employer]
      : [employer, ...(input.memberOrder ? input.memberOrder(item.chatId, members.slice(1)) : members.slice(1))];
    let sent = false;
    let retryAt = Number.POSITIVE_INFINITY;
    // Unanswered messages from the other members count too: a hand-off can't reset "one message until they reply".
    const unanswered = candidates.map((member) => member.state.unanswered?.[item.chatId]?.n ?? 0);
    const unansweredTotal = unanswered.reduce((sum, count) => sum + count, 0);
    for (const [index, member] of candidates.entries()) {
      const seeded = member !== employer && audience === 'newcomer' && !member.isContact(item.chatId)
        ? markPrivateNewcomer(member.state, item.chatId, t, member.policy) : member.state;
      const decided = decidePrivateMessage(seeded, {
        chatId: item.chatId, isContact: member === employer ? employerIsContact : member.isContact(item.chatId), now: t,
        jitterMs: member.policy.spacingJitterMs, policy: member.policy, unansweredElsewhere: unansweredTotal - unanswered[index]!
      });
      if (decided.outcome.kind === 'send') {
        member.state = decided.state;
        sent = true;
        break;
      }
      retryAt = Math.min(retryAt, decided.outcome.untilMs);
    }
    if (sent) {
      item.left -= 1;
      if (item.left === 0) {
        pending.splice(at, 1);
        if (item.recipient !== null) result[item.recipient]!.deliveredAt = t;
      }
      continue;
    }
    item.tryAt = Math.max(retryAt, t + 1_000);
  }
  const pausedUntil = pauseNow !== undefined && pauseNow > now ? pauseNow : undefined;
  return { recipients: result, horizonEnd, ...(pausedUntil !== undefined ? { pausedUntil } : {}) };
}
