import { EnrollmentStatus, KnownAccessPlane, KnownAccessSourceKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { AccountManager, normalizeAccessPlane, normalizeKnownType } from '../src/platform/governance/accounts/accountManager';
import { MockTransportAdapter } from './support/transportTypes';

describe('account manager command parsing', () => {
  it('normalizes known-type filters', () => {
    expect(normalizeKnownType('bot-admin')).toBe('bot_admin');
    expect(normalizeKnownType('bot_group')).toBe('bot_group');
    expect(normalizeKnownType('unknown')).toBeNull();
  });

  it('normalizes access-plane filters', () => {
    expect(normalizeAccessPlane('group-admin')).toBe('group_admin');
    expect(normalizeAccessPlane('group_member')).toBe('group_member');
    expect(normalizeAccessPlane('bot-contact')).toBeNull();
  });

  it('omits group chat identities from known account inventory', async () => {
    const runtimeBindingId = 'runtime-1';
    const whatsAppAccountId = 'bot-1';
    const groupWid = '120363408037641721@g.us';
    const memberWid = '351911111111@c.us';
    const db = knownAccountInventoryDb({ runtimeBindingId, groupWid, memberWid });
    const manager = new AccountManager(db as never, whatsAppAccountId, runtimeBindingId);
    const transport = new MockTransportAdapter('bot@c.us', [], [{ wid: memberWid, displayName: 'Alice Member' }]);

    const inventory = await manager.listKnownAccountInventory(transport);

    expect(inventory.rows).toHaveLength(1);
    expect(inventory.rows[0]).toMatchObject({
      displayName: 'Alice Member',
      wid: memberWid,
      knownType: 'bot_group',
      accessPlane: 'group_member'
    });
    expect(inventory.rows.map((row) => row.wid)).not.toContain(groupWid);
  });

  it('lists the same people without rewriting the contact cache when asked not to refresh', async () => {
    const runtimeBindingId = 'runtime-1';
    const groupWid = '120363408037641721@g.us';
    const memberWid = '351911111111@c.us';
    const db = knownAccountInventoryDb({ runtimeBindingId, groupWid, memberWid });
    const manager = new AccountManager(db as never, 'bot-1', runtimeBindingId);
    const transport = new MockTransportAdapter('bot@c.us', [], [{ wid: memberWid, displayName: 'Alice Member' }]);
    const refresh = vi.spyOn((manager as unknown as { contacts: { refresh: (...args: unknown[]) => Promise<number> } }).contacts, 'refresh');

    const inventory = await manager.listKnownAccountInventory(transport, { refreshContacts: false, concurrency: 3 });

    expect(refresh).not.toHaveBeenCalled();
    expect(inventory.rows.map((row) => row.wid)).toEqual([memberWid]);
  });
});

function knownAccountInventoryDb(input: { runtimeBindingId: string; groupWid: string; memberWid: string }) {
  const now = new Date('2026-07-07T00:00:00.000Z');
  const group = {
    id: 'group-1',
    chatId: input.groupWid,
    displayName: 'Actual Group',
    enrollmentStatus: EnrollmentStatus.ENROLLED,
    participantsSyncedAt: null,
    participantSyncStatus: null,
    participantSyncError: null,
    chatProfiles: [{ botProfile: { id: 'scope-1', name: 'Scope One' } }]
  };
  const identities = [
    { id: 'identity-group', wid: input.groupWid, displayName: 'Actual Group', firstSeenAt: now, lastSeenAt: now },
    { id: 'identity-member', wid: input.memberWid, displayName: null, firstSeenAt: now, lastSeenAt: now }
  ];
  const accessRecords = [
    {
      id: 'access-group',
      runtimeBindingId: input.runtimeBindingId,
      identityId: 'identity-group',
      plane: KnownAccessPlane.GROUP_MEMBER,
      sourceKind: KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
      groupId: group.id,
      scopeId: 'scope-1',
      active: true,
      lastSeenAt: now
    },
    {
      id: 'access-member',
      runtimeBindingId: input.runtimeBindingId,
      identityId: 'identity-member',
      plane: KnownAccessPlane.GROUP_MEMBER,
      sourceKind: KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
      groupId: group.id,
      scopeId: 'scope-1',
      active: true,
      lastSeenAt: now
    }
  ];
  const identityById = (id: string) => identities.find((identity) => identity.id === id) ?? null;
  const identityByWid = (wid: string) => identities.find((identity) => identity.wid === wid) ?? null;
  const withIdentityRelations = (identity: (typeof identities)[number] | null, include: Record<string, unknown> | undefined) => identity
    ? {
        ...identity,
        ...(include?.aliases ? { aliases: [] } : {}),
        ...(include?.subowners ? { subowners: [] } : {})
      }
    : null;
  const recordMatches = (record: (typeof accessRecords)[number], where: Record<string, any> = {}): boolean => {
    if (where.runtimeBindingId && record.runtimeBindingId !== where.runtimeBindingId) return false;
    if (where.identityId && record.identityId !== where.identityId) return false;
    if (where.active !== undefined && record.active !== where.active) return false;
    if (where.plane && !matchesField(record.plane, where.plane)) return false;
    if (where.sourceKind && !matchesField(record.sourceKind, where.sourceKind)) return false;
    if (Array.isArray(where.OR) && !where.OR.some((clause) => recordMatches(record, clause))) return false;
    return true;
  };
  const decorateRecord = (record: (typeof accessRecords)[number], include: Record<string, unknown> | undefined) => ({
    ...record,
    ...(include?.identity ? { identity: identityById(record.identityId) } : {}),
    ...(include?.group ? { group } : {})
  });

  const db = {
    groupRegistry: {
      findMany: vi.fn(async () => [group])
    },
    role: {
      findMany: vi.fn(async () => [])
    },
    whatsAppSession: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null)
    },
    subowner: {
      findMany: vi.fn(async () => [])
    },
    identityAccessRecord: {
      findMany: vi.fn(async (args: { where?: Record<string, any>; include?: Record<string, unknown>; select?: Record<string, unknown> } = {}) =>
        accessRecords.filter((record) => recordMatches(record, args.where)).map((record) => decorateRecord(record, args.include ?? args.select))
      ),
      findFirst: vi.fn(async (args: { where?: Record<string, any> } = {}) =>
        accessRecords.find((record) => recordMatches(record, args.where)) ?? null
      )
    },
    permissionOverride: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null)
    },
    roleAssignment: {
      findMany: vi.fn(async () => [])
    },
    waIdentity: {
      findMany: vi.fn(async (args: { where?: { wid?: { in?: string[] } | string } } = {}) => {
        const filter = args.where?.wid;
        const wids = typeof filter === 'string' ? [filter] : filter?.in;
        return identities.filter((identity) => !wids || wids.includes(identity.wid)).map((identity) => ({ id: identity.id }));
      }),
      findUnique: vi.fn(async (args: { where: { id?: string; wid?: string }; include?: Record<string, unknown>; select?: Record<string, unknown> }) => {
        const identity = args.where.id ? identityById(args.where.id) : args.where.wid ? identityByWid(args.where.wid) : null;
        if (args.select?.displayName) {
          return identity ? { displayName: identity.displayName } : null;
        }
        return withIdentityRelations(identity, args.include);
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'alias-1', ...data })),
      update: vi.fn(async () => ({}))
    },
    $executeRaw: vi.fn(async () => 1)
  };
  return Object.assign(db, {
    $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
  });
}

function matchesField(value: unknown, filter: unknown): boolean {
  if (filter && typeof filter === 'object' && 'in' in filter && Array.isArray((filter as { in: unknown[] }).in)) {
    return (filter as { in: unknown[] }).in.includes(value);
  }
  return value === filter;
}
