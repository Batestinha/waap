import Redis from 'ioredis';
import type { NormalizedParticipantChangeEvent, TransportAdapter } from '../../transport/transportTypes';

type ParticipantAction = NormalizedParticipantChangeEvent['action'];

/**
 * Join requests WhatsApp reported, or that this bot approved, per group and person, until the person arrives.
 * Shared by every bot of the operator (one Redis), so the bot that sees the arrival need not have seen the request.
 */
export interface ArrivalRequests {
  remember(chatId: string, identityIds: string[]): Promise<void>;
  /** Whether every one of them had asked to join; if so their requests are forgotten (they are in now). */
  approved(chatId: string, identityIds: string[]): Promise<boolean>;
}

/**
 * WhatsApp connections report every arrival alike, whoever let the person in: whatsmeow says `join` (Baileys said `add`).
 * WhatsApp does say who made the change. Nobody, or the newcomer, when someone joined on their own (an invite link,
 * the community); an admin or a bot when they added the person or approved the person's request to join.
 * Seen over 60 days of live arrivals: joins by link never named an actor, and adds named the admin or the bot.
 */
export async function arrivalAction(input: {
  action: ParticipantAction;
  chatId: string;
  actorIdentityId?: string | undefined;
  affectedIdentityIds: string[];
  requests?: ArrivalRequests | undefined;
  onRequestsUnavailable?: ((error: unknown) => void) | undefined;
}): Promise<ParticipantAction> {
  if (input.action !== 'join' && input.action !== 'add') return input.action;
  const actor = input.actorIdentityId?.trim();
  if (!actor || input.affectedIdentityIds.includes(actor)) return 'join';
  if (!input.requests || !input.affectedIdentityIds.length) return 'add';
  try {
    return await input.requests.approved(input.chatId, input.affectedIdentityIds) ? 'membership_approved' : 'add';
  } catch (error) {
    input.onRequestsUnavailable?.(error);
    return 'add';
  }
}

/** A request stays pending for weeks at most; a forgotten one only makes a later approval count as an add. */
const REQUEST_TTL_SECONDS = 30 * 24 * 60 * 60;

export function createRedisArrivalRequests(redisUrl: string): ArrivalRequests & { close(): Promise<void> } {
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  redis.on('error', () => undefined);
  const key = (chatId: string, identityId: string) => `wabp:arrival-request:${chatId}:${identityId}`;
  return {
    async remember(chatId, identityIds) {
      const ids = [...new Set(identityIds.filter(Boolean))];
      if (!ids.length) return;
      const batch = redis.multi();
      for (const id of ids) batch.set(key(chatId, id), '1', 'EX', REQUEST_TTL_SECONDS);
      await batch.exec();
    },
    async approved(chatId, identityIds) {
      const keys = [...new Set(identityIds.filter(Boolean))].map((id) => key(chatId, id));
      if (!keys.length) return false;
      const values = await redis.mget(...keys);
      if (values.some((value) => value === null)) return false;
      await redis.del(...keys);
      return true;
    },
    async close() {
      if (redis.status === 'end') return;
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    }
  };
}

export function memoryArrivalRequests(): ArrivalRequests {
  const asked = new Set<string>();
  const key = (chatId: string, identityId: string) => `${chatId}\n${identityId}`;
  return {
    async remember(chatId, identityIds) {
      for (const id of identityIds) if (id) asked.add(key(chatId, id));
    },
    async approved(chatId, identityIds) {
      const keys = identityIds.filter(Boolean).map((id) => key(chatId, id));
      if (!keys.length || keys.some((entry) => !asked.has(entry))) return false;
      for (const entry of keys) asked.delete(entry);
      return true;
    }
  };
}

/**
 * Remembers the requests this bot approves, before WhatsApp's notice of the arrival can come back: a request made while
 * the bot was away, or before this release, is then still told apart from an add.
 */
export function withApprovedRequestMemory(transport: TransportAdapter, requests: ArrivalRequests,
  identityId: (wid: string) => Promise<string>, onError: (error: unknown) => void): TransportAdapter {
  return new Proxy(transport, {
    get(target, key) {
      if (key === 'approveMembershipRequest') return async (chatId: string, participantWid: string) => {
        await identityId(participantWid).then((id) => requests.remember(chatId, [id])).catch(onError);
        return target.approveMembershipRequest(chatId, participantWid);
      };
      const member = Reflect.get(target, key, target);
      return typeof member === 'function' ? member.bind(target) : member;
    }
  });
}
