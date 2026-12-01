import { describe, expect, it, vi } from 'vitest';
import { participantsWithSyncedFallback } from '../src/platform/pluginRuntime/runtime/syncedRosterFallback';

const SYNCED = new Date('2026-12-01T01:30:00Z');

function db(synced: Date | null) {
  return {
    groupRegistry: { findUnique: vi.fn(async () => (synced === undefined ? null : { id: 'group-1', participantsSyncedAt: synced })) },
    identityAccessRecord: { findMany: vi.fn(async () => [
      { sourceKind: 'MANAGED_GROUP_MEMBER', identity: { wid: 'a@s.whatsapp.net' } },
      { sourceKind: 'MANAGED_GROUP_ADMIN', identity: { wid: 'b@s.whatsapp.net' } },
      { sourceKind: 'MANAGED_GROUP_MEMBER', identity: { wid: 'b@s.whatsapp.net' } }
    ]) }
  };
}

describe('member reads with the synced-roster fallback', () => {
  it('returns the live roster when WhatsApp answers', async () => {
    const live = vi.fn(async () => [{ wid: 'x@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }]);
    const read = participantsWithSyncedFallback({ db: db(SYNCED) as never, runtimeBindingId: 'bot', live });
    await expect(read('g@g.us')).resolves.toEqual([{ wid: 'x@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }]);
  });

  it('answers from the synced roster, marked with its time, when the live read fails (cooldown)', async () => {
    const live = vi.fn(async () => { throw new Error('group-control cooldown'); });
    const logger = { warn: vi.fn() };
    const read = participantsWithSyncedFallback({ db: db(SYNCED) as never, runtimeBindingId: 'bot', live, logger });
    await expect(read('g@g.us')).resolves.toEqual([
      { wid: 'a@s.whatsapp.net', isAdmin: false, isSuperAdmin: false, snapshotAt: SYNCED.toISOString() },
      { wid: 'b@s.whatsapp.net', isAdmin: true, isSuperAdmin: false, snapshotAt: SYNCED.toISOString() }
    ]);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('answers from the synced roster when the live read takes too long', async () => {
    const live = vi.fn(() => new Promise<never>(() => undefined));
    const read = participantsWithSyncedFallback({ db: db(SYNCED) as never, runtimeBindingId: 'bot', live, timeoutMs: 20 });
    await expect(read('g@g.us')).resolves.toHaveLength(2);
  });

  it('still fails when the group was never synced', async () => {
    const live = vi.fn(async () => { throw new Error('group-control cooldown'); });
    const read = participantsWithSyncedFallback({ db: db(null) as never, runtimeBindingId: 'bot', live });
    await expect(read('g@g.us')).rejects.toThrow('group-control cooldown');
  });
});
