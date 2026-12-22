import { expect, it, vi } from 'vitest';
import { directoryAssignments } from '../src/platform/pluginRuntime/communityDirectory';
import { reconcileCommunityRoster } from '../src/platform/governance/authz/communityMembership';
import { CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS } from '../src/platform/chatArchive/chatArchiveGroupAccess';

it('lets a directory label only supplied children and assigns each child once', async () => {
  const read = vi.fn(async () => ({ sections: [
    { id: 'one', label: 'One', chatIds: ['a', 'unknown', 'root'] },
    { id: 'two', label: 'Two', chatIds: ['a', 'b'] }
  ] }));
  const result = await directoryAssignments(read, 'unit', 'root', ['root', 'a', 'b', 'a']);
  expect(read).toHaveBeenCalledWith('unit', 'root', ['a', 'b']);
  expect([...result]).toEqual([['a', { id: 'one', label: 'One', order: 0 }], ['b', { id: 'two', label: 'Two', order: 1 }]]);
});

it('falls back to ordinary chat rows on missing, invalid or interrupted contributions', async () => {
  const ids = Array.from({ length: 1001 }, (_, index) => String(index));
  const read = vi.fn().mockResolvedValueOnce({ sections: [{ id: 'one', label: 'One', chatIds: ['0'] }] })
    .mockRejectedValueOnce(new Error('offline'));
  for (const provider of [undefined, read, async () => ({ sections: [{ id: 'x', html: '<b>' }] })]) {
    expect((await directoryAssignments(provider, 'unit', 'root', ids)).size).toBe(0);
  }
  expect(read).toHaveBeenCalledTimes(2);
});

function ledger() {
  const table = {
    findMany: vi.fn(async () => [{ id: 'period', unitId: 'u', identityId: 'person', startedAt: new Date(0) }]),
    updateMany: vi.fn(), createMany: vi.fn()
  };
  return { table, db: { communityMembershipInterval: table } as never };
}
const roster = { runtimeBindingId: 'bot', unitId: 'u', chatId: 'g', previous: new Date(1000), now: new Date(2000), identityIds: ['person'] };

it('writes only roster changes, without splitting continuing membership on refresh', async () => {
  const { table, db } = ledger();
  await reconcileCommunityRoster(db, roster);
  expect(table.createMany).not.toHaveBeenCalled();
  expect(table.updateMany).not.toHaveBeenCalled();
  await reconcileCommunityRoster(db, { ...roster, identityIds: ['new', 'new'] });
  expect(table.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { endedAt: roster.now } }));
  expect(table.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [
    { unitId: 'u', runtimeBindingId: 'bot', chatId: 'g', identityId: 'new', startedAt: roster.now }
  ] }));
});

it('does not backdate an arrival across a lapse in roster evidence', async () => {
  const { table, db } = ledger();
  const now = new Date(roster.previous.getTime() + CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS + 1);
  await reconcileCommunityRoster(db, { ...roster, now });
  expect(table.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { endedAt: roster.previous } }));
  expect(table.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ startedAt: now })] }));
});
