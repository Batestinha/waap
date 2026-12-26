import { EnrollmentStatus, KnownAccessPlane, KnownAccessSourceKind, ManagementMode } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CommandGuard } from '../src/adminBot/router/commandGuard';
import { resolveCommandMetadata } from '../src/adminBot/router/commandMetadata';
import { PolicyEngine } from '../src/platform/governance/authz/policyEngine';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble, identityAddressResolution } from './identityAddressTestDouble';

describe('CommandGuard principal authorization', () => {
  it('rejects a bound-owner principal through the authoritative stable identity', async () => {
    const db = principalDb({
      boundOwner: { id: 'bot-1', wid: 'owner@c.us' },
      activeSubownerIdentity: null
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot', new IdentityAddressTestDouble([{
      wid: 'owner-lid@lid',
      aliases: ['owner-lid@lid', 'owner@c.us'],
      identityId: 'identity-owner'
    }]));

    await expect(guard.authorize(context({
      actor: { wid: 'owner-lid@lid', addresses: ['owner-lid@lid', 'owner@c.us'], fromMe: false }
    }), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: 'bound_owner'
    }))).resolves.toMatchObject({ allowed: false, reasonKey: 'core.guard.principalUnauthorized' });

    expect(db.whatsAppSession.findFirst).not.toHaveBeenCalled();
  });

  it('rejects a device address already resolved to the bound-owner identity', async () => {
    const db = principalDb({
      boundOwner: { id: 'bot-1', wid: 'owner@c.us' },
      activeSubownerIdentity: null
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot', new IdentityAddressTestDouble([{
      wid: 'owner-lid@lid',
      aliases: ['owner-lid@lid', 'owner@c.us'],
      identityId: 'identity-owner'
    }]));

    await expect(guard.authorize(context({
      actor: { wid: 'owner-lid@lid', addresses: ['owner-lid@lid'], fromMe: false }
    }), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: 'bound_owner'
    }))).resolves.toMatchObject({ allowed: false, reasonKey: 'core.guard.principalUnauthorized' });

    expect(db.whatsAppSession.findFirst).not.toHaveBeenCalled();
  });

  it('rejects active-subowner principal through identity aliases', async () => {
    const db = principalDb({
      boundOwner: null,
      activeSubownerIdentity: { id: 'identity-subowner', subowner: { status: 'ACTIVE' } }
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(context({
      actor: { wid: 'subowner@lid', addresses: ['subowner@lid', 'subowner@c.us'], fromMe: false }
    }), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: 'active_subowner'
    }))).resolves.toMatchObject({ allowed: false, reasonKey: 'core.guard.principalUnauthorized' });
  });

  it('denies when none of the accepted principals match', async () => {
    const db = principalDb({
      boundOwner: null,
      activeSubownerIdentity: null
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(context(), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: ['bound_owner', 'active_subowner']
    }))).resolves.toEqual({
      allowed: false,
      reason: 'core.guard.principalUnauthorized',
      reasonKey: 'core.guard.principalUnauthorized'
    });
  });
});

describe('CommandGuard permission authorization', () => {
  it('uses the loaded plugin manager to honor scoped member creation settings', async () => {
    const db = privateManagedDb({
      accessRecords: [managedAccessRecord({ id: 'member', groupId: 'group-child', unitId: 'scope-1' })],
      groups: [managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })],
      enabledScopes: ['scope-1']
    });
    db.groupRegistry.findMany.mockResolvedValue([
      managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
    ]);
    const resolveConfig = vi.fn().mockResolvedValue({ config: { allowMemberCreation: true }, sources: [] });
    const policy = vi.spyOn(PolicyEngine.prototype, 'explainIdentity').mockImplementation(async (input) => ({
      allowed: input.allowCurrentManagedGroupMember === true,
      reasons: input.allowCurrentManagedGroupMember ? [] : ['No role or override grants polls.create.']
    }));
    try {
      const guard = new CommandGuard(db as never, 'test-bot', 'test-bot', undefined, { resolveConfig });
      const metadata = resolveCommandMetadata({
        plane: 'group_operation',
        pluginId: 'official.poll-assistant',
        permission: 'polls.create',
        allowCurrentManagedGroupMemberConfigPath: 'allowMemberCreation',
        requiresManagedGroup: true,
        requiresCurrentManagedGroupMembership: true,
        currentManagedGroupMembershipMode: 'effective_unit',
        mutation: 'none'
      });

      await expect(guard.authorize(groupContext(), metadata)).resolves.toMatchObject({ allowed: true });
      expect(resolveConfig).toHaveBeenCalledWith('official.poll-assistant', 'scope-1', 'identity-user');
      expect(policy).toHaveBeenCalledWith(expect.objectContaining({
        action: 'polls.create',
        allowCurrentManagedGroupMember: true
      }));

      resolveConfig.mockResolvedValue({ config: { allowMemberCreation: false }, sources: [] });
      await expect(guard.authorize(groupContext(), metadata)).resolves.toMatchObject({ allowed: false });
    } finally {
      policy.mockRestore();
    }
  });

  it('Core API 0.3.77: tells the policy a command’s permission is held by default, and only then', async () => {
    const db = privateManagedDb({
      accessRecords: [managedAccessRecord({ id: 'member', groupId: 'group-child', unitId: 'scope-1' })],
      groups: [managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })],
      enabledScopes: ['scope-1']
    });
    db.groupRegistry.findMany.mockResolvedValue([
      managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
    ]);
    const policy = vi.spyOn(PolicyEngine.prototype, 'explainIdentity').mockImplementation(async (input) => ({
      allowed: input.permissionAllowedByDefault === true,
      reasons: input.permissionAllowedByDefault ? [] : ['No role or override grants plugin.weather.use.']
    }));
    try {
      const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');
      const metadata = {
        plane: 'group_operation' as const,
        pluginId: 'official.weather',
        permission: 'plugin.weather.use',
        requiresManagedGroup: true,
        requiresCurrentManagedGroupMembership: true,
        currentManagedGroupMembershipMode: 'effective_unit' as const,
        mutation: 'none' as const
      };

      await expect(guard.authorize(groupContext(), resolveCommandMetadata({ ...metadata, permissionDefault: 'allow' })))
        .resolves.toMatchObject({ allowed: true });
      expect(policy).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'plugin.weather.use', permissionAllowedByDefault: true }));

      await expect(guard.authorize(groupContext(), resolveCommandMetadata(metadata))).resolves.toMatchObject({ allowed: false });
      expect(policy.mock.lastCall?.[0]).not.toHaveProperty('permissionAllowedByDefault');
    } finally {
      policy.mockRestore();
    }
  });

  it('ignores a retired bot-admin access record for permission-gated bot-admin commands', async () => {
    const db = permissionDb({
      identity: identity({ id: 'identity-admin', wid: 'admin@lid' }),
      botAdminAccessRecord: true
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    // A retired administrator record cannot grant a private command.
    await expect(guard.authorize(context({
      actor: { wid: 'admin@lid', addresses: ['admin@lid'], fromMe: false }
    }), resolveCommandMetadata(botAdminPermissionMetadata())))
      .resolves.toEqual({ allowed: false, silent: true });

    // Only the current managed-group roster is read for access planes.
    expect(db.identityAccessRecord.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'test-bot',
        identityId: 'identity-admin',
        active: true,
        sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER] },
        group: { is: { runtimeBindingId: 'test-bot', enrollmentStatus: EnrollmentStatus.ENROLLED } }
      },
      select: { sourceKind: true }
    });
  });

  it('includes resolved scope details when a permission check denies access', async () => {
    const db = permissionDb({
      identity: identity({ id: 'identity-user', wid: 'user@c.us' })
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(context(), resolveCommandMetadata(permissionMetadata())))
      .resolves.toEqual({
        allowed: false,
        reason: 'The plugin did not authorize this action.',
        reasonMessages: [{ key: 'core.router.notAuthorized' }],
        unitId: 'scope-global',
        targets: {},
        remainingArgs: []
      });
  });
});

describe('CommandGuard community scope authorization', () => {
  it('keeps current group details when a group command includes an explicit current scope', async () => {
    const db = privateManagedDb({
      accessRecords: [],
      groups: [
        managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
      ],
      enabledScopes: []
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize({
      ...groupContext(),
      unitId: 'scope-1'
    }, resolveCommandMetadata({
      plane: 'group_operation',
      mutation: 'none'
    }))).resolves.toMatchObject({
      allowed: true,
      unitId: 'scope-1',
      groupId: 'group-child',
      groupWid: 'child@g.us',
      managementMode: 'MANAGE'
    });
  });

  it('resolves the serving unit for the chat', async () => {
    const db = {
      unitChat: { findUnique: async () => ({ unitId: 'community-unit' }) },
      unitAuthority: { findUnique: async () => ({ soloBotId: 'b', defaultProfileId: 'child-scope', specialists: [] }) },
      bot: { findMany: async () => [{ id: 'b', account: { runtimeBinding: { id: 'test-bot' } } }] },
      groupRegistry: {
        findUnique: vi.fn(async ({ where }: {
          where: { runtimeBindingId_chatId: { chatId: string } };
        }) => {
          const chatId = where.runtimeBindingId_chatId.chatId;
          if (chatId === 'child@g.us') {
            return {
              id: 'child-group',
              chatId,
              enrollmentStatus: 'ENROLLED',
              managementMode: 'MANAGE',
              communityMetadata: {
                linkedParentChatId: 'community@g.us'
              },
            };
          }
          return null;
        })
      }
    };
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(groupContext(), resolveCommandMetadata({
      plane: 'group_operation',
      mutation: 'none'
    }))).resolves.toMatchObject({
      allowed: true, unitId: 'community-unit', groupId: 'child-group', groupWid: 'child@g.us'
    });
  });
});

describe('CommandGuard private plugin managed target authorization', () => {
  function reachHarness(reach: Array<{ unitId: string; allowedGroupIds: string[] }>) {
    const group = managedGroup({ id: 'held-group', chatId: 'held@g.us', displayName: 'Held', unitId: 'held-scope' });
    const other = managedGroup({ id: 'a-group', chatId: 'a@g.us', displayName: 'A', unitId: 'held-scope' });
    const db = privateManagedDb({ accessRecords: [], groups: [group, other], enabledScopes: ['held-scope'] });
    const source = { reachFor: vi.fn(async (_identityId: string, pluginId: string) => pluginId === 'test.registration' || pluginId === 'official.integration-manager' ? reach : []) };
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot', undefined, undefined, source);
    const metadata = (pluginId: string, acceptsGrantedReach?: boolean) => resolveCommandMetadata({ plane: 'group_operation', interaction: 'either_same_chat',
      pluginId, requiresManagedGroup: true, requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_unit',
      privateManagedTarget: { mode: 'infer_group_or_community', ...(acceptsGrantedReach ? { acceptsGrantedReach } : {}) },
      mutation: 'durable' });
    return { guard, source, metadata };
  }

  it('offers a scope the plugin granted through recorded reach to commands that accept it, without membership', async () => {
    const { guard, source, metadata } = reachHarness([{ unitId: 'held-scope', allowedGroupIds: ['held-group'] }]);
    await expect(guard.authorize(context(), metadata('test.registration', true)))
      .resolves.toMatchObject({ allowed: true, unitId: 'held-scope', groupWid: 'held@g.us' });
    expect(source.reachFor).toHaveBeenCalledWith('identity-user', 'test.registration');
    await expect(guard.authorize(context(), metadata('test.registration'))).resolves.toMatchObject({ allowed: false });
  });

  it('acts through any enrolled group of the scope when the reach names none', async () => {
    const { guard, metadata } = reachHarness([{ unitId: 'held-scope', allowedGroupIds: [] }]);
    await expect(guard.authorize(context(), metadata('test.registration', true)))
      .resolves.toMatchObject({ allowed: true, unitId: 'held-scope', groupWid: 'a@g.us' });
  });

  it('grants held reach only to commands that declare they accept it, whichever plugin owns them', async () => {
    const { guard, metadata } = reachHarness([{ unitId: 'held-scope', allowedGroupIds: [] }]);
    const registration = context();
    registration.command.namespace = 'register';
    // No host rule names a registration plugin: an unmarked command gets no granted reach.
    await expect(guard.authorize(registration, metadata('official.integration-manager'))).resolves.toMatchObject({ allowed: false });
    await expect(guard.authorize(registration, metadata('official.relay'))).resolves.toMatchObject({ allowed: false });
  });

  it('returns the current group scope for private-only plugin commands invoked in a group', async () => {
    const db = privateManagedDb({
      accessRecords: [],
      groups: [
        managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
      ],
      enabledScopes: []
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(groupContext(), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: false,
        reason: 'core.guard.privateOnly',
        reasonKey: 'core.guard.privateOnly',
        unitId: 'scope-1',
        groupId: 'group-child',
        groupWid: 'child@g.us',
        managementMode: 'MANAGE'
      });
  });

  it('bypasses the private-message admission gate for plugin commands', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-alpha', groupId: 'group-alpha', unitId: 'scope-alpha' })
      ],
      groups: [
        managedGroup({ id: 'group-alpha', chatId: 'alpha@g.us', displayName: 'Alpha', unitId: 'scope-alpha' })
      ],
      enabledScopes: ['scope-alpha']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(['hello']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: true,
        unitId: 'scope-alpha',
        groupId: 'group-alpha',
        groupWid: 'alpha@g.us',
        remainingArgs: ['hello']
      });
  });

  it('infers one eligible managed group from a private plugin command', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-alpha', groupId: 'group-alpha', unitId: 'scope-alpha' })
      ],
      groups: [
        managedGroup({ id: 'group-alpha', chatId: 'alpha@g.us', displayName: 'Alpha', unitId: 'scope-alpha' })
      ],
      enabledScopes: ['scope-alpha']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(['relay', 'text']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: true,
        unitId: 'scope-alpha',
        groupId: 'group-alpha',
        groupWid: 'alpha@g.us',
        managementMode: 'MANAGE',
        targets: {
          unit: { id: 'scope-alpha', source: 'current_unit' }
        },
        remainingArgs: ['relay', 'text']
      });
  });

  it('collapses multiple eligible groups in one community to one private target', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-child-a', groupId: 'group-child-a', unitId: 'scope-community' }),
        managedAccessRecord({ id: 'access-child-b', groupId: 'group-child-b', unitId: 'scope-community' })
      ],
      groups: [
        managedGroup({
          id: 'group-child-a',
          chatId: 'child-a@g.us',
          displayName: 'Child A',
          unitId: 'scope-community',
          linkedParentChatId: 'community@g.us'
        }),
        managedGroup({
          id: 'group-child-b',
          chatId: 'child-b@g.us',
          displayName: 'Child B',
          unitId: 'scope-community',
          linkedParentChatId: 'community@g.us'
        }),
        managedGroup({
          id: 'group-community',
          chatId: 'community@g.us',
          displayName: 'Community',
          unitId: 'scope-community'
        })
      ],
      enabledScopes: ['scope-community']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(['message']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: true,
        groupId: 'group-child-a',
        groupWid: 'child-a@g.us',
        remainingArgs: ['message']
      });
  });

  it('requires an exact name when multiple private community targets are eligible', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-child-a', groupId: 'group-child-a', unitId: 'scope-child-a' }),
        managedAccessRecord({ id: 'access-child-b', groupId: 'group-child-b', unitId: 'scope-child-b' })
      ],
      groups: [
        managedGroup({
          id: 'group-child-a',
          chatId: 'child-a@g.us',
          displayName: 'Child A',
          unitId: 'scope-child-a',
          linkedParentChatId: 'community-a@g.us'
        }),
        managedGroup({
          id: 'group-child-b',
          chatId: 'child-b@g.us',
          displayName: 'Child B',
          unitId: 'scope-child-b',
          linkedParentChatId: 'community-b@g.us'
        }),
        managedGroup({
          id: 'group-community-a',
          chatId: 'community-a@g.us',
          displayName: 'Community A',
          unitId: 'scope-community-a'
        }),
        managedGroup({
          id: 'group-community-b',
          chatId: 'community-b@g.us',
          displayName: 'Community B',
          unitId: 'scope-community-b'
        })
      ],
      enabledScopes: ['scope-child-a', 'scope-child-b']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(['payload']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: false,
        privateManagedTargetSelection: {
          choices: [
            { id: 'scope-child-a:community-a@g.us', label: 'Community A' },
            { id: 'scope-child-b:community-b@g.us', label: 'Community B' }
          ]
        }
      });

    await expect(guard.authorize(privatePluginContext(['Community B', 'payload']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: true,
        groupId: 'group-child-b',
        groupWid: 'child-b@g.us',
        remainingArgs: ['payload']
      });

    await expect(guard.authorize({
      ...privatePluginContext(['payload']),
      privateManagedTargetId: 'scope-child-b:community-b@g.us'
    }, privatePluginMetadata())).resolves.toMatchObject({
      allowed: true,
      groupId: 'group-child-b',
      groupWid: 'child-b@g.us',
      remainingArgs: ['payload']
    });
    await expect(guard.authorize({
      ...privatePluginContext(['payload']),
      privateManagedTargetId: 'scope-removed:community-removed@g.us'
    }, privatePluginMetadata())).resolves.toMatchObject({
      allowed: false,
      reasonKey: 'core.guard.privateManagedTargetUnavailable'
    });
  });

  it('uses human-readable subgroup qualifiers when private targets share a display name', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-child-a', groupId: 'group-child-a', unitId: 'scope-child-a' }),
        managedAccessRecord({ id: 'access-child-b', groupId: 'group-child-b', unitId: 'scope-child-b' })
      ],
      groups: [
        managedGroup({
          id: 'group-child-a',
          chatId: 'child-a@g.us',
          displayName: 'Child A',
          unitId: 'scope-child-a',
          linkedParentChatId: 'community-a@g.us'
        }),
        managedGroup({
          id: 'group-child-b',
          chatId: 'child-b@g.us',
          displayName: 'Child B',
          unitId: 'scope-child-b',
          linkedParentChatId: 'community-b@g.us'
        }),
        managedGroup({
          id: 'group-community-a',
          chatId: 'community-a@g.us',
          displayName: 'Community',
          unitId: 'scope-community-a'
        }),
        managedGroup({
          id: 'group-community-b',
          chatId: 'community-b@g.us',
          displayName: 'Community',
          unitId: 'scope-community-b'
        })
      ],
      enabledScopes: ['scope-child-a', 'scope-child-b']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(['payload']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: false,
        privateManagedTargetSelection: {
          choices: [
            { id: 'scope-child-a:community-a@g.us', label: 'Community — Child A' },
            { id: 'scope-child-b:community-b@g.us', label: 'Community — Child B' }
          ]
        }
      });

    await expect(guard.authorize(privatePluginContext(['Community — Child B', 'payload']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: true,
        groupId: 'group-child-b',
        groupWid: 'child-b@g.us',
        remainingArgs: ['payload']
      });
  });

  it('resolves a named private managed target from a target flag', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-alpha', groupId: 'group-alpha', unitId: 'scope-alpha' }),
        managedAccessRecord({ id: 'access-beta', groupId: 'group-beta', unitId: 'scope-beta' })
      ],
      groups: [
        managedGroup({ id: 'group-alpha', chatId: 'alpha@g.us', displayName: 'Alpha Group', unitId: 'scope-alpha' }),
        managedGroup({ id: 'group-beta', chatId: 'beta@g.us', displayName: 'Beta Group', unitId: 'scope-beta' })
      ],
      enabledScopes: ['scope-alpha', 'scope-beta']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      privatePluginContext(['--chat', 'Beta Group', 'payload']),
      privatePluginNamedTargetMetadata()
    )).resolves.toMatchObject({
      allowed: true,
      unitId: 'scope-beta',
      groupId: 'group-beta',
      groupWid: 'beta@g.us',
      targets: {
        chat: { id: 'Beta Group', source: 'flag' },
        unit: { id: 'scope-beta', source: 'current_unit' }
      },
      remainingArgs: ['payload']
    });
  });

  it('rejects an unmatched named private managed target instead of inferring another group', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-alpha', groupId: 'group-alpha', unitId: 'scope-alpha' }),
        managedAccessRecord({ id: 'access-beta', groupId: 'group-beta', unitId: 'scope-beta' })
      ],
      groups: [
        managedGroup({ id: 'group-alpha', chatId: 'alpha@g.us', displayName: 'Alpha Group', unitId: 'scope-alpha' }),
        managedGroup({ id: 'group-beta', chatId: 'beta@g.us', displayName: 'Beta Group', unitId: 'scope-beta' })
      ],
      enabledScopes: ['scope-alpha', 'scope-beta']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      privatePluginContext(['--chat', 'Missing Group', 'payload']),
      privatePluginNamedTargetMetadata()
    )).resolves.toMatchObject({
      allowed: false,
      reason: 'core.guard.privateManagedTargetUnavailable',
      remainingArgs: ['payload']
    });
  });

  it('denies candidates that fail the required group_admin access plane', async () => {
    // Planes come from the group's current WhatsApp roster: an admin is also a member, so the
    // plane an inferred candidate can fail is group_admin, for a plain member.
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-alpha-member', groupId: 'group-alpha', unitId: 'scope-alpha' })
      ],
      groups: [
        managedGroup({ id: 'group-alpha', chatId: 'alpha@g.us', displayName: 'Alpha', unitId: 'scope-alpha' })
      ],
      enabledScopes: ['scope-alpha']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(), privatePluginMetadata({ requiredAccessPlane: 'group_admin' })))
      .resolves.toMatchObject({
        allowed: false,
        reason: 'core.guard.commandPlaneUnauthorized'
      });
  });

  it('denies managed plugin group commands when access is not current managed membership', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({
          id: 'access-role-member',
          groupId: 'group-child',
          unitId: 'scope-1',
          plane: KnownAccessPlane.GROUP_MEMBER,
          sourceKind: 'ROLE_ASSIGNMENT' as KnownAccessSourceKind
        })
      ],
      groups: [
        managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
      ],
      enabledScopes: ['scope-1']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(groupContext(), resolveCommandMetadata({
      plane: 'group_operation',
      pluginId: 'official.relay',
      requiresManagedGroup: true,
      requiredAccessPlane: 'group_member',
      mutation: 'none'
    }))).resolves.toMatchObject({
      // A role-derived record is not roster membership, so it no longer confers the group_member plane.
      allowed: false,
      reason: 'core.guard.commandPlaneUnauthorized'
    });
  });

  it('excludes plugin-disabled scopes from private target inference', async () => {
    const db = privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-alpha', groupId: 'group-alpha', unitId: 'scope-alpha' }),
        managedAccessRecord({ id: 'access-beta', groupId: 'group-beta', unitId: 'scope-beta' })
      ],
      groups: [
        managedGroup({ id: 'group-alpha', chatId: 'alpha@g.us', displayName: 'Alpha', unitId: 'scope-alpha' }),
        managedGroup({ id: 'group-beta', chatId: 'beta@g.us', displayName: 'Beta', unitId: 'scope-beta' })
      ],
      enabledScopes: ['scope-beta']
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(privatePluginContext(['payload']), privatePluginMetadata()))
      .resolves.toMatchObject({
        allowed: true,
        unitId: 'scope-beta',
        groupId: 'group-beta',
        groupWid: 'beta@g.us',
        remainingArgs: ['payload']
      });
  });
});

describe('CommandGuard handler-owned private scope authorization', () => {
  it('defers private managed-group, plugin, membership, and permission checks to the plugin handler', async () => {
    const db = privateManagedDb({
      accessRecords: [],
      groups: [],
      enabledScopes: []
    });
    const guard = new CommandGuard(db as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      privatePluginContext(['--album', 'summer-2026', 'remaining']),
      handlerAuthorizedPrivatePluginMetadata({
        targets: [{ kind: 'record', name: 'album', flag: 'album', required: true }]
      })
    )).resolves.toMatchObject({
      allowed: true,
      unitId: 'scope-global',
      targets: {
        album: {
          kind: 'record',
          id: 'summer-2026',
          source: 'flag'
        }
      },
      remainingArgs: ['remaining']
    });

    expect(db.identityAccessRecord.findMany).not.toHaveBeenCalled();
    expect(db.pluginInstance.findFirst).not.toHaveBeenCalled();
  });

  it('keeps private target syntax validation before handing authorization to the plugin', async () => {
    const guard = new CommandGuard(privateManagedDb({
      accessRecords: [],
      groups: [],
      enabledScopes: []
    }) as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      privatePluginContext([]),
      handlerAuthorizedPrivatePluginMetadata({
        targets: [{ kind: 'record', name: 'album', flag: 'album', required: true }]
      })
    )).resolves.toMatchObject({
      allowed: false,
      reasonKey: 'core.guard.missingRequiredTargetWithFlag',
      reasonParams: { targetName: 'album', flag: 'album' }
    });
  });

  it('does not defer non-scope access-plane checks in private chat', async () => {
    const guard = new CommandGuard(privateManagedDb({
      accessRecords: [],
      groups: [],
      enabledScopes: []
    }) as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      privatePluginContext(),
      handlerAuthorizedPrivatePluginMetadata({ requiredAccessPlane: 'bot_admin' })
    )).resolves.toMatchObject({
      allowed: false,
      reasonKey: 'core.guard.commandPlaneUnauthorized'
    });
  });

  it('uses the normal managed-group membership guard in group chat', async () => {
    const guard = new CommandGuard(privateManagedDb({
      accessRecords: [],
      groups: [
        managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
      ],
      enabledScopes: ['scope-1']
    }) as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      groupContext(),
      handlerAuthorizedPrivatePluginMetadata()
    )).resolves.toMatchObject({
      allowed: false,
      reasonKey: 'core.guard.currentManagedGroupMembershipRequired'
    });
  });

  it('uses the normal plugin-enabled guard in group chat', async () => {
    const guard = new CommandGuard(privateManagedDb({
      accessRecords: [
        managedAccessRecord({ id: 'access-child', groupId: 'group-child', unitId: 'scope-1' })
      ],
      groups: [
        managedGroup({ id: 'group-child', chatId: 'child@g.us', displayName: 'Child', unitId: 'scope-1' })
      ],
      enabledScopes: []
    }) as never, 'test-bot', 'test-bot');

    await expect(guard.authorize(
      groupContext(),
      handlerAuthorizedPrivatePluginMetadata()
    )).resolves.toMatchObject({
      allowed: false,
      reasonKey: 'core.guard.pluginDisabled'
    });
  });
});

function principalDb(input: {
  boundOwner: unknown | ((args: unknown) => unknown);
  activeSubownerIdentity: unknown;
}) {
  return {
    botProfile: {
      findFirst: vi.fn(async () => ({ id: 'scope-1' }))
    },
    whatsAppSession: {
      findFirst: vi.fn(async (args) =>
        typeof input.boundOwner === 'function' ? input.boundOwner(args) : input.boundOwner
      )
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = input.activeSubownerIdentity as { id?: string } | null;
        return row?.id === where.id ? row : null;
      })
    }
  };
}

function permissionDb(input: {
  identity: ReturnType<typeof identity>;
  botAdminAccessRecord?: boolean | undefined;
}) {
  return {
    botProfile: {
      findFirst: vi.fn(async () => ({ id: 'scope-global' }))
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
        if (where.id === input.identity.id || where.wid === input.identity.wid) {
          return input.identity;
        }
        return null;
      }),
      findFirst: vi.fn(async ({ where }: { where: { wid?: { in?: string[] } } }) => {
        if (where.wid?.in?.includes(input.identity.wid)) {
          return input.identity;
        }
        return null;
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null)
    },
    whatsAppSession: {
      findFirst: vi.fn(async () => null)
    },
    whatsAppAccount: {
      findFirst: vi.fn(async () => null)
    },
    roleAssignment: {
      findMany: vi.fn(async () => [])
    },
    permissionOverride: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [])
    },
    identityAccessRecord: {
      findMany: vi.fn(async () =>
        input.botAdminAccessRecord ? [{ id: 'access-1', plane: 'BOT_ADMIN' }] : []
      ),
      findFirst: vi.fn(async () =>
        input.botAdminAccessRecord ? { id: 'access-1', plane: 'BOT_ADMIN' } : null
      )
    },
    permission: {
      findUnique: vi.fn(async ({ where }: { where: { action: string } }) => ({
        id: `permission-${where.action}`,
        action: where.action
      }))
    },
    pluginInstance: {
      findUnique: vi.fn(async () => null)
    }
  };
}

function permissionMetadata() {
  return {
    plane: 'system' as const,
    interaction: 'private_same_chat' as const,
    permission: 'permission.inspect',
    auditAction: 'scope.inspect',
    mutation: 'none' as const
  };
}

function botAdminPermissionMetadata() {
  return {
    ...permissionMetadata(),
    plane: 'bot_admin' as const,
    requiredAccessPlane: 'bot_admin' as const
  };
}

function privatePluginMetadata(overrides: Partial<Parameters<typeof resolveCommandMetadata>[0]> = {}) {
  return resolveCommandMetadata({
    plane: 'group_operation',
    invocation: 'private_only',
    conversation: 'same_chat',
    pluginId: 'official.relay',
    requiresManagedGroup: true,
    requiredAccessPlane: 'group_member',
    privateManagedTarget: {
      mode: 'infer_group_or_community',
      explicitArgPosition: 0,
      collapseCommunities: true
    },
    mutation: 'durable',
    ...overrides
  });
}

function privatePluginNamedTargetMetadata() {
  return resolveCommandMetadata({
    plane: 'group_operation',
    invocation: 'private_only',
    conversation: 'same_chat',
    pluginId: 'official.relay',
    requiresManagedGroup: true,
    requiredAccessPlane: 'group_member',
    privateManagedTarget: {
      mode: 'infer_group_or_community',
      explicitTargetName: 'chat',
      collapseCommunities: true
    },
    targets: [
      { kind: 'group', name: 'chat', flag: 'chat' },
      { kind: 'unit', flag: ['unit', 'unit-id'], fallback: 'current_unit' }
    ],
    mutation: 'durable'
  });
}

function handlerAuthorizedPrivatePluginMetadata(
  overrides: Partial<Parameters<typeof resolveCommandMetadata>[0]> = {}
) {
  return resolveCommandMetadata({
    plane: 'group_operation',
    interaction: 'either_same_chat',
    pluginId: 'official.relay',
    privateUnitAuthorization: 'handler',
    permission: 'relay.send',
    requiresManagedGroup: true,
    requiresCurrentManagedGroupMembership: true,
    mutation: 'durable',
    ...overrides
  });
}

interface PrivateManagedAccessRecord {
  id: string;
  identityId: string;
  plane: KnownAccessPlane;
  sourceKind: KnownAccessSourceKind;
  unitId: string;
  groupId: string;
  active: boolean;
}

interface PrivateManagedGroup {
  id: string;
  whatsAppAccountId: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: EnrollmentStatus;
  managementMode: ManagementMode;
  communityMetadata: { linkedParentChatId: string | null } | null;
  coverage: Array<{ botProfileId: string }>;
}

function privateManagedDb(input: {
  accessRecords: PrivateManagedAccessRecord[];
  groups: PrivateManagedGroup[];
  enabledScopes: string[];
}) {
  const testIdentity = identity({ id: 'identity-user', wid: 'user@c.us' });
  const groupsById = new Map(input.groups.map((group) => [group.id, group]));
  const groupsByChatId = new Map(input.groups.map((group) => [group.chatId, group]));
  const scopes = new Map<string, { id: string; parentProfileId: string | null; whatsAppAccountId: string }>();
  scopes.set('scope-global', { id: 'scope-global', parentProfileId: null, whatsAppAccountId: 'test-bot' });
  for (const group of input.groups) {
    for (const scope of group.coverage) {
      scopes.set(scope.botProfileId, { id: scope.botProfileId, parentProfileId: null, whatsAppAccountId: 'test-bot' });
    }
  }

  const links = input.groups.flatMap(group => group.coverage.map(profile => ({
    chatId: group.chatId, unitId: profile.botProfileId
  })));
  const unitRows = (id: string) => links.filter(link => link.unitId === id);
  const unit = ({ where }: { where: { id: string } }) => scopes.has(where.id)
    ? { id: where.id, name: where.id, rootChatId: null, chats: unitRows(where.id) } : null;
  return {
    unitAuthority: { findUnique: async ({ where }: { where: { unitId: string } }) =>
      unitRows(where.unitId).length ? { soloBotId: 'b', defaultProfileId: where.unitId, specialists: [] } : null },
    bot: { findMany: async () => [{ id: 'b', account: { runtimeBinding: { id: 'test-bot' } } }] },
    unitCoverage: {
      findFirst: async ({ where }: { where: { group: { chatId: string } } }) => groupsByChatId.get(where.group.chatId)?.coverage[0],
      findMany: async () => links.map(({ unitId, chatId }) => ({ unitId, botProfileId: unitId, unit: { name: unitId }, group: { chatId } }))
    },
    unit: { findFirst: vi.fn(unit), findUnique: vi.fn(unit) },
    unitChat: {
      findUnique: vi.fn(async ({ where }: { where: { chatId: string } }) => links.find(link => link.chatId === where.chatId) ?? null),
      findMany: vi.fn(async ({ where }: { where: { unitId: string } }) => unitRows(where.unitId))
    },
    botProfile: {
      findFirst: vi.fn(async ({ where }: { where: { id?: string; kind?: string } }) => {
        if (where.kind === 'GLOBAL') {
          return scopes.get('scope-global');
        }
        return where.id ? scopes.get(where.id) ?? null : null;
      })
    },
    waIdentity: {
      findMany: vi.fn(async () => [{ id: testIdentity.id }]),
      findFirst: vi.fn(async () => ({ ...testIdentity, subowners: [], aliases: [{ wid: testIdentity.wid }] })),
      findUnique: vi.fn(async ({ where, include }: {
        where: { id?: string; wid?: string };
        include?: { aliases?: unknown; subowners?: unknown };
      }) => {
        if (where.id !== testIdentity.id && where.wid !== testIdentity.wid) {
          return null;
        }
        return include
          ? { ...testIdentity, subowners: [], aliases: [{ wid: testIdentity.wid }] }
          : testIdentity;
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async ({ where, include }: {
        where: { wid: string };
        include?: { identity?: boolean };
      }) => {
        if (where.wid !== testIdentity.wid) {
          return null;
        }
        const alias = { identityId: testIdentity.id, wid: testIdentity.wid };
        return include?.identity ? { ...alias, identity: testIdentity } : alias;
      }),
      findFirst: vi.fn(async () => null)
    },
    whatsAppSession: {
      findFirst: vi.fn(async () => null)
    },
    whatsAppAccount: {
      findFirst: vi.fn(async () => null)
    },
    roleAssignment: {
      findMany: vi.fn(async () => [])
    },
    permissionOverride: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [])
    },
    identityAccessRecord: {
      findMany: vi.fn(async (args: {
        where: {
          identityId?: string | { in?: string[] };
          active?: boolean;
          sourceKind?: { in?: KnownAccessSourceKind[] };
          group?: { is?: { enrollmentStatus?: EnrollmentStatus; runtimeBindingId?: string } };
          AND?: Array<{ OR: Array<{ unitId?: string | null; groupId?: string | null }> }>;
        };
        include?: { group?: unknown };
      }) => input.accessRecords
        .filter((record) => accessRecordMatches(record, args.where, groupsById))
        .map((record) => args.include?.group ? { ...record, group: groupsById.get(record.groupId) ?? null } : record)),
      findFirst: vi.fn(async () => null)
    },
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: {
        where: { runtimeBindingId_chatId: { chatId: string } };
      }) => groupsByChatId.get(where.runtimeBindingId_chatId.chatId) ?? null),
      // By chat IDs, or every enrolled group of the binding (effective-scope group resolution).
      findMany: vi.fn(async ({ where, orderBy }: {
        where: { chatId?: { in: string[] }; runtimeBindingId?: string; enrollmentStatus?: EnrollmentStatus };
        orderBy?: { id?: 'asc' };
      }) =>
        (where.chatId
          ? where.chatId.in
            .map((chatId) => groupsByChatId.get(chatId))
            .filter((group): group is PrivateManagedGroup => Boolean(group))
          : input.groups)
          .filter((group) => !where.runtimeBindingId || group.whatsAppAccountId === where.runtimeBindingId)
          .filter((group) => !where.enrollmentStatus || group.enrollmentStatus === where.enrollmentStatus)
          .sort((a, b) => orderBy?.id === 'asc' ? a.id.localeCompare(b.id) : 0)
      )
    },
    pluginInstance: {
      findFirst: vi.fn(async ({ where }: { where: { botProfileId?: string | { in?: string[] } } }) => {
        const unitIds = typeof where.botProfileId === 'string' ? [where.botProfileId] : where.botProfileId?.in ?? [];
        return unitIds.some((unitId) => input.enabledScopes.includes(unitId))
          ? { id: 'plugin-instance', pluginId: 'official.relay' }
          : null;
      })
    }
  };
}

function accessRecordMatches(
  record: PrivateManagedAccessRecord,
  where: {
    identityId?: string | { in?: string[] };
    active?: boolean;
    sourceKind?: { in?: KnownAccessSourceKind[] };
    group?: { is?: { id?: string; chatId?: string; enrollmentStatus?: EnrollmentStatus; runtimeBindingId?: string } };
    AND?: Array<{ OR: Array<{ unitId?: string | null; groupId?: string | null }> }>;
  },
  groupsById: Map<string, PrivateManagedGroup>
): boolean {
  if (typeof where.identityId === 'string' && record.identityId !== where.identityId) {
    return false;
  }
  if (typeof where.identityId === 'object' && where.identityId.in && !where.identityId.in.includes(record.identityId)) {
    return false;
  }
  if (where.active !== undefined && record.active !== where.active) {
    return false;
  }
  if (where.sourceKind?.in && !where.sourceKind.in.includes(record.sourceKind)) {
    return false;
  }
  if (where.group?.is) {
    const group = groupsById.get(record.groupId);
    if (!group) {
      return false;
    }
    if (where.group.is.runtimeBindingId && group.whatsAppAccountId !== where.group.is.runtimeBindingId) {
      return false;
    }
    if ('id' in where.group.is && where.group.is.id && group.id !== where.group.is.id) {
      return false;
    }
    if ('chatId' in where.group.is && where.group.is.chatId && group.chatId !== where.group.is.chatId) {
      return false;
    }
    if (where.group.is.enrollmentStatus && group.enrollmentStatus !== where.group.is.enrollmentStatus) {
      return false;
    }
  }
  return (where.AND ?? []).every((filter) =>
    filter.OR.some((candidate) =>
      ('unitId' in candidate && candidate.unitId === record.unitId) ||
      ('groupId' in candidate && candidate.groupId === record.groupId)
    )
  );
}

function managedAccessRecord(input: {
  id: string;
  groupId: string;
  unitId: string;
  identityId?: string | undefined;
  plane?: KnownAccessPlane | undefined;
  sourceKind?: KnownAccessSourceKind | undefined;
}): PrivateManagedAccessRecord {
  return {
    id: input.id,
    identityId: input.identityId ?? 'identity-user',
    plane: input.plane ?? KnownAccessPlane.GROUP_MEMBER,
    sourceKind: input.sourceKind ?? KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
    unitId: input.unitId,
    groupId: input.groupId,
    active: true
  };
}

function managedGroup(input: {
  id: string;
  chatId: string;
  displayName: string;
  unitId: string;
  linkedParentChatId?: string | undefined;
}): PrivateManagedGroup {
  return {
    id: input.id,
    whatsAppAccountId: 'test-bot',
    chatId: input.chatId,
    displayName: input.displayName,
    enrollmentStatus: EnrollmentStatus.ENROLLED,
    managementMode: ManagementMode.MANAGE,
    communityMetadata: input.linkedParentChatId
      ? { linkedParentChatId: input.linkedParentChatId }
      : null,
    coverage: [{ botProfileId: input.unitId }]
  };
}

function identity(input: { id: string; wid: string }) {
  return {
    id: input.id,
    wid: input.wid,
    displayName: null,
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    aliases: [],
    subowner: null
  };
}

function privatePluginContext(args: string[] = []) {
  const base = context({
    actor: { wid: 'user@c.us', addresses: ['user@c.us'], fromMe: false }
  });
  return {
    ...base,
    command: {
      namespace: 'relay',
      subcommand: 'send',
      args,
      rawArgs: ['send', ...args].join(' '),
      mentions: [],
      rawBody: ['/relay', 'send', ...args].join(' ')
    }
  };
}

function context(input: {
  actor?: { wid: string; addresses: string[]; fromMe: boolean; identityId?: string | undefined } | undefined;
} = {}) {
  const rawActor = input.actor ?? { wid: 'user@c.us', addresses: ['user@c.us'], fromMe: false };
  const actorIdentityId = rawActor.identityId ?? testActorIdentityId(rawActor.wid);
  const actorAddress = identityAddressResolution(
    rawActor.wid,
    rawActor.addresses,
    rawActor.wid,
    undefined,
    actorIdentityId
  );
  return {
    message: message(),
    command: {
      namespace: 'test',
      subcommand: 'principal',
      args: [],
      rawArgs: 'principal',
      mentions: [],
      rawBody: '/test principal'
    },
    transport: new MockTransportAdapter(),
    actor: {
      wid: actorAddress.canonicalWid,
      identityAddress: actorAddress,
      fromMe: rawActor.fromMe
    },
    locale: 'en',
    t: (key: string) => key
  };
}

function testActorIdentityId(wid: string): string {
  if (wid.includes('subowner')) return 'identity-subowner';
  if (wid.includes('owner')) return 'identity-owner';
  if (wid.includes('admin')) return 'identity-admin';
  return 'identity-user';
}

function groupContext() {
  return {
    ...context(),
    message: groupMessage()
  };
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'user@c.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/test principal',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function groupMessage(): NormalizedMessage {
  return {
    ...message(),
    chatId: 'child@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    context: 'group'
  };
}
