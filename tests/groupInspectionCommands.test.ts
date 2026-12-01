import { EnrollmentStatus, ManagementMode, ScopeKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
import {
  GroupManager,
  type GroupInspectionSummary,
  type GroupListResult
} from '../src/platform/governance/groups/groupManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import type { TranslateFn } from '../src/platform/i18n';
import type { TopologyCoverageProvider } from '../src/platform/governance/groups/topologyCoverage';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

const GROUP_CHAT_ID = '120363427548927966@g.us';
const COVERAGE_PLUGIN = 'vendor.coverage';

/** A coverage plugin that answers like a plain inheritance rule: every root scope, enroll, copy the root's mode. */
function inheritingCoverage(): TopologyCoverageProvider {
  return {
    decide: vi.fn(async ({ root }) => ({
      kind: 'decided' as const,
      pluginId: COVERAGE_PLUGIN,
      decision: { scopeIds: root.attachedScopes.map((scope) => scope.id), enroll: true, managementMode: 'inherit-root' as const }
    })),
    readPolicy: vi.fn(async () => ({ enabled: true, authorized: true, pluginId: COVERAGE_PLUGIN })),
    changePolicy: vi.fn(async ({ enabled }) => ({ enabled, authorized: enabled, pluginId: COVERAGE_PLUGIN }))
  };
}

describe('group inspection commands', () => {
  it('registers visible bot-admin help entries only for eligible callers', () => {
    const router = new CommandRouter();
    registerGroupCommands(router, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, testTranslator()).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, testTranslator()).join('\n');

    expect(adminHelp).toContain('/gm list [status|scopeId] - List groups.');
    expect(adminHelp).toContain('/gm status [chatId] - Show group status.');
    expect(adminHelp).toContain('/gm ignored - List ignored groups.');
    expect(contactHelp).not.toContain('/gm list');
    expect(contactHelp).not.toContain('/gm status');
    expect(contactHelp).not.toContain('/gm ignored');
  });

  it('does not execute inspection handlers when central authorization denies access', async () => {
    const listGroups = vi.fn(async (): Promise<GroupListResult> => ({ ok: true, groups: [] }));
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' }),
      enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
    } as never);
    registerGroupCommands(router, { listGroups } as unknown as GroupManager);

    await expect(route(router, '/gm list', privateMessage())).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(listGroups).not.toHaveBeenCalled();
  });

  it('deletes vanished WhatsApp groups from the management registry', async () => {
    const group = {
      id: 'group-1',
      chatId: GROUP_CHAT_ID,
      displayName: 'Deleted Group',
      enrollmentStatus: EnrollmentStatus.ENROLLED,
      managementMode: ManagementMode.MANAGE,
      scopes: [{ scopeId: 'scope-1' }]
    };
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => group),
        delete: vi.fn(async () => group)
      },
      groupDiscoverySuppression: {
        upsert: vi.fn(async () => ({}))
      }
    };
    const audit = { record: vi.fn(async () => undefined) };
    const manager = new GroupManager(db as never, audit, 'test-bot', 'test-runtime');

    await expect(manager.deleteFromManagement(GROUP_CHAT_ID, 'absent from live discovery')).resolves.toBe(true);

    expect(db.groupRegistry.findUnique).toHaveBeenCalledWith({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-runtime', chatId: GROUP_CHAT_ID } },
      select: expect.any(Object)
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      groupId: 'group-1',
      action: 'group.deletedFromManagement',
      targetJson: expect.objectContaining({
        runtimeBindingId: 'test-runtime',
        chatId: GROUP_CHAT_ID,
        previousStatus: EnrollmentStatus.ENROLLED,
        previousManagementMode: ManagementMode.MANAGE,
        previousScopeIds: ['scope-1'],
        reason: 'absent from live discovery'
      })
    }));
    expect(db.groupDiscoverySuppression.upsert).toHaveBeenCalledWith({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: 'test-runtime',
          chatId: GROUP_CHAT_ID
        }
      },
      create: {
        runtimeBindingId: 'test-runtime',
        chatId: GROUP_CHAT_ID,
        displayName: 'Deleted Group',
        reason: 'absent from live discovery'
      },
      update: {
        displayName: 'Deleted Group',
        reason: 'absent from live discovery'
      }
    });
    expect(db.groupRegistry.delete).toHaveBeenCalledWith({ where: { id: 'group-1' } });
  });

  it('lists groups, passes filters, handles unknown filters, and truncates output', async () => {
    const listGroups = vi.fn(async (): Promise<GroupListResult> => ({
      ok: true,
      groups: [
        groupSummary({
          displayName: 'Ops Group',
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          managementMode: ManagementMode.MANAGE,
          scopes: [{ id: 'scope-1', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE, directlyAttached: true }]
        })
      ]
    }));
    const router = groupRouter({ listGroups });

    await expect(route(router, '/gm list', privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Ops Group (120363427548927966@g.us) status=ENROLLED managed=yes ignored=no mode=MANAGE community=unknown scopes=Ops(scope-1, kind=GROUP_BUNDLE) updated=2026-06-10T01:00:00.000Z'
      }
    });
    expect(listGroups).toHaveBeenLastCalledWith(undefined);

    await route(router, '/gm list enrolled', privateMessage());
    expect(listGroups).toHaveBeenLastCalledWith('enrolled');

    await route(router, '/gm list scope-1', privateMessage());
    expect(listGroups).toHaveBeenLastCalledWith('scope-1');

    listGroups.mockResolvedValueOnce({ ok: false, filter: 'missing', statuses: ['DISCOVERED', 'ENROLLED', 'IGNORED', 'LEFT'] });
    await expect(route(router, '/gm list missing', privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Unknown group filter: missing. Use one of DISCOVERED|ENROLLED|IGNORED|LEFT or an existing scopeId.'
      }
    });

    listGroups.mockResolvedValueOnce({ ok: true, groups: [] });
    await expect(route(router, '/gm list', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'No known groups found.' }
    });

    listGroups.mockResolvedValueOnce({
      ok: true,
      groups: Array.from({ length: 81 }, (_, index) =>
        groupSummary({
          chatId: `120363427548927${index.toString().padStart(3, '0')}@g.us`,
          displayName: `Group ${index.toString().padStart(3, '0')}`
        })
      )
    });
    const result = await route(router, '/gm list', privateMessage());
    if (result.response?.kind !== 'text' || typeof result.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(result.response.text).toContain('Output truncated after 80 line(s).');
    expect(result.response.text.split('\n')).toHaveLength(81);
  });

  it('shows current group status, explicit status, private usage, and not-found responses', async () => {
    const getGroupStatus = vi.fn(async (chatId: string) =>
      chatId === GROUP_CHAT_ID
        ? groupSummary({
            displayName: 'Ops Group',
            enrollmentStatus: EnrollmentStatus.ENROLLED,
            managementMode: ManagementMode.ASSIST,
            scopes: [
              { id: 'scope-child', name: 'Team', kind: ScopeKind.SINGLE_GROUP, parentScopeId: 'scope-parent', parentName: 'Ops', directlyAttached: true }
            ],
            latestCapability: {
              botIsMember: true,
              botIsAdmin: false,
              botIsSuperAdmin: false,
              checkedAt: new Date('2026-06-10T02:00:00.000Z')
            },
            communityMetadata: {
              linkedParentChatId: '120363111111111111@g.us',
              isCommunity: false,
              isCommunityAnnounce: true,
              metadataSource: 'chat.groupMetadata',
              observedAt: new Date('2026-06-10T03:00:00.000Z')
            }
          })
        : null
    );
    const router = groupRouter({ getGroupStatus });

    await expect(route(router, '/gm status', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /gm status chatId' }
    });

    await expect(route(router, '/gm status', groupMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          'chatId=120363427548927966@g.us',
          'name=Ops Group',
          'status=ENROLLED',
          'managed=yes',
          'ignored=no',
          'mode=ASSIST',
          'community=parent=120363111111111111@g.us,isCommunity=false,announce=true,source=chat.groupMetadata,observed=2026-06-10T03:00:00.000Z',
          'scopes=Team(scope-child, kind=SINGLE_GROUP parent=Ops(scope-parent))',
          'createdAt=2026-06-10T00:00:00.000Z',
          'updatedAt=2026-06-10T01:00:00.000Z',
          'botLastKnown=member=true admin=false checkedAt=2026-06-10T02:00:00.000Z'
        ].join('\n')
      }
    });
    expect(getGroupStatus).toHaveBeenLastCalledWith(GROUP_CHAT_ID);

    await route(router, `/gm status ${GROUP_CHAT_ID}`, privateMessage());
    expect(getGroupStatus).toHaveBeenLastCalledWith(GROUP_CHAT_ID);

    await expect(route(router, '/gm status 120363000000000000@g.us', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Group not found: 120363000000000000@g.us' }
    });
  });

  it('lists ignored groups and reports when none exist', async () => {
    const listIgnoredGroups = vi.fn(async () => [
      groupSummary({
        displayName: 'Ignored Group',
        enrollmentStatus: EnrollmentStatus.IGNORED,
        managementMode: ManagementMode.OBSERVE,
        scopes: []
      })
    ]);
    const router = groupRouter({ listIgnoredGroups });

    await expect(route(router, '/gm ignored', privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Ignored Group (120363427548927966@g.us) status=IGNORED managed=no ignored=yes mode=OBSERVE community=unknown scopes=none updated=2026-06-10T01:00:00.000Z ignoredReason=not stored'
      }
    });

    listIgnoredGroups.mockResolvedValueOnce([]);
    await expect(route(router, '/gm ignored', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'No ignored groups found.' }
    });
  });

  it('shows and mutates community inheritance policy', async () => {
    const getCommunityInheritancePolicy = vi.fn(async () => ({
      kind: 'ok' as const,
      policy: {
        communityChatId: GROUP_CHAT_ID,
        communityName: 'Ops Community',
        enabled: true,
        inheritedScopes: [{ id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE }],
        updatedAt: new Date('2026-06-10T04:00:00.000Z')
      }
    }));
    const setCommunityInheritanceEnabled = vi.fn(async () => ({
      kind: 'updated' as const,
      policy: {
        communityChatId: GROUP_CHAT_ID,
        communityName: 'Ops Community',
        enabled: false,
        inheritedScopes: [{ id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE }],
        updatedAt: new Date('2026-06-10T05:00:00.000Z')
      }
    }));
    const router = groupRouter({
      getCommunityInheritancePolicy,
      setCommunityInheritanceEnabled
    });

    await expect(route(router, `/gm community-policy ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'community=Ops Community(120363427548927966@g.us) inheritance=on scopes=Ops(scope-community) updated=2026-06-10T04:00:00.000Z'
      }
    });

    await expect(route(router, `/gm community-inherit ${GROUP_CHAT_ID} off`, privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Updated community inheritance policy: community=Ops Community(120363427548927966@g.us) inheritance=off scopes=Ops(scope-community) updated=2026-06-10T05:00:00.000Z'
      }
    });
    expect(setCommunityInheritanceEnabled).toHaveBeenLastCalledWith(GROUP_CHAT_ID, false, 'admin@c.us', expect.any(MockTransportAdapter));

  });

  it('validates community inheritance command inputs and mutation failures', async () => {
    const router = groupRouter({
      getCommunityInheritancePolicy: vi.fn(async () => ({ kind: 'not-found' as const, chatId: GROUP_CHAT_ID })),
      setCommunityInheritanceEnabled: vi.fn()
    });

    await expect(route(router, '/gm community-policy', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /gm community-policy chatId' }
    });
    await expect(route(router, `/gm community-inherit ${GROUP_CHAT_ID} maybe`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /gm community-inherit chatId on|off' }
    });
  });

  it('disables community inheritance by removing inherited-only links and preserving direct links', async () => {
    const observedAt = new Date('2026-06-10T04:00:00.000Z');
    const actorIdentity = persistedIdentity('actor-1', 'admin@c.us', observedAt);
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const deleteMany = vi.fn(async () => ({ count: 2 }));
    const db = {
      $executeRaw: vi.fn(async () => 1),
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { id?: string; wid?: string } }) =>
          where.id === actorIdentity.id || where.wid === actorIdentity.wid ? actorIdentity : null
        ),
        findFirst: vi.fn(async () => null),
        create: vi.fn(),
        update: vi.fn(async () => actorIdentity)
      },
      waIdentityAlias: {
        findUnique: vi.fn(async ({ where }: { where: { wid: string } }) =>
          where.wid === actorIdentity.wid
            ? { id: 'actor-alias-1', identityId: actorIdentity.id, wid: actorIdentity.wid }
            : null
        ),
        findFirst: vi.fn(async () => null),
        upsert: vi.fn(async () => ({})),
        create: vi.fn(async () => ({})),
        update: vi.fn(async () => ({}))
      },
      groupRegistry: {
        findUnique: vi.fn(async () => ({
          id: 'community-group',
          chatId: GROUP_CHAT_ID,
          displayName: 'Ops Community'
        }))
      },
      scopeGroup: {
        updateMany,
        deleteMany,
        findMany: vi.fn(async () => [])
      }
    };
    Object.assign(db, {
      $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
    });
    const changePolicy = vi.fn(async () => ({ enabled: false, authorized: false, pluginId: 'vendor.coverage', updatedAt: observedAt }));
    const manager = new GroupManager(db as never, { record: vi.fn(async () => undefined) } as never, 'test-bot', 'test-bot', {
      topologyCoverage: { decide: vi.fn(), readPolicy: vi.fn(), changePolicy }
    });

    await expect(manager.setCommunityInheritanceEnabled(GROUP_CHAT_ID, false, 'admin@c.us')).resolves.toMatchObject({
      kind: 'updated',
      policy: {
        enabled: false,
        inheritedScopes: []
      }
    });

    expect(changePolicy).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, actorIdentityId: actorIdentity.id }));
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        inheritedFromCommunityGroupId: 'community-group',
        directlyAttached: true
      },
      data: {
        inheritedFromCommunityGroupId: null,
        derivedByPluginId: null,
        derivedAt: null
      }
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        inheritedFromCommunityGroupId: 'community-group',
        directlyAttached: false
      }
    });
  });

  it('promotes inherited coverage to direct and removes only the direct source when detached', async () => {
    const upsert = vi.fn(async () => ({}));
    const update = vi.fn(async () => ({}));
    const remove = vi.fn(async () => ({}));
    const db = {
      scope: {
        findFirst: vi.fn(async () => ({ id: 'scope-community' }))
      },
      groupRegistry: {
        upsert: vi.fn(async () => ({
          id: 'child-group',
          chatId: GROUP_CHAT_ID,
          topologyCoverageGrants: []
        })),
        findUnique: vi.fn(async () => ({
          id: 'child-group',
          chatId: GROUP_CHAT_ID,
          topologyCoverageGrants: []
        }))
      },
      scopeGroup: {
        upsert,
        findFirst: vi.fn(async () => ({
          id: 'scope-link',
          directlyAttached: true,
          inheritedFromCommunityGroupId: 'community-group'
        })),
        update,
        delete: remove
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await manager.attach('scope-community', GROUP_CHAT_ID);
    await expect(manager.detach('scope-community', GROUP_CHAT_ID)).resolves.toBe(1);

    expect(upsert).toHaveBeenCalledWith({
      where: { scopeId_groupId: { scopeId: 'scope-community', groupId: 'child-group' } },
      create: { scopeId: 'scope-community', groupId: 'child-group', directlyAttached: true },
      update: { directlyAttached: true }
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'scope-link' },
      data: { directlyAttached: false }
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('removes inherited-only child coverage when a scope is detached from its community', async () => {
    const communityChatId = '120363111111111111@g.us';
    const observedAt = new Date('2026-06-10T04:00:00.000Z');
    const remove = vi.fn(async () => ({}));
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async ({ where }: {
          where: {
            id?: string;
            runtimeBindingId_chatId?: { chatId: string };
          };
        }) => {
          if (where.id === 'child-group') {
            return {
              id: 'child-group',
              chatId: GROUP_CHAT_ID,
              displayName: 'Child Group',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Ops Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              topologyCoverageGrants: [{ id: 'grant-1' }],
              scopes: []
            };
          }
          return null;
        }),
        findMany: vi.fn(async () => [{
          id: 'child-group',
          chatId: GROUP_CHAT_ID,
          communityMetadata: {
            linkedParentChatId: communityChatId,
            isCommunity: false,
            isCommunityAnnounce: false,
            metadataSource: 'chat.groupMetadata',
            observedAt
          }
        }])
      },
      scopeGroup: {
        findFirst: vi.fn(async () => ({
          id: 'community-scope-link',
          directlyAttached: true,
          inheritedFromCommunityGroupId: null
        })),
        findMany: vi.fn(async () => [{
          id: 'child-scope-link',
          scopeId: 'scope-community',
          directlyAttached: false,
          inheritedFromCommunityGroupId: 'community-group'
        }]),
        delete: remove,
        update: vi.fn(async () => ({}))
      }
    };
    const audit = { record: vi.fn(async () => undefined) };
    const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', { topologyCoverage: inheritingCoverage() });

    await expect(manager.detach('scope-community', communityChatId)).resolves.toBe(1);

    expect(remove).toHaveBeenNthCalledWith(1, { where: { id: 'community-scope-link' } });
    expect(remove).toHaveBeenNthCalledWith(2, { where: { id: 'child-scope-link' } });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'group.community.inheritance_withdrawn' }));
  });

  it('resolves persisted list filters and sorts groups deterministically', async () => {
    const findMany = vi.fn(async () => [
      groupRecord({ displayName: 'Zulu Group', chatId: '120363000000000002@g.us', enrollmentStatus: EnrollmentStatus.ENROLLED }),
      groupRecord({ displayName: 'Alpha Group', chatId: '120363000000000001@g.us', enrollmentStatus: EnrollmentStatus.DISCOVERED })
    ]);
    const db = {
      scope: {
        findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId?: string } }) =>
          where.id === 'scope-1' ? { id: 'scope-1' } : null
        ),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'scope-1' ? { id: 'scope-1' } : null
        )
      },
      groupRegistry: {
        findMany,
        findUnique: vi.fn()
      },
      groupCapabilitySnapshot: {
        findFirst: vi.fn(async () => null)
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.listGroups()).resolves.toMatchObject({
      ok: true,
      groups: [
        expect.objectContaining({ displayName: 'Alpha Group' }),
        expect.objectContaining({ displayName: 'Zulu Group' })
      ]
    });

    await manager.listGroups('ignored');
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'test-bot', enrollmentStatus: EnrollmentStatus.IGNORED }
    }));

    await manager.listGroups('scope-1');
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'test-bot', scopes: { some: { scopeId: 'scope-1' } } }
    }));

    await expect(manager.listGroups('missing')).resolves.toEqual({
      ok: false,
      filter: 'missing',
      statuses: ['DISCOVERED', 'ENROLLED', 'IGNORED', 'LEFT']
    });
  });

  it('omits suppressed deleted groups from persisted listings', async () => {
    const suppressedChatId = '120363000000000002@g.us';
    const db = {
      groupRegistry: {
        findMany: vi.fn(async () => [
          groupRecord({ displayName: 'Visible Group', chatId: '120363000000000001@g.us', enrollmentStatus: EnrollmentStatus.ENROLLED }),
          groupRecord({ displayName: 'Deleted Group', chatId: suppressedChatId, enrollmentStatus: EnrollmentStatus.DISCOVERED })
        ]),
        findUnique: vi.fn()
      },
      groupDiscoverySuppression: {
        findMany: vi.fn(async () => [{ chatId: suppressedChatId }])
      },
      groupCapabilitySnapshot: {
        findFirst: vi.fn(async () => null)
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.listGroups()).resolves.toMatchObject({
      ok: true,
      groups: [
        expect.objectContaining({ chatId: '120363000000000001@g.us', displayName: 'Visible Group' })
      ]
    });
    await expect(manager.listGroups()).resolves.toMatchObject({
      groups: expect.not.arrayContaining([
        expect.objectContaining({ chatId: suppressedChatId })
      ])
    });
    expect(db.groupDiscoverySuppression.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: { in: ['120363000000000001@g.us', suppressedChatId] }
      },
      select: { chatId: true }
    });
  });

  it('classifies parentless announcement groups as orphan community children instead of standalone groups', async () => {
    const communityChatId = '120363000000000001@g.us';
    const childChatId = '120363000000000002@g.us';
    const announcementChatId = '120363000000000003@g.us';
    const standaloneChatId = '120363000000000004@g.us';
    const records = [
      groupRecord({
        displayName: 'Test Community',
        chatId: communityChatId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: communityMetadata({ isCommunity: true, isCommunityAnnounce: false })
      }),
      groupRecord({
        displayName: 'General',
        chatId: childChatId,
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        communityMetadata: communityMetadata({ linkedParentChatId: communityChatId, isCommunity: false, isCommunityAnnounce: false })
      }),
      groupRecord({
        displayName: 'Test Community',
        chatId: announcementChatId,
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        communityMetadata: communityMetadata({ isCommunity: false, isCommunityAnnounce: true })
      }),
      groupRecord({
        displayName: 'Standalone',
        chatId: standaloneChatId,
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      })
    ];
    const db = {
      groupRegistry: {
        findMany: vi.fn(async () => records),
        findUnique: vi.fn()
      },
      groupCapabilitySnapshot: {
        findFirst: vi.fn(async () => null)
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    const tree = await manager.communityTree();

    expect(tree).toMatchObject({
      ok: true,
      communities: [
        expect.objectContaining({
          community: expect.objectContaining({ chatId: communityChatId }),
          childGroups: [
            expect.objectContaining({ chatId: childChatId })
          ]
        })
      ],
      orphanChildGroups: [
        expect.objectContaining({ chatId: announcementChatId })
      ],
      standaloneGroups: [
        expect.objectContaining({ chatId: standaloneChatId })
      ]
    });
    expect(tree).toMatchObject({
      standaloneGroups: expect.not.arrayContaining([
        expect.objectContaining({ chatId: announcementChatId })
      ])
    });
  });

  it('omits left groups from community trees unless inactive groups are requested', async () => {
    const records = [
      groupRecord({ displayName: 'Current Group', chatId: '120363000000000001@g.us', enrollmentStatus: EnrollmentStatus.ENROLLED }),
      groupRecord({ displayName: 'Left Group', chatId: '120363000000000002@g.us', enrollmentStatus: EnrollmentStatus.LEFT })
    ];
    const findMany = vi.fn(async ({ where }: { where: { enrollmentStatus?: EnrollmentStatus | { not?: EnrollmentStatus } } }) => {
      const enrollmentStatus = where.enrollmentStatus;
      if (!enrollmentStatus) {
        return records;
      }
      if (typeof enrollmentStatus === 'string') {
        return records.filter((record) => record.enrollmentStatus === enrollmentStatus);
      }
      if (enrollmentStatus.not) {
        return records.filter((record) => record.enrollmentStatus !== enrollmentStatus.not);
      }
      return records;
    });
    const db = {
      groupRegistry: {
        findMany,
        findUnique: vi.fn()
      },
      groupCapabilitySnapshot: {
        findFirst: vi.fn(async () => null)
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    const current = await manager.communityTree();
    expect(current).toMatchObject({
      ok: true,
      groups: [
        expect.objectContaining({ chatId: '120363000000000001@g.us' })
      ]
    });
    expect(current).toMatchObject({
      groups: expect.not.arrayContaining([
        expect.objectContaining({ chatId: '120363000000000002@g.us' })
      ])
    });
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'test-bot', enrollmentStatus: { not: EnrollmentStatus.LEFT } }
    }));

    const inactive = await manager.communityTree(undefined, { includeInactive: true });
    expect(inactive).toMatchObject({
      ok: true,
      groups: expect.arrayContaining([
        expect.objectContaining({ chatId: '120363000000000001@g.us' }),
        expect.objectContaining({ chatId: '120363000000000002@g.us' })
      ])
    });
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'test-bot' }
    }));

    const leftOnly = await manager.communityTree('LEFT');
    expect(leftOnly).toMatchObject({
      ok: true,
      groups: [
        expect.objectContaining({ chatId: '120363000000000002@g.us' })
      ]
    });
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'test-bot', enrollmentStatus: EnrollmentStatus.LEFT }
    }));
  });

  it('treats suppressed deleted groups as missing for direct status lookups', async () => {
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () =>
          groupRecord({ displayName: 'Deleted Group', chatId: GROUP_CHAT_ID, enrollmentStatus: EnrollmentStatus.DISCOVERED })
        )
      },
      groupDiscoverySuppression: {
        findMany: vi.fn(async () => [{ chatId: GROUP_CHAT_ID }])
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.getGroupStatus(GROUP_CHAT_ID)).resolves.toBeNull();

    expect(db.groupRegistry.findUnique).not.toHaveBeenCalled();
    expect(db.groupDiscoverySuppression.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: { in: [GROUP_CHAT_ID] }
      },
      select: { chatId: true }
    });
  });

  it('refreshes capability snapshots for active groups without blocking on failures', async () => {
    const activeChatId = '120363000000000001@g.us';
    const failingChatId = '120363000000000002@g.us';
    const ignoredChatId = '120363000000000003@g.us';
    const suppressedChatId = '120363000000000004@g.us';
    const createSnapshot = vi.fn(async () => ({}));
    const findMany = vi.fn(async () => [
      { id: 'active-1', chatId: activeChatId },
      { id: 'active-2', chatId: failingChatId },
      { id: 'active-3', chatId: suppressedChatId }
    ]);
    const db = {
      groupRegistry: {
        findMany
      },
      groupDiscoverySuppression: {
        findMany: vi.fn(async () => [{ chatId: suppressedChatId }])
      },
      groupCapabilitySnapshot: {
        findFirst: vi.fn(async () => null),
        create: createSnapshot
      }
    };
    const transport = {
      getGroupCapabilities: vi.fn(async (chatId: string) => {
        if (chatId === failingChatId) {
          throw new Error('capability unavailable');
        }
        return groupCapabilities({ botIsAdmin: false });
      })
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.refreshCapabilitySnapshots(transport as never)).resolves.toEqual({
      groupCount: 2,
      snapshotCount: 1,
      failures: [{ chatId: failingChatId, message: 'capability unavailable' }]
    });
    expect(transport.getGroupCapabilities).toHaveBeenCalledWith(activeChatId);
    expect(transport.getGroupCapabilities).toHaveBeenCalledWith(failingChatId);
    expect(transport.getGroupCapabilities).not.toHaveBeenCalledWith(ignoredChatId);
    expect(transport.getGroupCapabilities).not.toHaveBeenCalledWith(suppressedChatId);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        enrollmentStatus: { in: [EnrollmentStatus.DISCOVERED, EnrollmentStatus.ENROLLED] }
      },
      select: { id: true, chatId: true, enrollmentStatus: true },
      orderBy: { id: 'asc' }
    });
    expect(db.groupDiscoverySuppression.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: { in: [activeChatId, failingChatId, suppressedChatId] }
      },
      select: { chatId: true }
    });
    expect(createSnapshot).toHaveBeenCalledWith({
      data: expect.objectContaining({
        groupId: 'active-1',
        botIsMember: true,
        botIsAdmin: false
      })
    });
  });

  it('moves the latest snapshot forward when capabilities are unchanged and adds a row only on change', async () => {
    const unchangedChatId = '120363000000000011@g.us';
    const changedChatId = '120363000000000012@g.us';
    const previous = new Date('2026-11-09T10:00:00.000Z');
    const latestByGroup: Record<string, Record<string, unknown>> = {
      unchanged: { id: 'snapshot-unchanged', groupId: 'unchanged', checkedAt: previous, ...groupCapabilities({ botIsAdmin: false }) },
      changed: { id: 'snapshot-changed', groupId: 'changed', checkedAt: previous, ...groupCapabilities({ botIsAdmin: false }) }
    };
    const findFirst = vi.fn(async ({ where }: { where: { groupId: string } }) => latestByGroup[where.groupId] ?? null);
    const update = vi.fn(async () => ({}));
    const create = vi.fn(async () => ({}));
    const db = {
      groupRegistry: {
        findMany: vi.fn(async () => [
          { id: 'unchanged', chatId: unchangedChatId },
          { id: 'changed', chatId: changedChatId }
        ])
      },
      groupDiscoverySuppression: { findMany: vi.fn(async () => []) },
      groupCapabilitySnapshot: { findFirst, update, create }
    };
    const transport = {
      getGroupCapabilities: vi.fn(async (chatId: string) => ({
        ...groupCapabilities({ botIsAdmin: chatId === changedChatId }),
        unexpectedTransportField: true
      }))
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.refreshCapabilitySnapshots(transport as never)).resolves.toEqual({
      groupCount: 2,
      snapshotCount: 2,
      failures: []
    });
    expect(findFirst).toHaveBeenCalledWith({ where: { groupId: 'unchanged' }, orderBy: { checkedAt: 'desc' } });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ where: { id: 'snapshot-unchanged' }, data: { checkedAt: expect.any(Date) } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ data: { groupId: 'changed', ...groupCapabilities({ botIsAdmin: true }) } });
  });

  it('reads the latest capability through one bounded lookup for inspection', async () => {
    const checkedAt = new Date('2026-06-10T02:00:00.000Z');
    const group = groupRecord({ displayName: 'Active Group', chatId: GROUP_CHAT_ID, enrollmentStatus: EnrollmentStatus.ENROLLED });
    const findFirst = vi.fn(async () => ({
      botIsMember: true,
      botIsAdmin: true,
      botIsSuperAdmin: false,
      checkedAt
    }));
    const db = {
      groupRegistry: { findUnique: vi.fn(async () => group) },
      groupCapabilitySnapshot: { findFirst }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.getGroupStatus(GROUP_CHAT_ID)).resolves.toMatchObject({
      latestCapability: { botIsMember: true, botIsAdmin: true, botIsSuperAdmin: false, checkedAt }
    });
    expect(db.groupRegistry.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.not.objectContaining({ capabilitySnapshots: expect.anything() })
    }));
    expect(findFirst).toHaveBeenCalledWith({
      where: { groupId: group.id },
      orderBy: { checkedAt: 'desc' },
      select: { botIsMember: true, botIsAdmin: true, botIsSuperAdmin: true, checkedAt: true }
    });
  });

  it('persists community metadata while discovering known groups', async () => {
    const upsertedMetadata: unknown[] = [];
    const db = {
      groupRegistry: {
        upsert: vi.fn(async () => ({ id: 'group-1' })),
        findUnique: vi.fn(async ({ where }: { where: { id?: string; runtimeBindingId_chatId?: { chatId: string } } }) => {
          if (where.id === 'group-1') {
            return {
              id: 'group-1',
              chatId: GROUP_CHAT_ID,
              enrollmentStatus: EnrollmentStatus.DISCOVERED,
              managementMode: ManagementMode.OBSERVE
            };
          }
          return null;
        })
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async (input: {
          create: {
            linkedParentChatId: string | null;
            isCommunity: boolean | null;
            isCommunityAnnounce: boolean | null;
            metadataSource: string;
            observedAt: Date;
          };
        }) => {
          upsertedMetadata.push(input);
          return {
            linkedParentChatId: input.create.linkedParentChatId,
            isCommunity: input.create.isCommunity,
            isCommunityAnnounce: input.create.isCommunityAnnounce,
            metadataSource: input.create.metadataSource,
            observedAt: input.create.observedAt
          };
        })
      },
      scopeGroup: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({}))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const transport = new MockTransportAdapter(
      'bot@mock',
      [
        { chatId: GROUP_CHAT_ID, displayName: 'Ops Group' },
        { chatId: '219606660714619@lid', displayName: 'Not a group' }
      ],
      [],
      {},
      {
        [GROUP_CHAT_ID]: {
          chatId: GROUP_CHAT_ID,
          linkedParent: '120363111111111111@g.us',
          isCommunity: false,
          isCommunityAnnounce: true,
          metadataKeys: ['linkedParent', 'isCommunity', 'isCommunityAnnounce'],
          source: 'chat.groupMetadata',
          raw: { linkedParent: '120363111111111111@g.us' }
        }
      }
    );
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.discover(transport)).resolves.toEqual([
      { chatId: GROUP_CHAT_ID, displayName: 'Ops Group' }
    ]);

    expect(db.groupRegistry.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: GROUP_CHAT_ID } },
      create: expect.objectContaining({ runtimeBindingId: 'test-bot' }),
      select: { id: true }
    }));
    expect(db.groupRegistry.upsert).not.toHaveBeenCalledWith(expect.objectContaining({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: 'test-bot',
          chatId: '219606660714619@lid'
        }
      }
    }));
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { groupId: 'group-1' },
      create: expect.objectContaining({
        groupId: 'group-1',
        linkedParentChatId: '120363111111111111@g.us',
        isCommunity: false,
        isCommunityAnnounce: true,
        metadataSource: 'chat.groupMetadata',
        metadataKeysJson: ['linkedParent', 'isCommunity', 'isCommunityAnnounce'],
        rawJson: { linkedParent: '120363111111111111@g.us' }
      }),
      update: expect.objectContaining({
        linkedParentChatId: '120363111111111111@g.us'
      })
    }));
    expect(upsertedMetadata).toHaveLength(1);
  });

  it('does not rediscover chats suppressed after deletion from management', async () => {
    const db = {
      groupRegistry: {
        upsert: vi.fn()
      },
      groupDiscoverySuppression: {
        findMany: vi.fn(async () => [{ chatId: GROUP_CHAT_ID }])
      },
      groupCommunityMetadata: {
        upsert: vi.fn()
      }
    };
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: GROUP_CHAT_ID, displayName: 'Deleted Group' }
    ]);
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.discover(transport)).resolves.toEqual([]);

    expect(db.groupDiscoverySuppression.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: { in: [GROUP_CHAT_ID] }
      },
      select: { chatId: true }
    });
    expect(db.groupRegistry.upsert).not.toHaveBeenCalled();
    expect(db.groupCommunityMetadata.upsert).not.toHaveBeenCalled();
  });

  it('does not recreate suppressed chats from late group metadata sync', async () => {
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn()
      },
      groupDiscoverySuppression: {
        findMany: vi.fn(async () => [{ chatId: GROUP_CHAT_ID }])
      },
      groupCommunityMetadata: {
        upsert: vi.fn()
      }
    };
    const transport = {
      getGroupMetadataSnapshot: vi.fn()
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.ensureCommunityInheritanceForGroup(GROUP_CHAT_ID, transport as never)).resolves.toBeNull();

    expect(db.groupDiscoverySuppression.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        chatId: { in: [GROUP_CHAT_ID] }
      },
      select: { chatId: true }
    });
    expect(db.groupRegistry.upsert).not.toHaveBeenCalled();
    expect(db.groupCommunityMetadata.upsert).not.toHaveBeenCalled();
    expect(transport.getGroupMetadataSnapshot).not.toHaveBeenCalled();
  });

  it('backfills placeholder names and missing parent community rows from metadata', async () => {
    const childChatId = '120363428047543889@g.us';
    const parentChatId = '120363411782704881@g.us';
    const records = new Map<string, {
      id: string;
      chatId: string;
      displayName: string;
      enrollmentStatus: EnrollmentStatus;
      managementMode: ManagementMode;
    }>([
      [childChatId, {
        id: 'child-group',
        chatId: childChatId,
        displayName: childChatId,
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        managementMode: ManagementMode.OBSERVE
      }]
    ]);
    const upsertedMetadata: unknown[] = [];
    const db = {
      groupRegistry: {
        upsert: vi.fn(async (input: {
          where: { runtimeBindingId_chatId: { chatId: string } };
          create: { chatId: string; displayName: string; enrollmentStatus: EnrollmentStatus };
        }) => {
          const chatId = input.where.runtimeBindingId_chatId.chatId;
          const existing = records.get(chatId);
          if (existing) {
            return { id: existing.id };
          }
          const created = {
            id: chatId === parentChatId ? 'parent-community' : `group-${records.size + 1}`,
            chatId,
            displayName: input.create.displayName,
            enrollmentStatus: input.create.enrollmentStatus,
            managementMode: ManagementMode.OBSERVE
          };
          records.set(chatId, created);
          return { id: created.id, displayName: created.displayName };
        }),
        findUnique: vi.fn(async ({ where }: {
          where: { id?: string; runtimeBindingId_chatId?: { chatId: string } };
        }) => {
          if (where.id) {
            return [...records.values()].find((record) => record.id === where.id) ?? null;
          }
          if (where.runtimeBindingId_chatId) {
            return records.get(where.runtimeBindingId_chatId.chatId) ?? null;
          }
          return null;
        }),
        update: vi.fn(async ({ where, data }: {
          where: { id: string };
          data: Partial<{ displayName: string; enrollmentStatus: EnrollmentStatus; managementMode: ManagementMode }>;
        }) => {
          const record = [...records.values()].find((candidate) => candidate.id === where.id);
          if (record) {
            Object.assign(record, data);
          }
          return record;
        })
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async (input: {
          create: {
            linkedParentChatId: string | null;
            isCommunity: boolean | null;
            isCommunityAnnounce: boolean | null;
            metadataSource: string;
            observedAt: Date;
          };
        }) => {
          upsertedMetadata.push(input);
          return {
            linkedParentChatId: input.create.linkedParentChatId,
            isCommunity: input.create.isCommunity,
            isCommunityAnnounce: input.create.isCommunityAnnounce,
            metadataSource: input.create.metadataSource,
            observedAt: input.create.observedAt
          };
        })
      },
      scopeGroup: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({}))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: childChatId, displayName: childChatId }],
      [],
      {},
      {
        [childChatId]: {
          chatId: childChatId,
          displayName: 'General',
          linkedParent: parentChatId,
          isCommunity: false,
          isCommunityAnnounce: false,
          metadataKeys: ['subject', 'parentGroup', 'isParentGroup', 'defaultSubgroup'],
          source: 'chat.groupMetadata',
          raw: { subject: 'General', parentGroup: { _serialized: parentChatId } }
        },
        [parentChatId]: {
          chatId: parentChatId,
          displayName: 'Debug Community',
          isCommunity: true,
          metadataKeys: ['subject', 'isParentGroup'],
          source: 'chat.groupMetadata',
          raw: { subject: 'Debug Community', isParentGroup: true }
        }
      }
    );
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await manager.discover(transport);

    expect(records.get(childChatId)?.displayName).toBe('General');
    expect(records.get(parentChatId)?.displayName).toBe('Debug Community');
    expect(db.groupRegistry.update).toHaveBeenCalledWith({
      where: { id: 'child-group' },
      data: { displayName: 'General' }
    });
    expect(db.groupRegistry.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: parentChatId } },
      create: expect.objectContaining({
        chatId: parentChatId,
        displayName: 'Debug Community',
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      })
    }));
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { groupId: 'child-group' },
      create: expect.objectContaining({
        linkedParentChatId: parentChatId,
        isCommunity: false,
        isCommunityAnnounce: false
      })
    }));
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { groupId: 'parent-community' },
      create: expect.objectContaining({
        linkedParentChatId: null,
        isCommunity: true
      })
    }));
    expect(upsertedMetadata).toHaveLength(2);
  });

  it('auto-enrolls discovered child groups under enabled community inheritance', async () => {
    const communityChatId = '120363111111111111@g.us';
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      groupRegistry: {
        upsert: vi.fn(async () => ({ id: 'child-group' })),
        findUnique: vi.fn(async ({ where }: {
          where: {
            id?: string;
            runtimeBindingId_chatId?: { chatId: string };
          };
        }) => {
          if (where.id === 'child-group') {
            return {
              id: 'child-group',
              chatId: GROUP_CHAT_ID,
              displayName: 'Child Group',
              enrollmentStatus: EnrollmentStatus.DISCOVERED,
              managementMode: ManagementMode.OBSERVE
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Ops Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              scopes: [{
                scope: { id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE, memberCollection: true }
              }]
            };
          }
          return null;
        }),
        update: vi.fn(async () => ({}))
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async () => ({
          linkedParentChatId: communityChatId,
          isCommunity: false,
          isCommunityAnnounce: false,
          metadataSource: 'chat.groupMetadata',
          observedAt: new Date('2026-06-10T04:00:00.000Z')
        }))
      },
      scopeGroup: {
        findMany: vi.fn(async () => []),
        upsert: vi.fn(async () => ({}))
      }
    };
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: GROUP_CHAT_ID, displayName: 'Child Group' }],
      [],
      {},
      {
        [GROUP_CHAT_ID]: {
          chatId: GROUP_CHAT_ID,
          linkedParent: communityChatId,
          isCommunity: false,
          isCommunityAnnounce: false,
          metadataKeys: ['linkedParent'],
          source: 'chat.groupMetadata'
        }
      }
    );
    const onGroupScopeCovered = vi.fn();
    const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', { onGroupScopeCovered, topologyCoverage: inheritingCoverage() });

    await manager.discover(transport);

    expect(db.groupRegistry.update).toHaveBeenCalledWith({
      where: { id: 'child-group' },
      data: {
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        managementMode: ManagementMode.MANAGE
      }
    });
    expect(db.scopeGroup.upsert).toHaveBeenCalledWith({
      where: { scopeId_groupId: { scopeId: 'scope-community', groupId: 'child-group' } },
      create: {
        scopeId: 'scope-community',
        groupId: 'child-group',
        directlyAttached: false,
        inheritedFromCommunityGroupId: 'community-group',
        derivedByPluginId: COVERAGE_PLUGIN,
        derivedAt: expect.any(Date)
      },
      update: { inheritedFromCommunityGroupId: 'community-group', derivedByPluginId: COVERAGE_PLUGIN }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-community',
      groupId: 'child-group',
      action: 'group.community.auto_enrolled',
      targetJson: expect.objectContaining({
        chatId: GROUP_CHAT_ID,
        communityChatId,
        communityScopeId: 'scope-community',
        previousStatus: EnrollmentStatus.DISCOVERED,
        newStatus: EnrollmentStatus.ENROLLED,
        mode: ManagementMode.MANAGE
      })
    }));
    expect(onGroupScopeCovered).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-community',
      groupId: 'child-group',
      groupWid: GROUP_CHAT_ID,
      groupDisplayName: 'Child Group',
      managementMode: ManagementMode.MANAGE,
      source: 'community-inheritance',
      communityGroupWid: communityChatId,
      linkedParentChatId: communityChatId,
      previousEnrollmentStatus: EnrollmentStatus.DISCOVERED,
      newEnrollmentStatus: EnrollmentStatus.ENROLLED,
      previousManagementMode: ManagementMode.OBSERVE,
      newManagementMode: ManagementMode.MANAGE
    }));
  });

  it('updates already-enrolled child modes when community inheritance is enabled', async () => {
    const communityChatId = '120363111111111111@g.us';
    const observedAt = new Date('2026-06-10T04:00:00.000Z');
    const actorIdentity = persistedIdentity('actor-1', 'admin@c.us', observedAt);
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      $executeRaw: vi.fn(async () => 1),
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { id?: string; wid?: string } }) =>
          where.id === actorIdentity.id || where.wid === actorIdentity.wid ? actorIdentity : null
        ),
        findFirst: vi.fn(async () => null),
        create: vi.fn(),
        update: vi.fn(async () => actorIdentity)
      },
      waIdentityAlias: {
        findUnique: vi.fn(async ({ where }: { where: { wid: string } }) =>
          where.wid === actorIdentity.wid
            ? { id: 'actor-alias-1', identityId: actorIdentity.id, wid: actorIdentity.wid }
            : null
        ),
        findFirst: vi.fn(async () => null),
        upsert: vi.fn(async () => ({})),
        create: vi.fn(async () => ({})),
        update: vi.fn(async () => ({}))
      },
      groupRegistry: {
        findMany: vi.fn(async () => [{
          id: 'child-group',
          chatId: GROUP_CHAT_ID,
          communityMetadata: {
            linkedParentChatId: communityChatId,
            isCommunity: false,
            isCommunityAnnounce: false,
            metadataSource: 'chat.groupMetadata',
            observedAt
          }
        }]),
        findUnique: vi.fn(async ({ where }: {
          where: {
            id?: string;
            runtimeBindingId_chatId?: { chatId: string };
          };
        }) => {
          if (where.id === 'child-group') {
            return {
              id: 'child-group',
              chatId: GROUP_CHAT_ID,
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.ASSIST
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Ops Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              scopes: [{
                scope: { id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE, memberCollection: true }
              }]
            };
          }
          return null;
        }),
        update: vi.fn(async () => ({}))
      },
      scopeGroup: {
        findMany: vi.fn(async ({ where }: { where: { groupId?: string } }) =>
          where.groupId === 'community-group'
            ? [{ scope: { id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE } }]
            : [{ id: 'link-1', scopeId: 'scope-community', directlyAttached: false, inheritedFromCommunityGroupId: 'community-group' }]
        ),
        upsert: vi.fn(async () => ({}))
      }
    };
    Object.assign(db, {
      $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
    });
    const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', { topologyCoverage: inheritingCoverage() });

    await manager.setCommunityInheritanceEnabled(communityChatId, true, 'admin@c.us');

    expect(db.groupRegistry.update).toHaveBeenCalledWith({
      where: { id: 'child-group' },
      data: {
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        managementMode: ManagementMode.MANAGE
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-community',
      groupId: 'child-group',
      action: 'group.community.mode_inherited',
      targetJson: expect.objectContaining({
        chatId: GROUP_CHAT_ID,
        communityChatId,
        previousManagementMode: ManagementMode.ASSIST,
        newManagementMode: ManagementMode.MANAGE,
        mode: ManagementMode.MANAGE
      })
    }));
  });

  it('resyncs enrolled child modes when an inherited community mode changes', async () => {
    const communityChatId = '120363111111111111@g.us';
    const observedAt = new Date('2026-06-10T04:00:00.000Z');
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      groupRegistry: {
        upsert: vi.fn(async () => ({
          id: 'community-group',
          chatId: communityChatId,
          topologyCoverageGrants: [{ id: 'grant-1' }]
        })),
        findMany: vi.fn(async () => [{
          id: 'child-group',
          chatId: GROUP_CHAT_ID,
          communityMetadata: {
            linkedParentChatId: communityChatId,
            isCommunity: false,
            isCommunityAnnounce: false,
            metadataSource: 'chat.groupMetadata',
            observedAt
          }
        }]),
        findUnique: vi.fn(async ({ where }: {
          where: {
            id?: string;
            runtimeBindingId_chatId?: { chatId: string };
          };
        }) => {
          if (where.id === 'child-group') {
            return {
              id: 'child-group',
              chatId: GROUP_CHAT_ID,
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.ASSIST
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Ops Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              scopes: [{
                scope: { id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE, memberCollection: true }
              }]
            };
          }
          return null;
        }),
        update: vi.fn(async () => ({}))
      },
      scopeGroup: {
        findMany: vi.fn(async () => [{
          id: 'link-1',
          scopeId: 'scope-community',
          directlyAttached: false,
          inheritedFromCommunityGroupId: 'community-group'
        }]),
        upsert: vi.fn(async () => ({}))
      }
    };
    const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', { topologyCoverage: inheritingCoverage() });

    await manager.setMode(communityChatId, ManagementMode.MANAGE);

    expect(db.groupRegistry.update).toHaveBeenCalledWith({
      where: { id: 'child-group' },
      data: {
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        managementMode: ManagementMode.MANAGE
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-community',
      groupId: 'child-group',
      action: 'group.community.mode_inherited',
      targetJson: expect.objectContaining({
        chatId: GROUP_CHAT_ID,
        communityChatId,
        previousManagementMode: ManagementMode.ASSIST,
        newManagementMode: ManagementMode.MANAGE,
        mode: ManagementMode.MANAGE
      })
    }));
  });

  it('discovers community children from known communities without requiring inheritance', async () => {
    const communityChatId = '120363111111111111@g.us';
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      groupRegistry: {
        upsert: vi.fn(async () => ({ id: 'child-from-parent' })),
        findMany: vi.fn(async () => [{ chatId: communityChatId, displayName: 'Ops Community' }]),
        findUnique: vi.fn(async ({ where }: {
          where: {
            id?: string;
            runtimeBindingId_chatId?: { chatId: string };
          };
        }) => {
          if (where.id === 'child-from-parent') {
            return {
              id: 'child-from-parent',
              chatId: GROUP_CHAT_ID,
              enrollmentStatus: EnrollmentStatus.DISCOVERED,
              managementMode: ManagementMode.OBSERVE
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Ops Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.OBSERVE,
              topologyCoverageGrants: []
            };
          }
          return null;
        }),
        update: vi.fn(async () => ({}))
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async () => ({
          linkedParentChatId: communityChatId,
          isCommunity: false,
          isCommunityAnnounce: null,
          metadataSource: 'transport.communityLinkedGroups',
          observedAt: new Date('2026-06-10T04:00:00.000Z')
        }))
      }
    };
    const transport = {
      getKnownGroups: vi.fn(async () => []),
      getCommunityLinkedGroups: vi.fn(async () => [
        { chatId: GROUP_CHAT_ID, displayName: 'Child From Parent', participantCount: 4, isDefaultSubgroup: true }
      ])
    };
    const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', {
      topologyCoverage: { ...inheritingCoverage(), decide: vi.fn(async () => ({ kind: 'not-authorized' as const })) }
    });

    await expect(manager.discover(transport as never)).resolves.toEqual([
      { chatId: GROUP_CHAT_ID, displayName: 'Child From Parent' }
    ]);

    expect(db.groupRegistry.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        enrollmentStatus: { not: EnrollmentStatus.LEFT },
        OR: [
          { communityMetadata: { is: { isCommunity: true } } },
          { topologyCoverageGrants: { some: {} } }
        ]
      },
      select: {
        chatId: true,
        displayName: true
      }
    });
    expect(transport.getCommunityLinkedGroups).toHaveBeenCalledWith(communityChatId);
    expect(db.groupRegistry.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        chatId: GROUP_CHAT_ID,
        displayName: 'Child From Parent',
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      })
    }));
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        linkedParentChatId: communityChatId,
        isCommunityAnnounce: true,
        metadataSource: 'transport.communityLinkedGroups',
        rawJson: expect.objectContaining({ participantCount: 4, isDefaultSubgroup: true })
      })
    }));
    expect(db.groupRegistry.update).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('persists announcement group links returned by community creation', async () => {
    const communityChatId = '120363111111111111@g.us';
    const announcementChatId = '120363222222222222@g.us';
    const db = {
      groupRegistry: {
        upsert: vi.fn(async () => ({ id: 'announcement-group' })),
        findUnique: vi.fn(async ({ where }: { where: { id?: string; runtimeBindingId_chatId?: { chatId: string } } }) => {
          if (where.id === 'announcement-group') {
            return {
              id: 'announcement-group',
              chatId: announcementChatId,
              enrollmentStatus: EnrollmentStatus.DISCOVERED,
              managementMode: ManagementMode.OBSERVE
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Launch Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.OBSERVE,
              topologyCoverageGrants: []
            };
          }
          return null;
        }),
        update: vi.fn(async () => ({}))
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async (input: { create: { linkedParentChatId: string | null; isCommunity: boolean | null; isCommunityAnnounce: boolean | null; metadataSource: string; observedAt: Date } }) => ({
          linkedParentChatId: input.create.linkedParentChatId,
          isCommunity: input.create.isCommunity,
          isCommunityAnnounce: input.create.isCommunityAnnounce,
          metadataSource: input.create.metadataSource,
          observedAt: input.create.observedAt
        }))
      }
    };
    const manager = new GroupManager(db as never, undefined, 'test-bot', 'test-bot');

    await expect(manager.registerCommunityAnnouncementGroup(communityChatId, announcementChatId, 'Launch Community')).resolves.toMatchObject({
      linkedParentChatId: communityChatId,
      isCommunity: false,
      isCommunityAnnounce: true,
      metadataSource: 'transport.communityCreate'
    });

    expect(db.groupRegistry.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_chatId: { runtimeBindingId: 'test-bot', chatId: announcementChatId } },
      create: expect.objectContaining({
        chatId: announcementChatId,
        displayName: 'Launch Community',
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      })
    }));
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { groupId: 'announcement-group' },
      create: expect.objectContaining({
        linkedParentChatId: communityChatId,
        isCommunity: false,
        isCommunityAnnounce: true,
        metadataSource: 'transport.communityCreate',
        rawJson: expect.objectContaining({
          announcementGroupChatId: announcementChatId,
          parentCommunityChatId: communityChatId
        })
      })
    }));
    expect(db.groupRegistry.update).not.toHaveBeenCalled();
  });

  it('discovers and auto-enrolls community children from the parent transport query', async () => {
    const communityChatId = '120363111111111111@g.us';
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      groupRegistry: {
        upsert: vi.fn(async () => ({ id: 'child-from-parent' })),
        findMany: vi.fn(async () => [{ chatId: communityChatId, displayName: 'Ops Community' }]),
        findUnique: vi.fn(async ({ where }: {
          where: {
            id?: string;
            runtimeBindingId_chatId?: { chatId: string };
          };
        }) => {
          if (where.id === 'child-from-parent') {
            return {
              id: 'child-from-parent',
              chatId: GROUP_CHAT_ID,
              enrollmentStatus: EnrollmentStatus.DISCOVERED,
              managementMode: ManagementMode.OBSERVE
            };
          }
          if (where.runtimeBindingId_chatId?.chatId === communityChatId) {
            return {
              id: 'community-group',
              chatId: communityChatId,
              displayName: 'Ops Community',
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              scopes: [{
                scope: { id: 'scope-community', name: 'Ops', kind: ScopeKind.GROUP_BUNDLE, memberCollection: true }
              }]
            };
          }
          return null;
        }),
        update: vi.fn(async () => ({}))
      },
      groupCommunityMetadata: {
        upsert: vi.fn(async () => ({
          linkedParentChatId: communityChatId,
          isCommunity: false,
          isCommunityAnnounce: null,
          metadataSource: 'transport.communityLinkedGroups',
          observedAt: new Date('2026-06-10T04:00:00.000Z')
        }))
      },
      scopeGroup: {
        findMany: vi.fn(async () => []),
        upsert: vi.fn(async () => ({}))
      }
    };
    const transport = {
      getKnownGroups: vi.fn(async () => []),
      getCommunityLinkedGroups: vi.fn(async () => [
        { chatId: GROUP_CHAT_ID, displayName: 'Child From Parent', participantCount: 4 }
      ])
    };
    const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', { topologyCoverage: inheritingCoverage() });

    await expect(manager.discover(transport as never)).resolves.toEqual([
      { chatId: GROUP_CHAT_ID, displayName: 'Child From Parent' }
    ]);

    expect(transport.getCommunityLinkedGroups).toHaveBeenCalledWith(communityChatId);
    expect(db.groupCommunityMetadata.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        linkedParentChatId: communityChatId,
        metadataSource: 'transport.communityLinkedGroups',
        rawJson: expect.objectContaining({ participantCount: 4 })
      })
    }));
    expect(db.groupRegistry.update).toHaveBeenCalledWith({
      where: { id: 'child-from-parent' },
      data: {
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        managementMode: ManagementMode.MANAGE
      }
    });
  });
});

function groupRouter(overrides: Partial<GroupManager>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);
  registerGroupCommands(router, {
    discover: vi.fn(async () => []),
    addCurrentGroup: vi.fn(),
    syncCurrentGroupMembers: vi.fn(),
    newScope: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    setMode: vi.fn(),
    health: vi.fn(),
    markLeft: vi.fn(),
    listGroups: vi.fn(async (): Promise<GroupListResult> => ({ ok: true, groups: [] })),
    getGroupStatus: vi.fn(async () => null),
    listIgnoredGroups: vi.fn(async () => []),
    ...overrides
  } as unknown as GroupManager);
  return router;
}

async function route(router: CommandRouter, body: string, message: NormalizedMessage) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: { ...message, body },
    command,
    transport: new MockTransportAdapter(),
    actor: testMessageActor(message.senderWid, [message.senderWid], { fromMe: message.fromMe })
  });
}

function groupSummary(input: Partial<GroupInspectionSummary>): GroupInspectionSummary {
  return {
    id: input.id ?? 'group-1',
    chatId: input.chatId ?? GROUP_CHAT_ID,
    displayName: input.displayName ?? 'Ops Group',
    enrollmentStatus: input.enrollmentStatus ?? EnrollmentStatus.ENROLLED,
    managementMode: input.managementMode ?? ManagementMode.OBSERVE,
    scopes: input.scopes ?? [],
    createdAt: input.createdAt ?? new Date('2026-06-10T00:00:00.000Z'),
    updatedAt: input.updatedAt ?? new Date('2026-06-10T01:00:00.000Z'),
    ...(input.communityMetadata ? { communityMetadata: input.communityMetadata } : {}),
    ...(input.latestCapability ? { latestCapability: input.latestCapability } : {})
  };
}

function persistedIdentity(id: string, wid: string, observedAt: Date) {
  return {
    id,
    wid,
    aliases: [{ wid }],
    displayName: null,
    firstSeenAt: observedAt,
    lastSeenAt: observedAt
  };
}

function groupRecord(input: {
  displayName: string;
  chatId: string;
  enrollmentStatus: EnrollmentStatus;
  communityMetadata?: ReturnType<typeof communityMetadata> | undefined;
}) {
  return {
    id: input.chatId,
    chatId: input.chatId,
    displayName: input.displayName,
    enrollmentStatus: input.enrollmentStatus,
    managementMode: ManagementMode.OBSERVE,
    createdAt: new Date('2026-06-10T00:00:00.000Z'),
    updatedAt: new Date('2026-06-10T01:00:00.000Z'),
    scopes: [
      {
        scope: {
          id: 'scope-1',
          name: 'Ops',
          kind: ScopeKind.GROUP_BUNDLE,
          parentScopeId: null,
          parent: null
        }
      }
    ],
    communityMetadata: input.communityMetadata ?? null,
    capabilitySnapshots: []
  };
}

function communityMetadata(input: {
  linkedParentChatId?: string | null | undefined;
  isCommunity?: boolean | null | undefined;
  isCommunityAnnounce?: boolean | null | undefined;
}) {
  return {
    linkedParentChatId: input.linkedParentChatId ?? null,
    isCommunity: input.isCommunity ?? null,
    isCommunityAnnounce: input.isCommunityAnnounce ?? null,
    metadataSource: 'chat.groupMetadata',
    observedAt: new Date('2026-06-10T02:00:00.000Z')
  };
}

function groupCapabilities(input: Partial<ReturnType<typeof fullGroupCapabilities>> = {}) {
  return {
    ...fullGroupCapabilities(),
    ...input
  };
}

function fullGroupCapabilities() {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function privateMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: 'admin@c.us',
    context: 'private'
  });
}

function groupMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: GROUP_CHAT_ID,
    context: 'group'
  });
}

function message(input: { body: string; chatId: string; context: 'private' | 'group' }): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: input.chatId,
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: input.context
  };
}

function testTranslator(): TranslateFn {
  const messages: Record<string, string> = {
    'core.help.noneAvailable': 'Help\nNo commands are available for your current access plane.',
    'core.help.dangerousSuffix': ' [dangerous]',
    'core.help.family.groupManagement': 'Group management',
    'core.help.description.groupList': 'List groups.',
    'core.help.description.groupDiscover': 'Discover groups.',
    'core.help.description.groupAdd': 'Add group.',
    'core.help.description.groupNewScope': 'New scope.',
    'core.help.description.groupAttach': 'Attach group.',
    'core.help.description.groupDetach': 'Detach group.',
    'core.help.description.groupMode': 'Set mode.',
    'core.help.description.groupStatus': 'Show group status.',
    'core.help.description.groupHealth': 'Health.',
    'core.help.description.groupLeave': 'Leave.',
    'core.help.description.groupIgnored': 'List ignored groups.'
  };
  return (key) => messages[key] ?? key;
}
