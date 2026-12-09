import Redis from 'ioredis';
import type { GroupParticipant } from './transportTypes';

/**
 * Group snapshots (user 12-09, step 2): the answers of the four group reads, kept 5 minutes so a sweep, a restart or a
 * crew doesn't ask WhatsApp the same thing again. In Redis, so they survive a restart (the 12-09 restarts of an account
 * timed out 12 live member reads in its first two minutes).
 *
 * - Each account keeps its own answers: they hold facts about that bot (whether it is a member or an admin, what it
 *   may do).
 * - Only the member list is shared with other bots (a crew), and only with a bot the list shows as a member.
 * - A bot's own change to a group, and any member change it hears of, drops the group's answers (its own and the
 *   shared list), so nobody reads what it just changed from the cache.
 */
export const GROUP_SNAPSHOT_TTL_MS = 5 * 60_000;

/** The reads kept, all `(chatId, options?)`. */
export const CACHED_GROUP_READS = ['getGroupMetadataSnapshot', 'getGroupParticipants', 'getGroupParticipantSnapshot', 'getGroupCapabilities'] as const;
export type CachedGroupRead = (typeof CACHED_GROUP_READS)[number];

export interface StoredGroupSnapshot {
  value: unknown;
  at: number;
}

export interface SharedGroupRoster {
  participants: GroupParticipant[];
  at: number;
  /** The account whose read it was. */
  accountId: string;
}

export interface GroupSnapshotCache {
  get(accountId: string, method: CachedGroupRead, chatId: string): Promise<StoredGroupSnapshot | undefined>;
  set(accountId: string, method: CachedGroupRead, chatId: string, value: unknown, at: number): Promise<void>;
  getShared(chatId: string): Promise<SharedGroupRoster | undefined>;
  setShared(chatId: string, roster: SharedGroupRoster): Promise<void>;
  /** Drops the account's answers for the group and the shared member list. */
  invalidate(accountId: string, chatId: string): Promise<void>;
  close(): Promise<void>;
}

/** A value as it was before it went through JSON: the participant snapshot's `observedAt` is a Date. */
export function revivedSnapshot(method: CachedGroupRead, value: unknown): unknown {
  if (method === 'getGroupParticipantSnapshot' && typeof value === 'object' && value !== null) {
    const observedAt = (value as { observedAt?: unknown }).observedAt;
    if (typeof observedAt === 'string') return { ...value, observedAt: new Date(observedAt) };
  }
  return value;
}

export class MemoryGroupSnapshotCache implements GroupSnapshotCache {
  private readonly entries = new Map<string, StoredGroupSnapshot>();
  private readonly shared = new Map<string, SharedGroupRoster>();

  constructor(private readonly now: () => number = Date.now) {}

  async get(accountId: string, method: CachedGroupRead, chatId: string): Promise<StoredGroupSnapshot | undefined> {
    const entry = this.entries.get(`${accountId}\u0000${method}\u0000${chatId}`);
    if (!entry || this.now() - entry.at >= GROUP_SNAPSHOT_TTL_MS) return undefined;
    return { value: revivedSnapshot(method, JSON.parse(JSON.stringify(entry.value))), at: entry.at };
  }

  async set(accountId: string, method: CachedGroupRead, chatId: string, value: unknown, at: number): Promise<void> {
    this.entries.set(`${accountId}\u0000${method}\u0000${chatId}`, { value: JSON.parse(JSON.stringify(value)), at });
  }

  async getShared(chatId: string): Promise<SharedGroupRoster | undefined> {
    const roster = this.shared.get(chatId);
    if (!roster || this.now() - roster.at >= GROUP_SNAPSHOT_TTL_MS) return undefined;
    return JSON.parse(JSON.stringify(roster));
  }

  async setShared(chatId: string, roster: SharedGroupRoster): Promise<void> {
    this.shared.set(chatId, JSON.parse(JSON.stringify(roster)));
  }

  async invalidate(accountId: string, chatId: string): Promise<void> {
    for (const method of CACHED_GROUP_READS) this.entries.delete(`${accountId}\u0000${method}\u0000${chatId}`);
    this.shared.delete(chatId);
  }

  async close(): Promise<void> {}
}

type RedisSnapshotClient = Pick<Redis, 'get' | 'set' | 'del'>;

export class RedisGroupSnapshotCache implements GroupSnapshotCache {
  constructor(private readonly redis: RedisSnapshotClient, private readonly now: () => number = Date.now) {}

  async get(accountId: string, method: CachedGroupRead, chatId: string): Promise<StoredGroupSnapshot | undefined> {
    const stored = parse<StoredGroupSnapshot>(await this.redis.get(ownKey(accountId, method, chatId)));
    if (!stored || typeof stored.at !== 'number' || this.now() - stored.at >= GROUP_SNAPSHOT_TTL_MS) return undefined;
    return { value: revivedSnapshot(method, stored.value), at: stored.at };
  }

  async set(accountId: string, method: CachedGroupRead, chatId: string, value: unknown, at: number): Promise<void> {
    await this.redis.set(ownKey(accountId, method, chatId), JSON.stringify({ value, at }), 'PX', GROUP_SNAPSHOT_TTL_MS);
  }

  async getShared(chatId: string): Promise<SharedGroupRoster | undefined> {
    const roster = parse<SharedGroupRoster>(await this.redis.get(sharedKey(chatId)));
    if (!roster || typeof roster.at !== 'number' || !Array.isArray(roster.participants) || this.now() - roster.at >= GROUP_SNAPSHOT_TTL_MS) return undefined;
    return roster;
  }

  async setShared(chatId: string, roster: SharedGroupRoster): Promise<void> {
    await this.redis.set(sharedKey(chatId), JSON.stringify(roster), 'PX', GROUP_SNAPSHOT_TTL_MS);
  }

  async invalidate(accountId: string, chatId: string): Promise<void> {
    await this.redis.del(...CACHED_GROUP_READS.map((method) => ownKey(accountId, method, chatId)), sharedKey(chatId));
  }

  async close(): Promise<void> {}
}

function ownKey(accountId: string, method: CachedGroupRead, chatId: string): string {
  return `wabp:group-snapshot:v1:${accountId}:${method}:${chatId}`;
}

function sharedKey(chatId: string): string {
  return `wabp:group-roster:v1:${chatId}`;
}

function parse<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/** Redis, with its own connection; a cache that can't be reached is a miss (the read goes to WhatsApp, paced). */
export function createRedisGroupSnapshotCache(redisUrl: string): GroupSnapshotCache {
  const redis = new Redis(redisUrl, {
    autoResendUnfulfilledCommands: false,
    commandTimeout: 2_000,
    connectTimeout: 2_000,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    socketTimeout: 2_000
  });
  redis.on('error', () => undefined);
  const cache = new RedisGroupSnapshotCache(redis);
  return {
    get: (...args) => cache.get(...args),
    set: (...args) => cache.set(...args),
    getShared: (...args) => cache.getShared(...args),
    setShared: (...args) => cache.setShared(...args),
    invalidate: (...args) => cache.invalidate(...args),
    close: async () => {
      if (redis.status === 'end') return;
      if (redis.status === 'wait') { redis.disconnect(); return; }
      try { await redis.quit(); } catch { redis.disconnect(); }
    }
  };
}
