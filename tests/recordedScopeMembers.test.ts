import { describe, expect, it, vi } from 'vitest';
import { recordedScopeMemberIds } from '../src/platform/chatArchive/recordedScopeMembers';

describe('recorded archive scope members', () => {
  it('reads stored group membership and does not ask WhatsApp', async () => {
    const findMany = vi.fn(async () => [{ identityId: 'bea' }, { identityId: 'ada' }, { identityId: 'ada' }]);
    const ids = await recordedScopeMemberIds({ identityAccessRecord: { findMany } } as never, 'runtime', 'scope');
    expect(ids).toEqual(['ada', 'bea']);
    expect(findMany).toHaveBeenCalledOnce();
    const where = findMany.mock.calls[0]?.[0].where;
    expect(where).toMatchObject({
      runtimeBindingId: 'runtime',
      scopeId: 'scope',
      active: true,
      group: { is: { runtimeBindingId: 'runtime', enrollmentStatus: 'ENROLLED' } }
    });
    expect(JSON.stringify(where)).not.toContain('snapshot');
  });
});
