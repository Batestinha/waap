import { withFreshGroupEvidence } from '../src/platform/transport/paceGate';
import { describe, expect, it, vi } from 'vitest';
import { transportCapabilitySet } from '../src/platform/transport/capabilities';
import {
  GROUP_SNAPSHOT_TTL_MS,
  MemoryGroupSnapshotCache,
  RedisGroupSnapshotCache
} from '../src/platform/transport/groupSnapshotCache';
import type { TransportEventHandlers } from '../src/platform/transport/transportTypes';
import { createTestPacedTransport } from './support/pacedTransport';
import { MockTransportAdapter } from './support/transportTypes';

const T0 = Date.UTC(2026, 11, 9, 19, 0, 0);
const GROUP = '120363000000000001@g.us';

/** One bot (account) behind its pace gate, sharing a snapshot cache with others. */
function bot(accountId: string, cache: MemoryGroupSnapshotCache, clock: { now: number }, botWid = `${accountId}@lid`) {
  const adapter = new MockTransportAdapter();
  const reads = { participants: 0, metadata: 0, snapshot: 0 };
  const members = new Set<string>([botWid, 'member@lid']);
  const extra = adapter as unknown as Record<string, unknown>;
  extra.getGroupParticipants = vi.fn(async () => {
    reads.participants += 1;
    return [...members].map((wid) => ({ wid, isAdmin: wid === botWid, isSuperAdmin: false }));
  });
  extra.getGroupMetadataSnapshot = vi.fn(async (chatId: string) => {
    reads.metadata += 1;
    return { chatId, displayName: `seen by ${accountId}`, metadataKeys: [], source: 'whatsmeow.GetGroupInfo' };
  });
  extra.getGroupParticipantSnapshot = vi.fn(async () => {
    reads.snapshot += 1;
    return { participants: [...members].map((wid) => ({ wid, isAdmin: false, isSuperAdmin: false })), providerId: 'whatsmeow',
      observedAt: new Date(clock.now), botWid };
  });
  extra.addParticipant = vi.fn(async (_chatId: string, wid: string) => {
    members.add(wid);
    return { participantWid: wid, status: 'added' };
  });
  const transport = createTestPacedTransport([{
    id: 'whatsmeow',
    adapter,
    capabilities: transportCapabilitySet(['start', 'stop', 'getGroupParticipants', 'getGroupMetadataSnapshot', 'getGroupParticipantSnapshot',
      'addParticipant'])
  }], { accountId, snapshots: cache, currentBotWid: async () => botWid, now: () => clock.now });
  return { transport, reads, members, adapter };
}

describe('group snapshots: a group read is asked of WhatsApp at most once in 5 minutes', () => {
  it('uses paced fresh evidence when validating a crew access change', async () => {
    const clock = { now: T0 };
    const a = bot('a', new MemoryGroupSnapshotCache(() => clock.now), clock);
    await a.transport.getGroupParticipants(GROUP);
    a.members.add('helper@lid');
    const participants = await withFreshGroupEvidence(() => a.transport.getGroupParticipants(GROUP));
    expect(participants.some(member => member.wid === 'helper@lid')).toBe(true);
    expect(a.reads.participants).toBe(2);
  });

  it('answers the same read from the snapshot for 5 minutes, then asks again', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    const first = await a.transport.getGroupMetadataSnapshot(GROUP);
    clock.now += GROUP_SNAPSHOT_TTL_MS - 1;
    await expect(a.transport.getGroupMetadataSnapshot(GROUP)).resolves.toEqual(first);
    expect(a.reads.metadata).toBe(1);
    clock.now += 1;
    await a.transport.getGroupMetadataSnapshot(GROUP);
    expect(a.reads.metadata).toBe(2);
  });

  it('gives back a Date where the read had one', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    await a.transport.getGroupParticipantSnapshot!(GROUP);
    const again = await a.transport.getGroupParticipantSnapshot!(GROUP);
    expect(again.observedAt).toBeInstanceOf(Date);
    expect(again.observedAt.getTime()).toBe(T0);
    expect(a.reads.snapshot).toBe(1);
  });

  it('drops the group after the bot changes it, so the change is read live', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    await a.transport.getGroupParticipants(GROUP);
    await a.transport.addParticipant(GROUP, 'newcomer@lid');
    const after = await a.transport.getGroupParticipants(GROUP);
    expect(after.map((member) => member.wid)).toContain('newcomer@lid');
    expect(a.reads.participants).toBe(2);
  });

  it('drops the group when the bot hears of a member change in it', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    const heard: string[] = [];
    await a.transport.start({ onParticipantChange: (event) => { heard.push(event.chatId); } } satisfies TransportEventHandlers);
    await a.transport.getGroupParticipants(GROUP);
    const handlers = (a.adapter as unknown as { handlers: TransportEventHandlers }).handlers;
    a.members.add('joined@lid');
    await handlers.onParticipantChange?.({ id: 'e1', chatId: GROUP, affectedWids: ['joined@lid'], action: 'join' } as never);
    expect(heard).toEqual([GROUP]);
    expect((await a.transport.getGroupParticipants(GROUP)).map((member) => member.wid)).toContain('joined@lid');
    expect(a.reads.participants).toBe(2);
  });

  it('shares only the member list, and only with a bot the list shows as a member', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    const b = bot('b', cache, clock);
    const outsider = bot('c', cache, clock);
    a.members.add('b@lid');
    await a.transport.getGroupParticipants(GROUP);
    await a.transport.getGroupMetadataSnapshot(GROUP);
    // b is in a's list: it reads the list from a's snapshot, but its own metadata (facts about b) live.
    await b.transport.getGroupParticipants(GROUP);
    expect(b.reads.participants).toBe(0);
    await b.transport.getGroupMetadataSnapshot(GROUP);
    expect(b.reads.metadata).toBe(1);
    // c isn't in a's list: it reads live.
    await outsider.transport.getGroupParticipants(GROUP);
    expect(outsider.reads.participants).toBe(1);
  });

  it('a crew bot\'s change drops the shared list for the others', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    const b = bot('b', cache, clock);
    a.members.add('b@lid');
    await a.transport.getGroupParticipants(GROUP);
    await b.transport.addParticipant(GROUP, 'x@lid');
    await b.transport.getGroupParticipants(GROUP);
    expect(b.reads.participants).toBe(1);
  });

  it('doesn\'t keep a read that was under way when a member change arrived', async () => {
    // The bot's own changes wait for its reads (one group call at a time); a member change it hears of doesn't.
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    await a.transport.start({});
    const handlers = (a.adapter as unknown as { handlers: TransportEventHandlers }).handlers;
    let release!: () => void;
    const extra = a.adapter as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const original = extra.getGroupParticipants!.getMockImplementation()!;
    extra.getGroupParticipants!.mockImplementationOnce(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return original(...args);
    });
    const slow = a.transport.getGroupParticipants(GROUP);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await handlers.onParticipantChange?.({ id: 'e2', chatId: GROUP, affectedWids: ['late@lid'], action: 'join' } as never);
    release();
    await slow;
    await a.transport.getGroupParticipants(GROUP);
    expect(a.reads.participants).toBe(2);
  });

  it('answers whatsmeow reads (pinned or not) from one snapshot, and reads pinned to another provider live', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    const a = bot('a', cache, clock);
    await a.transport.getGroupMetadataSnapshot(GROUP);
    await a.transport.getGroupMetadataSnapshot(GROUP, { requiredProviderId: 'whatsmeow' });
    expect(a.reads.metadata).toBe(1);
    await a.transport.getGroupMetadataSnapshot(GROUP, { requiredProviderId: 'baileys' }).catch(() => undefined);
    expect(await cache.get('a', 'getGroupMetadataSnapshot', GROUP)).toBeDefined();
  });

  it('a cache that can\'t be reached is a miss: the read goes to WhatsApp', async () => {
    const clock = { now: T0 };
    const cache = new MemoryGroupSnapshotCache(() => clock.now);
    cache.get = async () => { throw new Error('redis down'); };
    cache.set = async () => { throw new Error('redis down'); };
    const a = bot('a', cache, clock);
    await expect(a.transport.getGroupMetadataSnapshot(GROUP)).resolves.toMatchObject({ chatId: GROUP });
    await a.transport.getGroupMetadataSnapshot(GROUP);
    expect(a.reads.metadata).toBe(2);
  });
});

describe('group snapshots in Redis', () => {
  it('keeps each answer 5 minutes under its own key, and drops a group\'s answers and the shared list together', async () => {
    const store = new Map<string, { value: string; px: number }>();
    const redis = {
      get: vi.fn(async (key: string) => store.get(key)?.value ?? null),
      set: vi.fn(async (key: string, value: string, _px: 'PX', px: number) => { store.set(key, { value, px }); return 'OK'; }),
      del: vi.fn(async (...keys: string[]) => keys.filter((key) => store.delete(key)).length)
    };
    let now = T0;
    const cache = new RedisGroupSnapshotCache(redis as never, () => now);
    await cache.set('a', 'getGroupParticipantSnapshot', GROUP, { participants: [], observedAt: new Date(T0), botWid: 'a@lid' }, now);
    await cache.setShared(GROUP, { participants: [{ wid: 'a@lid', isAdmin: false, isSuperAdmin: false }], at: now, accountId: 'a' });
    expect([...store.values()].map((entry) => entry.px)).toEqual([GROUP_SNAPSHOT_TTL_MS, GROUP_SNAPSHOT_TTL_MS]);
    const got = await cache.get('a', 'getGroupParticipantSnapshot', GROUP);
    expect((got?.value as { observedAt: Date }).observedAt).toEqual(new Date(T0));
    await expect(cache.get('b', 'getGroupParticipantSnapshot', GROUP)).resolves.toBeUndefined();
    now += GROUP_SNAPSHOT_TTL_MS;
    await expect(cache.get('a', 'getGroupParticipantSnapshot', GROUP)).resolves.toBeUndefined();
    now = T0;
    await cache.invalidate('a', GROUP);
    expect(store.size).toBe(0);
  });
});
