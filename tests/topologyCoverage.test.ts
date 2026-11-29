import { EnrollmentStatus, ManagementMode, ScopeKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import {
  legacyTopologyCoverageDecision,
  sameTopologyCoverageDecision,
  validateTopologyCoverageDecision,
  type TopologyCoverageOwner,
  type TopologyCoverageProvider,
  type TopologyCoverageRoot
} from '../src/platform/governance/groups/topologyCoverage';
import { createPluginTopologyCoverageProvider } from '../src/platform/pluginRuntime/runtime/pluginTopologyCoverage';
import { planTopologyCoverageMigration } from '../src/platform/governance/groups/topologyCoverageMigration';

const ROOT_CHAT = '120363111111111111@g.us';
const CHILD_CHAT = '120363222222222222@g.us';
const PLUGIN = 'official.community-admin';

const root: TopologyCoverageRoot = {
  id: 'root-group',
  chatId: ROOT_CHAT,
  displayName: 'Ops Community',
  managementMode: ManagementMode.MANAGE,
  attachedScopes: [
    { id: 'scope-community', name: 'Ops', kind: ScopeKind.COMMUNITY_LIKE },
    { id: 'scope-standalone', name: 'Solo', kind: ScopeKind.STANDALONE_GROUP }
  ]
};

describe('topology coverage decisions', () => {
  it('reproduces the legacy policy rule', () => {
    const discovered = { enrollmentStatus: EnrollmentStatus.DISCOVERED };
    expect(legacyTopologyCoverageDecision({ child: discovered, root, policy: null })).toBeUndefined();
    expect(legacyTopologyCoverageDecision({ child: discovered, root, policy: { enabled: true } })).toEqual({
      scopeIds: ['scope-community'],
      enroll: true,
      managementMode: 'inherit-root'
    });
    expect(legacyTopologyCoverageDecision({ child: discovered, root, policy: { enabled: false } })).toEqual({
      scopeIds: [],
      enroll: false,
      managementMode: 'keep'
    });
    expect(legacyTopologyCoverageDecision({
      child: { enrollmentStatus: EnrollmentStatus.IGNORED },
      root,
      policy: { enabled: true }
    })?.scopeIds).toEqual([]);
    expect(legacyTopologyCoverageDecision({
      child: { enrollmentStatus: EnrollmentStatus.LEFT },
      root,
      policy: { enabled: true }
    })).toBeUndefined();
    expect(legacyTopologyCoverageDecision({
      child: discovered,
      root: { ...root, attachedScopes: [] },
      policy: { enabled: true }
    })?.scopeIds).toEqual([]);
  });

  it('enforces the root scopes and blocked groups on plugin decisions', () => {
    const child = { enrollmentStatus: EnrollmentStatus.DISCOVERED };
    expect(validateTopologyCoverageDecision({ attachScopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }, { child, root }))
      .toEqual({ ok: true, decision: { scopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' } });
    expect(validateTopologyCoverageDecision({ attachScopeIds: ['scope-elsewhere'] }, { child, root }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('scope-elsewhere') });
    expect(validateTopologyCoverageDecision({ attachScopeIds: 'scope-community' }, { child, root })).toMatchObject({ ok: false });
    expect(validateTopologyCoverageDecision({ attachScopeIds: [], managementMode: 'take-over' }, { child, root })).toMatchObject({ ok: false });
    expect(validateTopologyCoverageDecision(undefined, { child, root }))
      .toEqual({ ok: true, decision: { scopeIds: [], enroll: false, managementMode: 'keep' } });
    expect(validateTopologyCoverageDecision(
      { attachScopeIds: ['scope-community'], enroll: true },
      { child: { enrollmentStatus: EnrollmentStatus.LEFT }, root }
    )).toEqual({ ok: true, decision: { scopeIds: [], enroll: false, managementMode: 'keep' } });
  });

  it('compares decisions by their effect', () => {
    const covered = { scopeIds: ['b', 'a'], enroll: true, managementMode: 'inherit-root' as const };
    expect(sameTopologyCoverageDecision(covered, { scopeIds: ['a', 'b'], enroll: true, managementMode: 'inherit-root' })).toBe(true);
    expect(sameTopologyCoverageDecision(covered, { ...covered, enroll: false })).toBe(false);
    expect(sameTopologyCoverageDecision({ scopeIds: [], enroll: false, managementMode: 'keep' }, { scopeIds: [], enroll: true, managementMode: 'inherit-root' })).toBe(true);
    expect(sameTopologyCoverageDecision(undefined, undefined)).toBe(true);
    expect(sameTopologyCoverageDecision(undefined, covered)).toBe(false);
  });
});

function childDb(input: {
  policy?: { enabled: boolean } | null;
  existingDerived?: Array<Record<string, unknown>>;
  childStatus?: EnrollmentStatus;
} = {}) {
  const writes: Array<{ op: string; args: unknown }> = [];
  const db = {
    groupRegistry: {
      upsert: vi.fn(async () => ({ id: 'child-group' })),
      findUnique: vi.fn(async ({ where }: { where: { id?: string; runtimeBindingId_chatId?: { chatId: string } } }) => {
        if (where.id === 'child-group') {
          return {
            id: 'child-group',
            chatId: CHILD_CHAT,
            displayName: 'Child',
            enrollmentStatus: input.childStatus ?? EnrollmentStatus.DISCOVERED,
            managementMode: ManagementMode.OBSERVE
          };
        }
        if (where.runtimeBindingId_chatId?.chatId === ROOT_CHAT) {
          return {
            id: 'root-group',
            chatId: ROOT_CHAT,
            displayName: 'Ops Community',
            enrollmentStatus: EnrollmentStatus.ENROLLED,
            managementMode: ManagementMode.MANAGE,
            communityPolicy: input.policy === undefined ? { enabled: true } : input.policy,
            scopes: root.attachedScopes.map((scope) => ({ scope }))
          };
        }
        return null;
      }),
      update: vi.fn(async (args: unknown) => {
        writes.push({ op: 'groupRegistry.update', args });
        return {};
      })
    },
    groupCommunityMetadata: {
      upsert: vi.fn(async () => ({
        linkedParentChatId: ROOT_CHAT,
        isCommunity: false,
        isCommunityAnnounce: false,
        metadataSource: 'chat.groupMetadata',
        observedAt: new Date('2026-11-29T10:00:00.000Z')
      }))
    },
    groupDiscoverySuppression: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 }))
    },
    runtimeBinding: { upsert: vi.fn(async () => ({})), findUnique: vi.fn(async () => ({ id: 'test-bot' })) },
    whatsAppAccount: { upsert: vi.fn(async () => ({})), findUnique: vi.fn(async () => ({ id: 'test-bot' })) },
    scopeGroup: {
      findMany: vi.fn(async () => input.existingDerived ?? []),
      upsert: vi.fn(async (args: unknown) => {
        writes.push({ op: 'scopeGroup.upsert', args });
        return {};
      }),
      update: vi.fn(async (args: unknown) => {
        writes.push({ op: 'scopeGroup.update', args });
        return {};
      }),
      delete: vi.fn(async (args: unknown) => {
        writes.push({ op: 'scopeGroup.delete', args });
        return {};
      })
    },
    topologyCoverageShadowDecision: {
      create: vi.fn(async (args: unknown) => {
        writes.push({ op: 'shadow.create', args });
        return {};
      })
    },
    topologyCoverageRequest: {
      create: vi.fn(async (args: unknown) => {
        writes.push({ op: 'request.create', args });
        return {};
      })
    }
  };
  return { db, writes };
}

async function registerChild(manager: GroupManager) {
  // The announcement path runs the same coverage writer without a status readback.
  await manager.registerCommunityAnnouncementGroup(ROOT_CHAT, CHILD_CHAT, 'Child');
}

function managerFor(db: unknown, owner: TopologyCoverageOwner, provider?: TopologyCoverageProvider, extra: Record<string, unknown> = {}) {
  const audit = { record: vi.fn(async () => undefined) };
  const onGroupScopeCovered = vi.fn();
  const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', {
    onGroupScopeCovered,
    topologyCoverageOwner: async () => owner,
    ...(provider ? { topologyCoverage: provider } : {}),
    ...extra
  });
  return { manager, audit, onGroupScopeCovered };
}

function providerReturning(outcome: Awaited<ReturnType<TopologyCoverageProvider['decide']>>): TopologyCoverageProvider {
  return {
    decide: vi.fn(async () => outcome),
    readPolicy: vi.fn(async () => ({ enabled: true, authorized: true, pluginId: PLUGIN })),
    changePolicy: vi.fn(async () => ({ enabled: true, authorized: true, pluginId: PLUGIN }))
  };
}

describe('GroupManager coverage writers', () => {
  it('applies a plugin decision through the host writer and records the plugin as source', async () => {
    const { db, writes } = childDb({ policy: null });
    const provider = providerReturning({
      kind: 'decided',
      pluginId: PLUGIN,
      decision: { scopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    const { manager, onGroupScopeCovered } = managerFor(db, 'plugin', provider);

    await registerChild(manager);

    expect(provider.decide).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'child-registered', dryRun: false }));
    expect(writes).toContainEqual({
      op: 'groupRegistry.update',
      args: { where: { id: 'child-group' }, data: { enrollmentStatus: EnrollmentStatus.ENROLLED, managementMode: ManagementMode.MANAGE } }
    });
    expect(db.scopeGroup.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ scopeId: 'scope-community', derivedByPluginId: PLUGIN, inheritedFromCommunityGroupId: 'root-group' }),
      update: { inheritedFromCommunityGroupId: 'root-group', derivedByPluginId: PLUGIN }
    }));
    expect(onGroupScopeCovered).toHaveBeenCalledWith(expect.objectContaining({ scopeId: 'scope-community', derivedByPluginId: PLUGIN }));
  });

  it('denies coverage when the provider fails and keeps existing links', async () => {
    const { db, writes } = childDb();
    const provider = providerReturning({ kind: 'denied', pluginId: PLUGIN, reason: 'timed out' });
    const { manager, audit } = managerFor(db, 'plugin', provider);

    await registerChild(manager);

    expect(writes.filter((write) => write.op !== 'request.create')).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.coverage.denied',
      metadataJson: { reason: 'timed out' }
    }));
  });

  it('leaves the links of a group the bot has left untouched under every writer', async () => {
    for (const owner of ['legacy', 'shadow', 'plugin'] as const) {
      const { db, writes } = childDb({ childStatus: EnrollmentStatus.LEFT });
      const provider = providerReturning({ kind: 'decided', pluginId: PLUGIN, decision: { scopeIds: [], enroll: false, managementMode: 'keep' } });
      const { manager } = managerFor(db, owner, provider);

      await registerChild(manager);

      expect(writes).toEqual([]);
      expect(provider.decide).not.toHaveBeenCalled();
    }
  });

  it('ignores the legacy policy row once a plugin owns coverage', async () => {
    const { db, writes } = childDb({ policy: { enabled: true } });
    const { manager } = managerFor(db, 'plugin', providerReturning({ kind: 'not-authorized' }));

    await registerChild(manager);

    expect(writes).toEqual([]);
  });

  it('queues root work for the runtime when plugins are not loaded in this process', async () => {
    const { db, writes } = childDb();
    const { manager } = managerFor(db, 'plugin');

    await registerChild(manager);

    expect(writes).toEqual([{
      op: 'request.create',
      args: { data: { runtimeBindingId: 'test-bot', rootChatId: ROOT_CHAT, reason: `child:${CHILD_CHAT}` } }
    }]);
  });

  it('writes with the legacy rule in shadow mode and records the plugin answer without applying it', async () => {
    const { db, writes } = childDb({ policy: { enabled: true } });
    const provider = providerReturning({
      kind: 'decided',
      pluginId: PLUGIN,
      decision: { scopeIds: ['scope-community', 'scope-standalone'], enroll: true, managementMode: 'inherit-root' }
    });
    const { manager } = managerFor(db, 'shadow', provider);

    await registerChild(manager);

    expect(provider.decide).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
    const upserts = writes.filter((write) => write.op === 'scopeGroup.upsert');
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.args).toMatchObject({ create: { scopeId: 'scope-community' } });
    expect((upserts[0]!.args as { create: Record<string, unknown> }).create.derivedByPluginId).toBeUndefined();
    expect(db.topologyCoverageShadowDecision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ matched: false, pluginId: PLUGIN, childGroupId: 'child-group', rootGroupId: 'root-group' })
    });
  });

  it('records a matching shadow answer once per process', async () => {
    const { db } = childDb({ policy: { enabled: true } });
    const provider = providerReturning({
      kind: 'decided',
      pluginId: PLUGIN,
      decision: { scopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    const { manager } = managerFor(db, 'shadow', provider);

    await registerChild(manager);
    await registerChild(manager);

    expect(provider.decide).toHaveBeenCalledTimes(2);
    expect(db.topologyCoverageShadowDecision.create).toHaveBeenCalledTimes(1);
    expect(db.topologyCoverageShadowDecision.create).toHaveBeenCalledWith({ data: expect.objectContaining({ matched: true }) });
  });
});

describe('plugin topology coverage provider', () => {
  const request = {
    child: {
      id: 'child-group',
      chatId: CHILD_CHAT,
      displayName: 'Child',
      enrollmentStatus: EnrollmentStatus.DISCOVERED,
      managementMode: ManagementMode.OBSERVE
    },
    root,
    trigger: 'event' as const,
    dryRun: false
  };

  function providerWith(grants: Array<{ pluginId: string; enabled: boolean }>, answer: unknown) {
    const dispatcher = {
      resolveTopologyCoverage: vi.fn(async () => answer as never),
      readTopologyCoveragePolicy: vi.fn(async () => ({ kind: 'answered' as const, value: { enabled: true } })),
      changeTopologyCoveragePolicy: vi.fn(async () => ({ kind: 'answered' as const, value: { enabled: true } }))
    };
    const db = {
      topologyCoverageGrant: {
        findMany: vi.fn(async () => grants.map((grant, index) => ({
          id: `grant-${index}`,
          rootGroupId: 'root-group',
          runtimeBindingId: 'test-bot',
          createdAt: new Date(index),
          updatedAt: new Date(index),
          source: 'operator',
          ...grant
        })))
      }
    };
    const provider = createPluginTopologyCoverageProvider({
      db: db as never,
      runtimeBindingId: 'test-bot',
      dispatcher: () => dispatcher as never,
      ownerPluginId: async () => PLUGIN
    });
    return { provider, dispatcher };
  }

  it('asks no plugin without an operator grant', async () => {
    const { provider, dispatcher } = providerWith([], undefined);
    await expect(provider.decide(request)).resolves.toEqual({ kind: 'not-authorized' });
    expect(dispatcher.resolveTopologyCoverage).not.toHaveBeenCalled();
  });

  it('withdraws without asking when the grant is disabled', async () => {
    const { provider, dispatcher } = providerWith([{ pluginId: PLUGIN, enabled: false }], undefined);
    await expect(provider.decide(request)).resolves.toEqual({ kind: 'withdrawn', pluginId: PLUGIN });
    expect(dispatcher.resolveTopologyCoverage).not.toHaveBeenCalled();
  });

  it('sends a bounded envelope and validates the answer', async () => {
    const { provider, dispatcher } = providerWith([{ pluginId: PLUGIN, enabled: true }], {
      kind: 'answered',
      value: { attachScopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    await expect(provider.decide(request)).resolves.toEqual({
      kind: 'decided',
      pluginId: PLUGIN,
      decision: { scopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    const [pluginId, envelope] = dispatcher.resolveTopologyCoverage.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(pluginId).toBe(PLUGIN);
    expect(envelope).toMatchObject({
      trigger: 'event',
      dryRun: false,
      child: { groupId: 'child-group', chatId: CHILD_CHAT },
      root: {
        groupId: 'root-group',
        attachedScopes: [
          { scopeId: 'scope-community', name: 'Ops', collectionKind: ScopeKind.COMMUNITY_LIKE },
          { scopeId: 'scope-standalone', name: 'Solo', collectionKind: ScopeKind.STANDALONE_GROUP }
        ]
      }
    });
    expect(JSON.stringify(envelope)).not.toContain('body');
  });

  it('denies on a failed, unavailable or out-of-bounds provider', async () => {
    await expect(providerWith([{ pluginId: PLUGIN, enabled: true }], { kind: 'failed', reason: 'timed out after 3000 ms' }).provider.decide(request))
      .resolves.toEqual({ kind: 'denied', pluginId: PLUGIN, reason: 'timed out after 3000 ms' });
    await expect(providerWith([{ pluginId: PLUGIN, enabled: true }], { kind: 'unavailable', reason: 'not loaded' }).provider.decide(request))
      .resolves.toMatchObject({ kind: 'denied' });
    await expect(providerWith([{ pluginId: PLUGIN, enabled: true }], { kind: 'answered', value: { attachScopeIds: ['other'] } }).provider.decide(request))
      .resolves.toMatchObject({ kind: 'denied', reason: expect.stringContaining('other') });
  });
});

describe('topology coverage migration plan', () => {
  it('reports every policy, unmapped roots and derived-link drift', async () => {
    const db = {
      topologyCoverageOwnership: { findUnique: vi.fn(async () => null) },
      communityInheritancePolicy: {
        findMany: vi.fn(async () => [
          {
            id: 'policy-mapped',
            enabled: true,
            communityGroup: {
              id: 'root-group',
              chatId: ROOT_CHAT,
              displayName: 'Ops Community',
              managementMode: ManagementMode.MANAGE,
              scopes: [{ scope: { id: 'scope-community', name: 'Ops', kind: ScopeKind.COMMUNITY_LIKE } }]
            }
          },
          {
            id: 'policy-unmapped',
            enabled: true,
            communityGroup: {
              id: 'root-unmapped',
              chatId: '120363999999999999@g.us',
              displayName: 'Testing community',
              managementMode: ManagementMode.MANAGE,
              scopes: []
            }
          }
        ])
      },
      scopeGroup: {
        findMany: vi.fn(async () => [
          { groupId: 'child-a', scopeId: 'scope-community', directlyAttached: true, inheritedFromCommunityGroupId: 'root-group' },
          { groupId: 'child-left', scopeId: 'scope-community', directlyAttached: false, inheritedFromCommunityGroupId: 'root-group' },
          { groupId: 'child-unlinked', scopeId: 'scope-community', directlyAttached: true, inheritedFromCommunityGroupId: 'root-group' }
        ])
      },
      groupRegistry: {
        findMany: vi.fn(async ({ where }: { where: { communityMetadata: { linkedParentChatId: string } } }) =>
          where.communityMetadata.linkedParentChatId === ROOT_CHAT
            ? [
                { id: 'child-a', chatId: 'a@g.us', enrollmentStatus: EnrollmentStatus.ENROLLED },
                { id: 'child-b', chatId: 'b@g.us', enrollmentStatus: EnrollmentStatus.DISCOVERED },
                { id: 'child-c', chatId: 'c@g.us', enrollmentStatus: EnrollmentStatus.IGNORED },
                { id: 'child-left', chatId: 'left@g.us', enrollmentStatus: EnrollmentStatus.LEFT }
              ]
            : [])
      }
    };

    const plan = await planTopologyCoverageMigration(db as never, 'test-bot', PLUGIN);

    expect(plan.owner).toBe('legacy');
    expect(plan.derivedLinks).toBe(3);
    expect(plan.overlappingExplicitLinks).toBe(2);
    expect(plan.frozenLinks).toBe(1);
    expect(plan.detachedSourceLinks).toBe(1);
    expect(plan.policies).toEqual([
      expect.objectContaining({ policyId: 'policy-mapped', unmapped: false, communityScopeIds: ['scope-community'], children: 4 }),
      expect.objectContaining({ policyId: 'policy-unmapped', unmapped: true, communityScopeIds: [], children: 0 })
    ]);
    expect(plan.expectedLinks).toBe(2);
    expect(plan.driftedChildren).toEqual([
      { childGroupId: 'child-b', chatId: 'b@g.us', stored: [], expected: ['scope-community'] }
    ]);
  });
});
