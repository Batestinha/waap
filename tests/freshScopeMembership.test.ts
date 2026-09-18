import { describe, expect, it, vi } from 'vitest';
import { createFreshScopeMembershipReader } from '../src/platform/governance/authz/freshScopeMembership';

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
});
