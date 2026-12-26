import { EnrollmentStatus, ManagementMode, BotProfileKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import {
  TopologyCoverageProviderChoice,
  validateTopologyCoverageDecision,
  type TopologyCoverageProvider,
  type TopologyCoverageRoot
} from '../src/platform/governance/groups/topologyCoverage';
import { createPluginTopologyCoverageProvider } from '../src/platform/pluginRuntime/runtime/pluginTopologyCoverage';

const ROOT_CHAT = '120363111111111111@g.us';
const CHILD_CHAT = '120363222222222222@g.us';
const PLUGIN = 'official.community-admin';

const root: TopologyCoverageRoot = {
  id: 'root-group',
  chatId: ROOT_CHAT,
  displayName: 'Ops Community',
  managementMode: ManagementMode.MANAGE,
  attachedUnits: [
    { id: 'scope-community', name: 'Ops', kind: BotProfileKind.GROUP_BUNDLE, memberCollection: true },
    { id: 'scope-standalone', name: 'Solo', kind: BotProfileKind.STANDALONE_GROUP, memberCollection: false }
  ]
};

describe('topology coverage decisions', () => {
  it('enforces the root scopes and blocked groups on plugin decisions', () => {
    const child = { enrollmentStatus: EnrollmentStatus.DISCOVERED };
    expect(validateTopologyCoverageDecision({ attachUnitIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }, { child, root }))
      .toEqual({ ok: true, decision: { unitIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' } });
    expect(validateTopologyCoverageDecision({ attachUnitIds: ['scope-elsewhere'] }, { child, root }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('scope-elsewhere') });
    expect(validateTopologyCoverageDecision({ attachUnitIds: 'scope-community' }, { child, root })).toMatchObject({ ok: false });
    expect(validateTopologyCoverageDecision({ attachUnitIds: [], managementMode: 'take-over' }, { child, root })).toMatchObject({ ok: false });
    expect(validateTopologyCoverageDecision(undefined, { child, root }))
      .toEqual({ ok: true, decision: { unitIds: [], enroll: false, managementMode: 'keep' } });
    expect(validateTopologyCoverageDecision(
      { attachUnitIds: ['scope-community'], enroll: true },
      { child: { enrollmentStatus: EnrollmentStatus.LEFT }, root }
    )).toEqual({ ok: true, decision: { unitIds: [], enroll: false, managementMode: 'keep' } });
  });
});

const community = (id: string) => ({ id, kind: 'COMMUNITY', name: 'Community', rootChatId: ROOT_CHAT, authority: { revision: 1 } });

function childDb(input: {
  rootGranted?: boolean;
  existingDerived?: Array<Record<string, unknown>>;
  childStatus?: EnrollmentStatus;
  rootMode?: ManagementMode;
  rootProfiles?: boolean;
} = {}) {
  const writes: Array<{ op: string; args: unknown }> = [];
  const db = {
    groupRegistry: {
      findFirst: async () => ({ enrollmentStatus: input.childStatus ?? EnrollmentStatus.DISCOVERED }),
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
            managementMode: input.rootMode ?? ManagementMode.MANAGE,
            topologyCoverageGrants: input.rootGranted === false ? [] : [{ id: 'grant-1' }],
            coverage: input.rootProfiles === false ? [] : root.attachedUnits.map((scope) => ({ botProfile: scope }))
          };
        }
        return null;
      }),
      update: vi.fn(async (args: unknown) => {
        writes.push({ op: 'groupRegistry.update', args });
        return {};
      })
    },
    unitChat: {
      findUnique: vi.fn(async ({ where }: { where: { chatId: string } }) => where.chatId === ROOT_CHAT
        ? { unitId: 'scope-community', unit: community('scope-community') } : null),
      upsert: vi.fn(async (args: unknown) => { writes.push({ op: 'unitChat.upsert', args }); })
    },
    unit: { findUnique: async () => community('scope-community') },
    $transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => run(db),
    $executeRaw: async () => 0,
    unitAuthority: {
      findUnique: async () => ({ revision: 1, soloBotId: 'b', specialists: [] }), updateMany: vi.fn()
    },
    bot: { findMany: async () => input.rootProfiles === false ? [] : [{ id: 'b', account: { runtimeBinding: { id: 'test-bot' } } }], updateMany: vi.fn() },
    dismantledChat: { findUnique: async () => null, findFirst: async () => null },
    topologyCoverageGrant: { findUnique: async () => ({ runtimeBindingId: 'test-bot', enabled: true,
      rootGroup: { managementMode: 'MANAGE', enrollmentStatus: 'ENROLLED' } }) },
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
  const onGroupUnitCovered = vi.fn();
  const manager = new GroupManager(db as never, audit as never, 'test-bot', 'test-bot', {
    onGroupUnitCovered,
    ...(provider ? { topologyCoverage: provider } : {}),
    ...extra
  });
  return { manager, audit, onGroupUnitCovered };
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
      decision: { unitIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    const { manager, onGroupUnitCovered } = managerFor(db, provider);

    await registerChild(manager);

    expect(provider.decide).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'child-registered', dryRun: false }));
    // Coverage authorizes dispatch; the stored management mode is no longer written (only reported on the event).
    expect(writes).toContainEqual({
      op: 'groupRegistry.update',
      args: { where: { id: 'child-group' }, data: { enrollmentStatus: EnrollmentStatus.ENROLLED } }
    });
    expect(db.unitChat.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ unitId: 'scope-community', derivedByPluginId: PLUGIN, chatId: CHILD_CHAT })
    }));
    expect(onGroupUnitCovered).toHaveBeenCalledWith(expect.objectContaining({
      unitId: 'scope-community', derivedByPluginId: PLUGIN, managementMode: ManagementMode.MANAGE
    }));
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
    const provider = providerReturning({ kind: 'decided', pluginId: PLUGIN, decision: { unitIds: [], enroll: false, managementMode: 'keep' } });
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

/** Bot Profiles v2 on, with the root's community unit owning the child (B.2). */
function withCommunityUnit(db: Record<string, unknown>, writes: Array<{ op: string; args: unknown }>) {
  const chats: Record<string, { unitId: string; origin: string; derivedByPluginId: string | null }> = {
    [ROOT_CHAT]: { unitId: 'unit-community', origin: 'ROOT', derivedByPluginId: null },
    [CHILD_CHAT]: { unitId: 'unit-community', origin: 'GOVERNOR_DERIVED', derivedByPluginId: PLUGIN }
  };
  Object.assign(db, {
    botSetting: { findUnique: vi.fn(async () => ({ valueJson: { enabled: true } })) },
    unit: {
      findUnique: vi.fn(async () => ({ kind: 'COMMUNITY', rootChatId: ROOT_CHAT })),
      upsert: vi.fn(async (args: unknown) => { writes.push({ op: 'unit.upsert', args }); return {}; }),
      update: vi.fn(async (args: unknown) => { writes.push({ op: 'unit.update', args }); return {}; })
    },
    unitChat: {
      findUnique: vi.fn(async ({ where }: { where: { chatId: string } }) => chats[where.chatId] ? { ...chats[where.chatId], unit: community('unit-community') } : null),
      delete: vi.fn(async (args: unknown) => { writes.push({ op: 'unitChat.delete', args }); return {}; }),
      create: vi.fn(async (args: unknown) => { writes.push({ op: 'unitChat.create', args }); return {}; }),
      update: vi.fn(async (args: unknown) => { writes.push({ op: 'unitChat.update', args }); return {}; }),
      upsert: vi.fn(async (args: unknown) => { writes.push({ op: 'unitChat.upsert', args }); return {}; })
    }
  });
  const groupRegistry = db.groupRegistry as Record<string, unknown>;
  groupRegistry.findFirst = vi.fn(async () => ({ displayName: 'Child', binding: { whatsAppAccountId: 'acc' } }));
  return db;
}

describe('community units follow only a bot that manages the community (B.2)', () => {
  const withdraw = () => providerReturning({ kind: 'decided', pluginId: PLUGIN, decision: { unitIds: [], enroll: false, managementMode: 'keep' } });

  it('keeps the child in the shared community when an observing bot without a profile at the root decides', async () => {
    const { db, writes } = childDb({ childStatus: EnrollmentStatus.ENROLLED, rootMode: ManagementMode.OBSERVE, rootProfiles: false });
    withCommunityUnit(db, writes);
    const { manager } = managerFor(db, withdraw());

    await registerChild(manager);

    expect(writes.filter((write) => write.op.startsWith('unit'))).toEqual([]);
  });

  it('keeps it too when the bot manages the root but uses no profile there', async () => {
    const { db, writes } = childDb({ childStatus: EnrollmentStatus.ENROLLED, rootProfiles: false });
    withCommunityUnit(db, writes);
    const { manager } = managerFor(db, withdraw());

    await registerChild(manager);

    expect(writes.filter((write) => write.op.startsWith('unit'))).toEqual([]);
  });

  it('lets the bot that manages the root with a profile withdraw the community\'s ownership', async () => {
    const { db, writes } = childDb({ childStatus: EnrollmentStatus.ENROLLED });
    withCommunityUnit(db, writes);
    const { manager, audit } = managerFor(db, withdraw());

    await registerChild(manager);

    expect(writes).toContainEqual({ op: 'unitChat.delete', args: { where: { chatId: CHILD_CHAT } } });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'unit.chat.left_community' }));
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
      value: { attachUnitIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    await expect(provider.decide(request)).resolves.toEqual({
      kind: 'decided',
      pluginId: PLUGIN,
      decision: { unitIds: ['scope-community'], enroll: true, managementMode: 'inherit-root' }
    });
    const [pluginId, envelope] = dispatcher.resolveTopologyCoverage.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(pluginId).toBe(PLUGIN);
    expect(envelope).toMatchObject({
      trigger: 'event',
      dryRun: false,
      child: { groupId: 'child-group', chatId: CHILD_CHAT },
      root: {
        groupId: 'root-group',
        attachedUnits: [
          { unitId: 'scope-community', name: 'Ops', collectionKind: BotProfileKind.GROUP_BUNDLE },
          { unitId: 'scope-standalone', name: 'Solo', collectionKind: BotProfileKind.STANDALONE_GROUP }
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
    await expect(providerWith([{ pluginId: PLUGIN, enabled: true }], { kind: 'answered', value: { attachUnitIds: ['other'] } }).provider.decide(request))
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
