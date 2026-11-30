import { describe, expect, it, vi } from 'vitest';
import { createFreshScopeMembershipReader } from '../src/platform/governance/authz/freshScopeMembership';
import { TransportGroupNotFoundError } from '../src/platform/transport/transportErrors';
import { TransportGroupNotMemberError } from '../packages/plugin-sdk/src/transport-errors';

describe('authoritative scope membership', () => {
  it('deduplicates live WhatsApp identities and concurrent reads without retaining stale cache', async () => {
    const snapshot = vi.fn(async () => ({ providerId: 'whatsmeow', observedAt: new Date(), botWid: 'bot@lid',
      participants: [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }] }));
    const read = createFreshScopeMembershipReader({ groups: async () => [{ groupWid: 'group@g.us' }], snapshot,
      identity: async () => ({ identityId: 'member' }) });
    expect(await Promise.all([read('scope'), read('scope')])).toEqual([['member'], ['member']]);
    expect(snapshot).toHaveBeenCalledOnce();
    await read('scope'); expect(snapshot).toHaveBeenCalledTimes(2);
  });
  it('throws on transport outage or stale evidence instead of inventing an empty/fresh membership', async () => {
    const snapshot = vi.fn(async () => ({ providerId: 'whatsmeow', observedAt: new Date(0), botWid: 'bot@lid', participants: [] }));
    const read = createFreshScopeMembershipReader({ groups: async () => [{ groupWid: 'group@g.us' }], snapshot,
      identity: async () => ({ identityId: 'member' }) });
    await expect(read('scope')).rejects.toThrow(/membership/);
    snapshot.mockRejectedValueOnce(new Error('transport offline'));
    await expect(read('scope')).rejects.toThrow('transport offline');
  });
  it('leaves out a scope group the bot is not a member of, instead of failing the whole scope', async () => {
    const onGroupUnreadable = vi.fn();
    const snapshot = vi.fn(async (groupWid: string) => {
      if (groupWid === 'unread@g.us') throw new TransportGroupNotMemberError();
      return { providerId: 'whatsmeow' as const, observedAt: new Date(), botWid: 'bot@lid',
        participants: [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }] };
    });
    const read = createFreshScopeMembershipReader({ groups: async () => [{ groupWid: 'unread@g.us' }, { groupWid: 'live@g.us' }], snapshot,
      identity: async () => ({ identityId: 'member' }), onGroupUnreadable });
    await expect(read('scope')).resolves.toEqual(['member']);
    expect(onGroupUnreadable).toHaveBeenCalledWith('unread@g.us');
  });

  it('retires an authoritatively absent group and keeps fresh membership from live groups', async () => {
    const onGroupAbsent = vi.fn(async () => undefined);
    const snapshot = vi.fn(async (groupWid: string) => {
      if (groupWid === 'retired@g.us') throw new TransportGroupNotFoundError();
      return { providerId: 'whatsmeow' as const, observedAt: new Date(), botWid: 'bot@lid',
        participants: [{ wid: 'member@lid', isAdmin: false, isSuperAdmin: false }] };
    });
    const read = createFreshScopeMembershipReader({
      groups: async () => [{ groupWid: 'retired@g.us' }, { groupWid: 'live@g.us' }],
      snapshot,
      identity: async () => ({ identityId: 'member' }),
      onGroupAbsent
    });
    await expect(read('scope')).resolves.toEqual(['member']);
    expect(onGroupAbsent).toHaveBeenCalledWith('retired@g.us');
  });
});
