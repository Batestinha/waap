import { describe, expect, it, vi } from 'vitest';
import { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import {
  activePermissionSuspensions,
  installedPermissionTitle,
  liftPermissionSuspension,
  listPermissionSuspensionsForConsole,
  loadedPermissionOwnerManifests,
  PermissionSuspensionService,
  permissionOwners,
  permissionSuspensionsAllowed,
  pluginPermissionSuspensionsReader,
  pluginSuspendablePermissionsReader,
  type PermissionOwnerManifest
} from '../../../src/platform/governance/permissions/permissionSuspensionService';
import { evaluatePolicySnapshot } from '../../../src/platform/governance/authz/policySnapshot';
import { createPluginPermissionHolders } from '../../../src/platform/governance/authz/pluginPermissionHolders';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';
import { MockTransportAdapter } from '../../support/transportTypes';

const NOW = new Date('2026-12-09T18:00:00Z');

const manifests: PermissionOwnerManifest[] = [
  { pluginId: 'official.event-manager', name: 'Event Manager', requiredPermissions: ['plugin.event-manager.create', 'plugin.event-manager.manage', 'permission.grant'],
    operationPermissions: [{ action: 'plugin.event-manager.create', title: 'Create events' }] },
  { pluginId: 'official.admin-assistant', name: 'Admin Assistant', requiredPermissions: ['plugin.admin-assistant.moderate'] },
  { pluginId: 'acme.weather', requiredPermissions: ['acme.weather.use', 'plugin.event-manager.create', 'events.manage'] },
  { pluginId: 'official.poll-assistant', name: 'Poll Assistant', requiredPermissions: ['polls.create', 'events.manage', 'assistant.allowed', 'plugin.configure'] },
  { pluginId: 'official.disabled', name: 'Disabled', requiredPermissions: ['plugin.disabled.use'] }
];

function harness(options: { allowed?: boolean; owner?: string; subowner?: boolean; existing?: Record<string, unknown> | null } = {}) {
  const db = {
    runtimeSetting: {
      findUnique: vi.fn(async () => options.allowed === false ? null : { valueJson: { enabled: true } }),
      findFirst: vi.fn(async () => null)
    },
    botProfile: {
      findFirst: vi.fn(async () => ({ id: 'root' })),
      findMany: vi.fn(async (args: { where: { parentScopeId: { in: string[] } } }) =>
        args.where.parentScopeId.in.includes('root') ? [{ id: 'child' }] : [])
    },
    waIdentity: { findUnique: vi.fn(async () => ({ id: 'member' })) },
    subowner: { findFirst: vi.fn(async () => options.subowner ? { id: 'sub' } : null) },
    // Event Manager is enabled only in the child scope; Admin Assistant at the root; acme.weather nowhere.
    pluginInstance: { findMany: vi.fn(async () => [{ pluginId: 'official.event-manager' }, { pluginId: 'official.admin-assistant' }]) },
    permissionSuspension: {
      findUnique: vi.fn(async () => options.existing ?? null),
      upsert: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findMany: vi.fn(async () => [])
    }
  };
  const service = new PermissionSuspensionService({
    manifests: () => manifests,
    ownerIdentityId: async () => options.owner ?? 'owner',
    scopeResolver: { resolveEffectiveScopeIds: async (scopeId: string) => scopeId === 'child' ? ['root', 'child'] : [scopeId] },
    now: () => NOW
  }, db as never, 'account', 'binding');
  return { db, service };
}

const suspend = (overrides: Record<string, unknown> = {}) => ({
  pluginId: 'official.admin-assistant', scopeId: 'root', identityId: 'member', ref: 'case-1',
  permissions: ['plugin.event-manager.manage', 'plugin.event-manager.create'], reason: 'spam events', ...overrides
});

describe('permission owners', () => {
  it('maps every declared permission to a plugin, preferring its namespace, and leaves the host governance ones out', () => {
    const owners = permissionOwners(manifests);
    expect(owners.get('plugin.event-manager.create')).toEqual({ pluginId: 'official.event-manager', pluginName: 'Event Manager', title: 'Create events' });
    expect(owners.get('acme.weather.use')).toEqual({ pluginId: 'acme.weather', pluginName: 'acme.weather' });
    // Outside every namespace: the first plugin id that declares it.
    expect(owners.get('events.manage')).toEqual({ pluginId: 'acme.weather', pluginName: 'acme.weather' });
    expect(owners.get('polls.create')).toEqual({ pluginId: 'official.poll-assistant', pluginName: 'Poll Assistant' });
    expect(owners.get('assistant.allowed')?.pluginId).toBe('official.poll-assistant');
    expect(owners.has('permission.grant')).toBe(false);
    expect(owners.has('plugin.configure')).toBe(false);
  });
});

describe('permission names', () => {
  const installations = [
    { pluginId: 'official.weather', packageManifestJson: { name: 'Weather', requiredPermissions: ['plugin.weather.use'],
      operationPermissions: [{ action: 'plugin.weather.use', title: 'Use Weather' }] } },
    { pluginId: 'official.sticker-thief', packageManifestJson: { name: 'Sticker Thief', requiredPermissions: ['plugin.sticker-thief.use'] } }
  ];
  const db = { pluginInstallation: { findMany: vi.fn(async () => installations) } };

  it("names loaded plugins as their packages are, keeping a name the code manifest declares", () => {
    const named = loadedPermissionOwnerManifests([
      { plugin: { manifest: { pluginId: 'official.weather', requiredPermissions: ['plugin.weather.use'] } }, packageName: 'Weather' },
      { plugin: { manifest: { pluginId: 'official.poll-assistant', name: 'Poll Assistant', requiredPermissions: ['polls.create'] } }, packageName: 'Other' },
      { plugin: { manifest: { pluginId: 'acme.bundled', requiredPermissions: ['acme.bundled.use'] } } }
    ]);
    expect(named.map((manifest) => manifest.name)).toEqual(['Weather', 'Poll Assistant', undefined]);
    const owners = permissionOwners(named);
    expect(owners.get('plugin.weather.use')?.pluginName).toBe('Weather');
    expect(owners.get('acme.bundled.use')?.pluginName).toBe('acme.bundled');
  });

  it("reads a permission's title from the installed packages, else its plugin's name", async () => {
    await expect(installedPermissionTitle(db as never, 'plugin.weather.use')).resolves.toBe('Use Weather');
    await expect(installedPermissionTitle(db as never, 'plugin.sticker-thief.use')).resolves.toBe('Sticker Thief');
    await expect(installedPermissionTitle(db as never, 'plugin.unknown.use')).resolves.toBeUndefined();
  });

  it('gives the console the same names', async () => {
    const consoleDb = {
      ...db,
      permissionSuspension: { findMany: vi.fn(async () => [{ id: 's1', pluginId: 'official.weather', scopeId: 'root', identityId: 'member',
        permissions: ['plugin.weather.use'], reason: 'test', startedAt: NOW, endsAt: null,
        unit: { name: 'Group' }, identity: { wid: 'member@s.whatsapp.net', displayName: 'Member' } }]) }
    };
    const [row] = await listPermissionSuspensionsForConsole(consoleDb as never, { runtimeBindingId: 'binding', now: NOW });
    expect(row?.pluginName).toBe('Weather');
    expect(row?.permissions).toEqual([{ action: 'plugin.weather.use', title: 'Use Weather', pluginName: 'Weather' }]);
  });
});

describe('PermissionSuspensionService', () => {
  it('records the sorted permissions in the executing plugin scope', async () => {
    const { db, service } = harness();
    const endsAt = new Date('2026-12-16T18:00:00Z');
    await expect(service.suspend(suspend({ endsAt }))).resolves.toBe('recorded');
    expect(db.permissionSuspension.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId_pluginId_ref: { runtimeBindingId: 'binding', pluginId: 'official.admin-assistant', ref: 'case-1' } },
      create: expect.objectContaining({ scopeId: 'root', identityId: 'member', endsAt, startedAt: NOW,
        permissions: ['plugin.event-manager.create', 'plugin.event-manager.manage'] })
    }));
  });

  it('records nothing until an operator allows it', async () => {
    const { db, service } = harness({ allowed: false });
    await expect(service.suspend(suspend())).rejects.toThrow('An operator can allow it in the console, under Settings → Bot access.');
    expect(db.permissionSuspension.upsert).not.toHaveBeenCalled();
  });

  it('never suspends the owner or a subowner', async () => {
    await expect(harness({ owner: 'member' }).service.suspend(suspend())).rejects.toThrow('owner and subowners');
    await expect(harness({ subowner: true }).service.suspend(suspend())).rejects.toThrow('owner and subowners');
  });

  it('refuses core permissions and permissions of plugins enabled nowhere in the scope tree', async () => {
    const { db, service } = harness();
    await expect(service.suspend(suspend({ permissions: ['permission.grant'] }))).rejects.toThrow("never the host's own");
    await expect(service.suspend(suspend({ permissions: ['plugin.disabled.use'] }))).rejects.toThrow('not enabled here');
    await expect(service.suspend(suspend({ permissions: [] }))).rejects.toThrow('1 to 32 permissions');
    await expect(service.suspend(suspend({ endsAt: new Date('2026-12-01T00:00:00Z') }))).rejects.toThrow('in the past');
    expect(db.permissionSuspension.upsert).not.toHaveBeenCalled();
  });

  it('treats a replay as unchanged and refuses a ref of another person', async () => {
    const same = { scopeId: 'root', identityId: 'member', active: true, endsAt: null,
      permissions: ['plugin.event-manager.create', 'plugin.event-manager.manage'] };
    const replay = harness({ existing: same });
    await expect(replay.service.suspend(suspend())).resolves.toBe('unchanged');
    expect(replay.db.permissionSuspension.upsert).not.toHaveBeenCalled();
    await expect(harness({ existing: { ...same, identityId: 'someone-else' } }).service.suspend(suspend())).rejects.toThrow('another identity');
  });

  it('restarts an ended suspension when the ref is used again', async () => {
    const { db, service } = harness({ existing: { scopeId: 'root', identityId: 'member', active: false, endsAt: null, permissions: ['plugin.event-manager.create'] } });
    await expect(service.suspend(suspend())).resolves.toBe('recorded');
    expect(db.permissionSuspension.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ active: true, endedAt: null, endedBy: null, startedAt: NOW, endsAt: null })
    }));
  });

  it("restores only the plugin's own suspension", async () => {
    const { db, service } = harness();
    await expect(service.restore({ pluginId: 'official.admin-assistant', scopeId: 'root', identityId: 'member', ref: 'case-1' })).resolves.toBe('restored');
    expect(db.permissionSuspension.updateMany).toHaveBeenCalledWith({
      where: { runtimeBindingId: 'binding', pluginId: 'official.admin-assistant', ref: 'case-1', scopeId: 'root', identityId: 'member', active: true },
      data: { active: false, endedAt: NOW, endedBy: 'plugin' }
    });
  });

  it('lists what can be suspended, with names, only where the reader plugin is enabled', async () => {
    const { service } = harness();
    const reader = pluginSuspendablePermissionsReader({ suspensions: service, enabledFor: async (scopeId) => scopeId === 'root' });
    expect(await reader('root')).toEqual({ allowed: true, permissions: [
      { permission: 'plugin.admin-assistant.moderate', pluginId: 'official.admin-assistant', pluginName: 'Admin Assistant' },
      { permission: 'plugin.event-manager.create', pluginId: 'official.event-manager', pluginName: 'Event Manager', title: 'Create events' },
      { permission: 'plugin.event-manager.manage', pluginId: 'official.event-manager', pluginName: 'Event Manager' }
    ] });
    await expect(reader('elsewhere')).rejects.toThrow('only readable');
    const own = pluginPermissionSuspensionsReader({ pluginId: 'p', suspensions: service, enabledFor: async () => false });
    await expect(own('root')).rejects.toThrow('only readable');
  });

  it('reads suspensions in force over the lineage, and nothing from a database without the table', async () => {
    const findMany = vi.fn(async () => [{ id: 's1', pluginId: 'official.admin-assistant', ref: 'case-1', scopeId: 'root', identityId: 'member',
      permissions: ['plugin.event-manager.create'], reason: 'spam', startedAt: NOW, endsAt: null }]);
    const rows = await activePermissionSuspensions({ permissionSuspension: { findMany } }, {
      runtimeBindingId: 'binding', identityIds: ['member'], scopeIds: ['root', 'child'], permission: 'plugin.event-manager.create', now: NOW
    });
    expect(rows).toEqual([expect.objectContaining({ id: 's1', permissions: ['plugin.event-manager.create'] })]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      scopeId: { in: ['root', 'child'] }, permissions: { has: 'plugin.event-manager.create' },
      OR: [{ endsAt: null }, { endsAt: { gt: NOW } }]
    }) }));
    expect(await activePermissionSuspensions({}, { runtimeBindingId: 'b', identityIds: ['member'], scopeIds: ['root'] })).toEqual([]);
  });

  it('reads the operator switch per account, falling back to the global row', async () => {
    const db = { runtimeSetting: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => ({ valueJson: { enabled: true } })) } };
    await expect(permissionSuspensionsAllowed(db as never, 'account')).resolves.toBe(true);
    db.runtimeSetting.findUnique.mockResolvedValue({ valueJson: { enabled: false } } as never);
    await expect(permissionSuspensionsAllowed(db as never, 'account')).resolves.toBe(false);
  });

  it('lifts from the console only on the bot that owns the suspension', async () => {
    const updateMany = vi.fn(async () => ({ count: 0 }));
    await expect(liftPermissionSuspension({ permissionSuspension: { updateMany } } as never, { runtimeBindingId: 'binding', id: 's1', now: NOW })).resolves.toBe(false);
    expect(updateMany).toHaveBeenCalledWith({ where: { id: 's1', runtimeBindingId: 'binding', active: true }, data: { active: false, endedAt: NOW, endedBy: 'operator' } });
  });
});

describe('policy decision with a suspension', () => {
  const base = { actorWid: 'member@s.whatsapp.net', action: 'plugin.event-manager.create', actorRoles: [], actorPermissionEffects: [], rolePermissionEffects: [] };

  it('denies a role holder, saying until when', () => {
    const decision = evaluatePolicySnapshot({ ...base, actorRoles: ['moderator'], rolePermissionEffects: ['ALLOW'],
      actorPermissionSuspensions: [{ pluginId: 'official.admin-assistant', endsAt: new Date('2026-12-16T18:30:00Z') }] });
    expect(decision.allowed).toBe(false);
    expect(decision.reasonMessages).toContainEqual({ key: 'core.guard.policyPermissionSuspendedUntil',
      params: { action: 'plugin.event-manager.create', title: 'plugin.event-manager.create', until: '2026-12-16 18:30 UTC' } });
  });

  it('names the permission as people read it when the engine knows its title', () => {
    const decision = evaluatePolicySnapshot({ ...base, rolePermissionEffects: ['ALLOW'], actionTitle: 'Create events',
      actorPermissionSuspensions: [{ pluginId: 'official.admin-assistant', endsAt: new Date('2026-12-16T18:30:00Z') }] });
    expect(decision.reasonMessages).toContainEqual({ key: 'core.guard.policyPermissionSuspendedUntil',
      params: { action: 'plugin.event-manager.create', title: 'Create events', until: '2026-12-16 18:30 UTC' } });
  });

  it('denies a member let in by membership, with no end when any suspension lasts until restored', () => {
    const decision = evaluatePolicySnapshot({ ...base, allowCurrentManagedGroupMember: true, currentManagedGroupMembershipOk: true,
      actorPermissionSuspensions: [{ pluginId: 'a', endsAt: new Date('2026-12-16T18:30:00Z') }, { pluginId: 'b' }] });
    expect(decision.reasonMessages).toEqual([{ key: 'core.guard.policyPermissionSuspended',
      params: { action: 'plugin.event-manager.create', title: 'plugin.event-manager.create' } }]);
  });

  it('never binds the owner or a subowner, and changes nothing without suspensions', () => {
    const suspended = [{ pluginId: 'official.admin-assistant' }];
    expect(evaluatePolicySnapshot({ ...base, actorIsOwner: true, actorPermissionSuspensions: suspended }).allowed).toBe(true);
    expect(evaluatePolicySnapshot({ ...base, actorIsSubowner: true, actorPermissionSuspensions: suspended }).allowed).toBe(true);
    expect(evaluatePolicySnapshot({ ...base, rolePermissionEffects: ['ALLOW'], actorPermissionSuspensions: [] }).allowed).toBe(true);
  });
});

describe("a permission allowed by default (permissionDefault: 'allow')", () => {
  const base = { actorWid: 'member@s.whatsapp.net', action: 'plugin.weather.use', actorRoles: [], actorPermissionEffects: [] as Array<'ALLOW' | 'DENY'>, rolePermissionEffects: [] };

  it('lets in anyone nobody denied', () => {
    expect(evaluatePolicySnapshot(base).allowed).toBe(false);
    expect(evaluatePolicySnapshot({ ...base, permissionAllowedByDefault: true }).allowed).toBe(true);
  });

  it('still yields to a deny exception and to a plugin revocation', () => {
    const denied = evaluatePolicySnapshot({ ...base, permissionAllowedByDefault: true, actorPermissionEffects: ['DENY'] });
    expect(denied.allowed).toBe(false);
    expect(denied.reasonMessages?.[0]?.key).toBe('core.guard.policyPermissionOverrideDenied');
    const revoked = evaluatePolicySnapshot({ ...base, permissionAllowedByDefault: true, actorPermissionSuspensions: [{ pluginId: 'official.admin-assistant' }] });
    expect(revoked.allowed).toBe(false);
    expect(revoked.reasonMessages?.[0]?.key).toBe('core.guard.policyPermissionSuspended');
  });
});

describe('permission holders with suspensions', () => {
  it('leaves out people a plugin suspended from the permission, but never the owner', async () => {
    const holders = createPluginPermissionHolders({
      db: {
        permission: { findUnique: async () => ({ id: 'perm' }) },
        subowner: { findMany: async () => [] },
        permissionOverride: { findMany: async () => [{ identityId: 'mod-1', effect: 'ALLOW' }, { identityId: 'mod-2', effect: 'ALLOW' }] },
        roleAssignment: { findMany: async () => [] }
      } as never,
      whatsAppAccountId: 'account', runtimeBindingId: 'binding',
      ownerIdentityId: async () => 'owner',
      listEnabledScopes: async () => [{ scopeId: 'root' }],
      suspendedIdentityIds: async ({ permission }) => new Set(permission === 'plugin.admin-assistant.moderate' ? ['mod-2', 'owner'] : [])
    })('official.admin-assistant', ['plugin.admin-assistant.moderate']);
    expect((await holders({ scopeId: 'root', permission: 'plugin.admin-assistant.moderate' })).map((holder) => holder.identityId))
      .toEqual(['mod-1', 'owner']);
  });
});

describe('PluginActionExecutor permission suspensions', () => {
  function executorHarness() {
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const permissionSuspensions = { suspend: vi.fn().mockResolvedValue('recorded'), restore: vi.fn().mockResolvedValue('restored') };
    const executor = new PluginActionExecutor({
      coversGroup: async () => true,
      transport: new MockTransportAdapter(), queue: { add: vi.fn() } as never, audit, permissionSuspensions,
      groups: { attach: vi.fn(), setGroupSubject: vi.fn(), registerLinkedCommunityChild: vi.fn() } as never,
      identityAddresses: new IdentityAddressTestDouble([]) as never
    });
    return { executor, audit, permissionSuspensions };
  }
  const input = (dangerousActions: string[]) => ({
    pluginId: 'official.admin-assistant',
    manifest: { pluginId: 'official.admin-assistant', kind: 'managed_group', version: '1.22.0', coreApiRange: '^0.3.77', messageNamespace: 'official.admin-assistant',
      commands: [], eventSubscriptions: [], requiredPermissions: [], requiredBotCapabilities: [], dangerousActions, backgroundJobs: [] } as unknown as PluginManifest,
    scopeId: 'root'
  });

  it('records and restores in the executing plugin scope', async () => {
    const { executor, permissionSuspensions } = executorHarness();
    const endsAt = new Date('2026-12-16T18:00:00Z');
    await executor.execute({ ...input(['permission.suspend', 'permission.restore']), action: { type: 'permission.suspend', identityId: 'member',
      ref: 'case-1', permissions: ['plugin.event-manager.create'], endsAt, reason: 'spam' } });
    await executor.execute({ ...input(['permission.suspend', 'permission.restore']), action: { type: 'permission.restore', identityId: 'member',
      ref: 'case-1', reason: 'done' } });
    expect(permissionSuspensions.suspend).toHaveBeenCalledWith({ pluginId: 'official.admin-assistant', scopeId: 'root', identityId: 'member',
      ref: 'case-1', permissions: ['plugin.event-manager.create'], reason: 'spam', endsAt });
    expect(permissionSuspensions.restore).toHaveBeenCalledWith({ pluginId: 'official.admin-assistant', scopeId: 'root', identityId: 'member', ref: 'case-1' });
  });

  it('rejects suspensions the manifest does not declare', async () => {
    const { executor, permissionSuspensions, audit } = executorHarness();
    await executor.execute({ ...input([]), action: { type: 'permission.suspend', identityId: 'member', ref: 'case-1',
      permissions: ['plugin.event-manager.create'], reason: 'spam' } });
    expect(permissionSuspensions.suspend).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.rejected',
      metadataJson: { reason: 'Dangerous action permission.suspend is not declared in plugin manifest' } }));
  });
});

describe('assistant tools allowed by default', () => {
  it('asks the host with the default, so a denial or revocation still withholds the tool', async () => {
    const { permissionForTool } = await import('../../../src/platform/nlAssistant/tools');
    const explainPermission = vi.fn(async () => ({ allowed: false, reasons: ['revoked'] }));
    const tool = { descriptor: { name: 'weather', description: 'Weather', inputSchema: {}, outputSchema: {}, permission: 'plugin.weather.use',
      permissionDefault: 'allow' as const, pluginId: 'official.weather', mutation: 'none' as const, dangerous: false, approval: 'never' as const } };
    const decision = await permissionForTool({
      actor: { identityAddress: { identityId: 'member' } } as never,
      scopeId: 'root', catalog: { enabledFor: async () => true } as never, explainPermission
    }, tool as never);
    expect(decision.allowed).toBe(false);
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.weather.use', permissionAllowedByDefault: true }));
  });
});
