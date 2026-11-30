import { EnrollmentStatus, ManagementMode, ScopeKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import {
  TopologyCoverageProviderChoice,
  validateTopologyCoverageDecision,
  type TopologyCoverageProvider,
  type TopologyCoverageRoot
} from '../src/platform/governance/groups/topologyCoverage';
import { rootsWithRetiredInheritanceOnly } from '../src/platform/governance/groups/retiredInheritancePolicies';
import { createPluginTopologyCoverageProvider } from '../src/platform/pluginRuntime/runtime/pluginTopologyCoverage';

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
});

function childDb(input: {
  rootGranted?: boolean;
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
            topologyCoverageGrants: input.rootGranted === false ? [] : [{ id: 'grant-1' }],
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

function managerFor(db: unknown, provider?: TopologyCoverageProvider, extra: Record<string, unknown> = {}) {
  const audit = { record: vi.fn(async () => undefined) };
  const onGroupScopeCovered = vi.fn();
  const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', {
    onGroupScopeCovered,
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

describe('GroupManager coverage writer', () => {
  it('applies a plugin decision through the host writer and records the plugin as source', async () => {
    const { db, writes } = childDb();
    const provider = providerReturning({
      kind: 'decided',
      pluginId: PLUGIN,
      decision: { scopeIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    const { manager, onGroupScopeCovered } = managerFor(db, provider);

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
    const { manager, audit } = managerFor(db, provider);

    await registerChild(manager);

    expect(writes.filter((write) => write.op !== 'request.create')).toEqual([]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.coverage.denied',
      metadataJson: { reason: 'timed out' }
    }));
  });

  it('leaves the links of a group the bot has left untouched', async () => {
    const { db, writes } = childDb({ childStatus: EnrollmentStatus.LEFT });
    const provider = providerReturning({ kind: 'decided', pluginId: PLUGIN, decision: { scopeIds: [], enroll: false, managementMode: 'keep' } });
    const { manager } = managerFor(db, provider);

    await registerChild(manager);

    expect(writes).toEqual([]);
    expect(provider.decide).not.toHaveBeenCalled();
  });

  it('changes nothing for a root no plugin was authorized for', async () => {
    const { db, writes } = childDb();
    const { manager } = managerFor(db, providerReturning({ kind: 'not-authorized' }));

    await registerChild(manager);

    expect(writes).toEqual([]);
  });

  it('queues root work for the runtime when plugins are not loaded in this process', async () => {
    const { db, writes } = childDb();
    const { manager } = managerFor(db);

    await registerChild(manager);

    expect(writes).toEqual([{
      op: 'request.create',
      args: { data: { runtimeBindingId: 'test-bot', rootChatId: ROOT_CHAT, reason: `child:${CHILD_CHAT}` } }
    }]);
  });

  it('queues nothing for a root without any grant', async () => {
    const { db, writes } = childDb({ rootGranted: false });
    const { manager } = managerFor(db);

    await registerChild(manager);

    expect(writes).toEqual([]);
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

describe('coverage provider choice', () => {
  const dbWith = (pluginId: string | null | undefined) => ({
    topologyCoverageOwnership: {
      findUnique: vi.fn(async () => (pluginId === undefined ? null : { runtimeBindingId: 'test-bot', owner: 'plugin', pluginId }))
    }
  });

  it('uses the only loaded provider when the binding recorded no choice', async () => {
    const choice = new TopologyCoverageProviderChoice(dbWith(undefined) as never, 'test-bot');
    await expect(choice.pluginId(['vendor.coverage'])).resolves.toBe('vendor.coverage');
    await expect(choice.pluginId([])).resolves.toBeUndefined();
    await expect(choice.pluginId(['vendor.a', 'vendor.b'])).resolves.toBeUndefined();
  });

  it('follows a recorded choice only while that plugin is loaded', async () => {
    const choice = new TopologyCoverageProviderChoice(dbWith('vendor.b') as never, 'test-bot');
    await expect(choice.pluginId(['vendor.a', 'vendor.b'])).resolves.toBe('vendor.b');
    await expect(choice.pluginId(['vendor.a'])).resolves.toBeUndefined();
  });
});

describe('retired host inheritance policies', () => {
  it('reports enabled roots that never received a plugin grant', async () => {
    const findMany = vi.fn(async () => [{ communityGroup: { chatId: ROOT_CHAT } }]);
    await expect(rootsWithRetiredInheritanceOnly({ communityInheritancePolicy: { findMany } } as never, 'test-bot'))
      .resolves.toEqual([ROOT_CHAT]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { enabled: true, communityGroup: { runtimeBindingId: 'test-bot', topologyCoverageGrants: { none: { enabled: true } } } }
    }));
    await expect(rootsWithRetiredInheritanceOnly({} as never, 'test-bot')).resolves.toEqual([]);
  });
});
