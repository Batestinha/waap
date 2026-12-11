import { EnrollmentStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveAccessService } from '../src/platform/chatArchive';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('ChatArchiveAccessService', () => {
  it('allows bot admins to read every archived chat', async () => {
    const db = accessDbHarness();
    const service = accessService(db);

    await expect(service.readableChatsForActor('admin@c.us')).resolves.toEqual({
      kind: 'all',
      reason: 'bot-admin'
    });
  });

  it('allows current community members to read child group archives by default', async () => {
    const db = accessDbHarness({
      memberships: [membership('community@g.us')],
      communityChildren: [{ chatId: 'child@g.us' }, { chatId: 'retired-child@g.us' }]
    });
    const service = accessService(db);

    await expect(service.readableChatsForActor('member@c.us')).resolves.toEqual({
      kind: 'some',
      chatIds: ['child@g.us', 'community@g.us', 'retired-child@g.us']
    });
    expect(db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        enrollmentStatus: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.LEFT] }
      })
    }));
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ identityId: 'identity-member' })
    }));
  });

  it('hides hidden community children unless exact membership is freshly synchronized', async () => {
    const fresh = new Date();
    const hiddenChild = {
      chatId: 'hidden@g.us', parentChatId: 'community@g.us', isHidden: true,
      participantsSyncedAt: fresh, participantSyncStatus: 'success'
    };
    const nonMember = accessService(accessDbHarness({
      memberships: [membership('community@g.us')],
      communityChildren: [hiddenChild]
    }));
    await expect(nonMember.readableChatsForActor('member@c.us')).resolves.toEqual({
      kind: 'some', chatIds: ['community@g.us']
    });

    const member = accessService(accessDbHarness({
      memberships: [
        membership('community@g.us'),
        membership('hidden@g.us', [], {
          linkedParentChatId: 'community@g.us', isHidden: true,
          participantsSyncedAt: fresh, participantSyncStatus: 'success'
        })
      ],
      communityChildren: [hiddenChild]
    }));
    await expect(member.readableChatsForActor('member@c.us')).resolves.toEqual({
      kind: 'some', chatIds: ['community@g.us', 'hidden@g.us']
    });
  });

  it('can disable community child archive access without removing direct access', async () => {
    const db = accessDbHarness({
      memberships: [membership('community@g.us')],
      communityChildren: [{ chatId: 'child@g.us' }]
    });
    const service = accessService(db);

    await expect(service.readableChatsForActor('member@c.us', { communityMemberAccess: false })).resolves.toEqual({
      kind: 'some',
      chatIds: ['community@g.us']
    });
    expect(db.groupRegistry.findMany).not.toHaveBeenCalled();
  });

  it('allows community child access for opted-in scopes when global member access is off', async () => {
    const db = accessDbHarness({
      memberships: [
        membership('community@g.us', ['scope-community']),
        membership('other-community@g.us', ['scope-other'])
      ],
      communityChildren: [
        { chatId: 'child@g.us', parentChatId: 'community@g.us' },
        { chatId: 'other-child@g.us', parentChatId: 'other-community@g.us' }
      ]
    });
    const service = accessService(db);

    await expect(service.readableChatsForActor('member@c.us', {
      communityMemberAccess: false,
      scopePolicies: {
        'scope-community': { communityMemberAccess: true }
      }
    })).resolves.toEqual({
      kind: 'some',
      chatIds: ['child@g.us', 'community@g.us', 'other-community@g.us']
    });
    expect(db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        communityMetadata: {
          is: {
            linkedParentChatId: { in: ['community@g.us'] }
          }
        }
      })
    }));
  });

  it('fails closed before authorization queries when the authoritative identity is unavailable', async () => {
    const db = accessDbHarness({ memberships: [membership('community@g.us')] });
    const service = new ChatArchiveAccessService(db as never, 'bot-a', 'bot-a', {
      resolveStableIdentity: vi.fn(async () => {
        throw new Error('identity unavailable');
      })
    });

    await expect(service.readableChatsForActor('unknown@lid')).resolves.toEqual({
      kind: 'some',
      chatIds: []
    });
    expect(db.identityAccessRecord.findMany).not.toHaveBeenCalled();
    expect(db.groupRegistry.findMany).not.toHaveBeenCalled();
  });

  it('keeps a suspended member reading the groups held when the suspension started', async () => {
    const db = accessDbHarness({
      memberships: [],
      registry: [{ id: 'group-hidden', chatId: 'hidden@g.us' }, { id: 'group-main', chatId: 'main@g.us' }]
    });
    const service = accessService(db, [{ scopeId: 'scope-a', standing: 'suspended', retainedGroupIds: ['group-hidden', 'group-main'] }]);

    await expect(service.readableChatsForActor('member@c.us')).resolves.toEqual({
      kind: 'some', chatIds: ['hidden@g.us', 'main@g.us']
    });
  });

  it('limits an active suspension to retained chats even if a wider membership still exists', async () => {
    const db = accessDbHarness({ memberships: [membership('wide@g.us'), membership('outside@g.us')],
      registry: [{ id: 'retained', chatId: 'held@g.us' }],
      scopeLinks: [{ scopeId: 'scope-a', groupId: 'retained', chatId: 'held@g.us' }, { scopeId: 'scope-a', groupId: 'wide', chatId: 'wide@g.us' }] });
    const service = accessService(db, [{ scopeId: 'scope-a', standing: 'suspended', retainedGroupIds: ['retained'] }]);
    await expect(service.readableChatsForActor('member@c.us')).resolves.toEqual({ kind: 'some', chatIds: ['held@g.us', 'outside@g.us'] });
  });

  it('hides every chat of a scope from an expelled member, including groups the bot has left', async () => {
    const db = accessDbHarness({
      memberships: [membership('left-event@g.us'), membership('other-scope@g.us')],
      scopeLinks: [{ scopeId: 'scope-a', chatId: 'left-event@g.us' }]
    });
    const service = accessService(db, [{ scopeId: 'scope-a', standing: 'expelled', retainedGroupIds: [] }]);

    await expect(service.readableChatsForActor('member@c.us')).resolves.toEqual({
      kind: 'some', chatIds: ['other-scope@g.us']
    });
  });

  it('returns human-readable scopes for the chats the caller can read', async () => {
    const db = accessDbHarness({
      memberships: [membership('alpha@g.us'), membership('beta@g.us')],
      scopedGroups: [
        scopedGroup('alpha@g.us', [['scope-a', 'Alpha']]),
        scopedGroup('beta@g.us', [['scope-a', 'Alpha']])
      ]
    });
    const service = accessService(db);

    await expect(service.readableScopesForActor('member@c.us')).resolves.toEqual([
      { scopeId: 'scope-a', scopeName: 'Alpha', chatIds: ['alpha@g.us', 'beta@g.us'] },
    ]);
  });
});

function accessService(
  db: ReturnType<typeof accessDbHarness>,
  standings: Array<{ scopeId: string; standing: 'suspended' | 'expelled'; retainedGroupIds: string[] }> = []
): ChatArchiveAccessService {
  return new ChatArchiveAccessService(db as never, 'bot-a', 'bot-a', new IdentityAddressTestDouble([
    { wid: 'admin@c.us', identityId: 'identity-admin' },
    { wid: 'member@c.us', identityId: 'identity-member' }
  ]), {
    // What a moderation plugin records through access.restrict: a suspension keeps the groups held
    // when it started, an expulsion keeps nothing of the scope.
    confinementsFor: async () => standings.map((standing) => ({
      scopeId: standing.scopeId,
      scopeIds: [standing.scopeId],
      identityId: 'identity-member',
      allowedGroupIds: standing.standing === 'suspended' ? [...standing.retainedGroupIds] : [],
      pluginId: 'test.moderation',
      ref: 'case'
    }))
  });
}

function accessDbHarness(input: {
  memberships?: unknown[] | undefined;
  communityChildren?: Array<{
    chatId: string;
    parentChatId?: string;
    isHidden?: boolean;
    visibilityObservedAt?: Date;
    participantsSyncedAt?: Date;
    participantSyncStatus?: string;
  }> | undefined;
  scopedGroups?: Array<ReturnType<typeof scopedGroup>> | undefined;
  registry?: Array<{ id: string; chatId: string }> | undefined;
  scopeLinks?: Array<{ scopeId: string; chatId: string; groupId?: string }> | undefined;
} = {}) {
  const identities = new Map([
    ['admin@c.us', { id: 'identity-admin', wid: 'admin@c.us' }],
    ['member@c.us', { id: 'identity-member', wid: 'member@c.us' }]
  ]);
  return {
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
        if (where.wid) return identities.get(where.wid) ?? null;
        const identity = [...identities.values()].find((candidate) => candidate.id === where.id);
        if (!identity) return null;
        return {
          ...identity,
          aliases: [],
          subowners: identity.id === 'identity-admin' ? [{ status: 'ACTIVE' }] : []
        };
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null)
    },
    whatsAppSession: {
      findFirst: vi.fn(async () => null)
    },
    roleAssignment: {
      findMany: vi.fn(async () => [])
    },
    permissionOverride: {
      findFirst: vi.fn(async () => null)
    },
    identityAccessRecord: {
      findMany: vi.fn(async (args: { include?: unknown }) => args.include ? input.memberships ?? [] : [])
    },
    groupRegistry: {
      findMany: vi.fn(async (args: {
        where?: {
          chatId?: { in?: string[] };
          communityMetadata?: { is?: { linkedParentChatId?: { in?: string[] } } };
        };
        select?: { chatProfiles?: unknown };
      }) => {
        const ids = (args.where as { id?: { in?: string[] } } | undefined)?.id?.in;
        if (ids) {
          return (input.registry ?? []).filter((group) => ids.includes(group.id)).map((group) => ({ id: group.id, chatId: group.chatId }));
        }
        if (args.select?.chatProfiles || args.where?.chatId?.in) {
          const readableChatIds = args.where?.chatId?.in;
          return (input.scopedGroups ?? []).filter((group) =>
            !readableChatIds || readableChatIds.includes(group.chatId));
        }
        const parentChatIds = args.where?.communityMetadata?.is?.linkedParentChatId?.in;
        return (input.communityChildren ?? [])
          .filter((child) => !parentChatIds || !child.parentChatId || parentChatIds.includes(child.parentChatId))
          .map((child) => ({
            chatId: child.chatId,
            participantsSyncedAt: child.participantsSyncedAt ?? new Date(),
            participantSyncStatus: child.participantSyncStatus ?? 'success',
            communityMetadata: {
              linkedParentChatId: child.parentChatId ?? 'community@g.us',
              isHidden: child.isHidden ?? false,
              visibilityObservedAt: child.visibilityObservedAt ?? new Date()
            }
          }));
      })
    },
    unitChat: {
      findMany: vi.fn(async (args: { where: { unitId?: { in: string[] }; chatId?: { in: string[] } } }) => {
        if (args.where.unitId) return (input.scopeLinks ?? []).filter(link => args.where.unitId!.in.includes(link.scopeId))
          .map(link => ({ unitId: link.scopeId, chatId: link.chatId }));
        return (input.scopedGroups ?? []).filter(group => args.where.chatId?.in.includes(group.chatId))
          .flatMap(group => group.chatProfiles.map(link => ({ chatId: group.chatId, unit: link.botProfile })));
      })
    }
  };
}

function scopedGroup(chatId: string, scopes: Array<[scopeId: string, scopeName: string]>) {
  return {
    chatId,
    chatProfiles: scopes.map(([scopeId, scopeName]) => ({
      botProfile: { id: scopeId, name: scopeName }
    }))
  };
}

function membership(chatId: string, scopeIds: string[] = [], evidence?: {
  linkedParentChatId?: string;
  isHidden?: boolean;
  visibilityObservedAt?: Date;
  participantsSyncedAt?: Date;
  participantSyncStatus?: string;
}) {
  return {
    id: `access-${chatId}`,
    group: {
      id: `group-${chatId}`,
      chatId,
      whatsAppAccountId: 'bot-a',
      participantsSyncedAt: evidence?.participantsSyncedAt ?? null,
      participantSyncStatus: evidence?.participantSyncStatus ?? null,
      communityMetadata: evidence ? {
        linkedParentChatId: evidence.linkedParentChatId ?? null,
        isHidden: evidence.isHidden ?? null,
        visibilityObservedAt: evidence.visibilityObservedAt ?? new Date()
      } : null,
      chatProfiles: scopeIds.map((scopeId) => ({ botProfileId: scopeId }))
    }
  };
}
