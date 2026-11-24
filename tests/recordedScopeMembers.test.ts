import { describe, expect, it, vi } from 'vitest';
import { recordedScopeMember, recordedScopeMemberIds } from '../src/platform/chatArchive/recordedScopeMembers';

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

  it('checks one recorded identity and does not ask WhatsApp', async () => {
    const findFirst = vi.fn(async () => ({ identityId: 'ada' }));
    const member = await recordedScopeMember(
      { identityAccessRecord: { findFirst } } as never,
      'runtime',
      'scope',
      'ada'
    );
    expect(member).toBe(true);
    expect(findFirst).toHaveBeenCalledOnce();
    const where = findFirst.mock.calls[0]?.[0].where;
    expect(where).toMatchObject({
      runtimeBindingId: 'runtime',
      scopeId: 'scope',
      identityId: 'ada',
      active: true,
      group: { is: { runtimeBindingId: 'runtime', enrollmentStatus: 'ENROLLED' } }
    });
    expect(JSON.stringify(where)).not.toContain('snapshot');
  });
});
