import { describe, expect, it, vi } from 'vitest';
import { recordedUnitMember, recordedUnitMemberIds } from '../src/platform/chatArchive/recordedUnitMembers';

describe('recorded archive scope members', () => {
  it('reads stored group membership and does not ask WhatsApp', async () => {
    const findMany = vi.fn(async (_query: { where: unknown }) => [{ identityId: 'bea' }, { identityId: 'ada' }, { identityId: 'ada' }]);
    const ids = await recordedUnitMemberIds({ identityAccessRecord: { findMany } } as never, 'runtime', 'scope');
    expect(ids).toEqual(['ada', 'bea']);
    expect(findMany).toHaveBeenCalledOnce();
    const where = findMany.mock.calls[0]?.[0].where;
    expect(where).toMatchObject({
      runtimeBindingId: 'runtime',
      unitId: 'scope',
      active: true,
      group: { is: { runtimeBindingId: 'runtime', enrollmentStatus: 'ENROLLED' } }
    });
    expect(JSON.stringify(where)).not.toContain('snapshot');
  });

  it('checks one recorded identity and does not ask WhatsApp', async () => {
    const findFirst = vi.fn(async (_query: { where: unknown }) => ({ identityId: 'ada' }));
    const member = await recordedUnitMember(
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
      unitId: 'scope',
      identityId: 'ada',
      active: true,
      group: { is: { runtimeBindingId: 'runtime', enrollmentStatus: 'ENROLLED' } }
    });
    expect(JSON.stringify(where)).not.toContain('snapshot');
  });
});
