import { isDeepStrictEqual } from 'node:util';
import { usableProfileWhere } from '../../../src/platform/governance/units/sharedProfiles';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { PluginManifest } from '../../../packages/plugin-sdk/src/manifest';
import { pluginConsoleOperationDeclarationSchema, type PluginConsoleContext } from '../../../packages/plugin-sdk/src/console-operations';
import { executePluginConsoleOperation } from '../../../src/platform/pluginRuntime/runtime/pluginConsoleOperations';
import { createPluginDatabaseRegistry, pluginDatabaseDirectory } from '../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { createPluginConsoleContext } from '../../../src/platform/operatorConsole/pluginConsoleContext';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const declaration = { operationId: 'fixture.garden.inspect', access: 'read' as const,
    authorization: 'operator' as const, description: 'Inspect fixture garden' };
  const manifest: PluginManifest = { pluginId: 'fixture.garden', kind: 'managed_group', version: '1.0.0', coreApiRange: '^0.3.4',
    messageNamespace: 'fixture.garden', descriptionKey: 'fixture.garden.description', defaultMessages: { 'fixture.garden.description': 'Garden' },
    commands: [], requiredPermissions: [], requiredBotCapabilities: [], configSchema: z.object({}), dangerousActions: [],
    backgroundJobs: [], cancellation: { workflows: [] }, consoleOperations: [declaration] };
  const handler = vi.fn(async (_payload: unknown) => ({ ok: true }));
  const close = vi.fn();
  const createContext = vi.fn(async () => ({ context: { pluginId: manifest.pluginId } as PluginConsoleContext, close }));
  const plugin = { manifest, registerConsoleOperations: () => [{ operationId: declaration.operationId, handler }] };
  return { plugin, handler, close, createContext, declaration };
}

it('invokes only declared provider operations and retains resources until the operation settles', async () => {
  const f = fixture();
  let finish!: () => void;
  f.handler.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: true }); }));
  const pending = executePluginConsoleOperation({ ...f, operationId: f.declaration.operationId, authorization: 'operator', payload: { unitId: 'scope' } });
  await vi.waitFor(() => expect(f.handler).toHaveBeenCalledWith({ unitId: 'scope' }));
  expect(f.close).not.toHaveBeenCalled();
  finish();
  await expect(pending).resolves.toEqual({ ok: true });
  expect(f.close).toHaveBeenCalledOnce();
  f.handler.mockRejectedValueOnce(new Error('Candidate failed'));
  await expect(executePluginConsoleOperation({ ...f, operationId: f.declaration.operationId,
    authorization: 'operator', payload: {} })).rejects.toThrow('Candidate failed');
  expect(f.close).toHaveBeenCalledTimes(2);
});

it('rejects route authorization substitution and undeclared or duplicate handlers before invoking them', async () => {
  const f = fixture();
  await expect(executePluginConsoleOperation({ ...f, operationId: f.declaration.operationId,
    authorization: 'resource-token', payload: {} })).rejects.toMatchObject({ statusCode: 403 });
  expect(f.createContext).not.toHaveBeenCalled();
  for (const registrations of [[{ operationId: 'other.plugin.inspect', handler: f.handler }],
    [...f.plugin.registerConsoleOperations(), ...f.plugin.registerConsoleOperations()]]) {
    await expect(executePluginConsoleOperation({ ...f, plugin: { ...f.plugin, registerConsoleOperations: () => registrations },
      operationId: f.declaration.operationId, authorization: 'operator', payload: {} })).rejects.toThrow('undeclared');
  }
  expect(f.handler).not.toHaveBeenCalled();
  expect(() => pluginConsoleOperationDeclarationSchema.parse({ ...f.declaration,
    access: 'mutation', authorization: 'resource-token' })).toThrow('read-only');
});

it('refuses a mutation sent over a read-only transport before the plugin runs', async () => {
  const f = fixture();
  const mutation = { ...f.declaration, operationId: 'fixture.garden.water', access: 'mutation' as const };
  const plugin = { manifest: { ...f.plugin.manifest, consoleOperations: [f.declaration, mutation] },
    registerConsoleOperations: () => [{ operationId: f.declaration.operationId, handler: f.handler }, { operationId: mutation.operationId, handler: f.handler }] };
  await expect(executePluginConsoleOperation({ ...f, plugin, operationId: mutation.operationId, authorization: 'operator',
    access: 'read', payload: {} })).rejects.toMatchObject({ statusCode: 405 });
  expect(f.createContext).not.toHaveBeenCalled();
  await expect(executePluginConsoleOperation({ ...f, plugin, operationId: f.declaration.operationId, authorization: 'operator',
    access: 'read', payload: {} })).resolves.toEqual({ ok: true });
  await expect(executePluginConsoleOperation({ ...f, plugin, operationId: mutation.operationId, authorization: 'operator',
    payload: {} })).resolves.toEqual({ ok: true });
});

it('opens read-only SQLite connections, including when a statement tries to write through a read method', () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'wabs-console-database-'));
  directories.push(rootDir);
  const options = { rootDir, whatsAppAccountId: 'account-fixture', pluginId: 'fixture.garden',
    declarations: [{ name: 'garden', engine: 'sqlite' as const, binding: 'account' as const, migrations: 'migrations/garden' }] };
  const writer = createPluginDatabaseRegistry(options);
  writer.open('garden').exec('CREATE TABLE entries (id INTEGER PRIMARY KEY); INSERT INTO entries VALUES (1);');
  writer.closeAll();
  const reader = createPluginDatabaseRegistry({ ...options, readOnly: true });
  try {
    const db = reader.open('garden');
    expect(db.transaction(() => db.get('SELECT id FROM entries'))).toEqual({ id: 1 });
    db.exec('PRAGMA query_only = OFF;');
    expect(() => db.run('INSERT INTO entries VALUES (2)')).toThrow();
    expect(() => db.get('INSERT INTO entries VALUES (3) RETURNING id')).toThrow();
    expect(db.all('SELECT id FROM entries')).toEqual([{ id: 1 }]);
  } finally { reader.closeAll(); }
  const missing = createPluginDatabaseRegistry({ ...options, pluginId: 'fixture.absent', readOnly: true });
  expect(() => missing.open('garden')).toThrow();
  expect(existsSync(pluginDatabaseDirectory(rootDir, options.whatsAppAccountId, 'fixture.absent'))).toBe(false);
});

function capabilityFixture(access: 'read' | 'mutation' = 'mutation', authorization: 'operator' | 'resource-token' = 'operator') {
  const base = fixture();
  const manifest = { ...base.plugin.manifest,
    configSchema: z.object({ title: z.string(), timezone: z.string() }),
    unitClock: { timezoneConfigPaths: ['timezone'] },
    externalActions: [{ actionId: 'fixture.garden.water', access: 'mutation' as const,
      binding: 'account' as const, description: 'Water the garden' }]
  };
  const updatedAt = new Date('2026-09-12T12:00:00Z');
  const db = {
    unit: { findFirst: vi.fn(async ({ where }) => where.id === 'owned-scope' ? { id: where.id } : null) },
    botProfile: { findFirst: vi.fn(async ({ where }: { where: { id: string; OR: unknown } }) =>
      where.id === 'owned-scope' && isDeepStrictEqual(where.OR, usableProfileWhere('account-fixture').OR)
        ? { id: where.id, whatsAppAccountId: 'account-fixture', parentProfileId: null, timezone: 'Europe/Lisbon' } : null) },
    pluginInstance: {
      findUnique: vi.fn(async () => ({ id: 'instance-fixture', updatedAt,
        configJson: { title: 'Previous', timezone: 'Asia/Tokyo' } })),
      updateMany: vi.fn(async () => ({ count: 1 }))
    }
  };
  const manager = { resolveConfig: vi.fn(async () => ({ config: { title: 'Previous', timezone: 'Europe/Lisbon' } })),
    configure: vi.fn(async () => undefined) };
  const executeRuntimeAction = vi.fn(async () => ({ ok: true }));
  const actorIdentityId = vi.fn(async () => 'actor-fixture');
  const audit = vi.fn(async () => undefined);
  const invocation = createPluginConsoleContext({ db: db as never, manifest, unitId: 'owned-scope', profileId: 'owned-scope',
    declaration: { ...base.declaration, access, authorization },
    runtime: { runtimeBindingId: 'runtime-fixture', whatsAppAccountId: 'account-fixture' },
    databaseRoot: tmpdir(), publicOrigin: 'https://console.example.test', manager: manager as never,
    localeFor: async () => 'pt-PT', executeRuntimeAction, actorWid: () => 'operator@system', actorIdentityId, audit });
  return { ...invocation, db, manager, executeRuntimeAction, actorIdentityId, audit, updatedAt };
}

it('rejects scopes from another account before reading or changing plugin settings', async () => {
  const f = capabilityFixture();
  try {
    for (const operation of [
      () => f.context.configuration.resolve('foreign-scope'),
      () => f.context.configuration.read('foreign-scope'),
      () => f.context.configuration.configure('foreign-scope', { title: 'Changed' })
    ]) await expect(operation()).rejects.toMatchObject({ statusCode: 403 });
    for (const operation of [
      () => f.context.clockFor('foreign-scope'),
      () => f.context.groups.communityForUnit('foreign-scope')
    ]) await expect(operation()).rejects.toMatchObject({ statusCode: 404 });
    expect(f.manager.resolveConfig).not.toHaveBeenCalled();
    expect(f.manager.configure).not.toHaveBeenCalled();
    expect(f.db.pluginInstance.findUnique).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it('binds configuration CAS to its account, plugin and unchanged revision while preserving stored clock defaults', async () => {
  const f = capabilityFixture();
  try {
    await expect(f.context.configuration.compareAndSet('owned-scope', { id: 'other-instance', updatedAt: f.updatedAt },
      { title: 'Changed' })).resolves.toEqual({ count: 0 });
    await expect(f.context.configuration.compareAndSet('owned-scope', { id: 'instance-fixture', updatedAt: new Date(0) },
      { title: 'Changed' })).resolves.toEqual({ count: 0 });
    expect(f.db.pluginInstance.updateMany).not.toHaveBeenCalled();
    await expect(f.context.configuration.compareAndSet('owned-scope', { id: 'instance-fixture', updatedAt: f.updatedAt },
      { title: 'Changed', timezone: 'invalid-legacy-input' })).resolves.toEqual({ count: 1 });
    expect(f.db.pluginInstance.updateMany).toHaveBeenCalledWith({
      where: { id: 'instance-fixture', pluginId: 'fixture.garden', botProfileId: 'owned-scope', updatedAt: f.updatedAt,
        botProfile: usableProfileWhere('account-fixture') },
      data: { configJson: { title: 'Changed', timezone: 'Asia/Tokyo' } }
    });
    await expect(f.context.clockFor('owned-scope')).resolves.toMatchObject({ timezone: 'Europe/Lisbon' });
    await f.context.configuration.resolve('owned-scope');
    expect(f.manager.resolveConfig).toHaveBeenCalledWith('fixture.garden', 'owned-scope');
  } finally { f.close(); }
});

it('denies mutation through read operations and denies operator authority through a resource token', async () => {
  for (const authorization of ['operator', 'resource-token'] as const) {
    const f = capabilityFixture('read', authorization);
    try {
      await expect(f.context.configuration.configure('owned-scope', {})).rejects.toMatchObject({ statusCode: 403 });
      await expect(f.context.configuration.compareAndSet('owned-scope', { id: 'instance-fixture', updatedAt: f.updatedAt }, {}))
        .rejects.toMatchObject({ statusCode: 403 });
      await expect(f.context.executeRuntimeAction('fixture.garden.water', {})).rejects.toMatchObject({ statusCode: 403 });
      await expect(f.context.actorIdentityId()).rejects.toMatchObject({ statusCode: 403 });
      if (authorization === 'resource-token') {
        expect(() => f.context.actorWid()).toThrow('operator authority');
        await expect(f.context.audit('fixture.garden.inspected', {})).rejects.toMatchObject({ statusCode: 403 });
      }
      expect(f.manager.configure).not.toHaveBeenCalled();
      expect(f.executeRuntimeAction).not.toHaveBeenCalled();
      expect(f.actorIdentityId).not.toHaveBeenCalled();
    } finally { f.close(); }
  }
});

it('permits only the owning plugin\'s declared runtime actions and audit names', async () => {
  const f = capabilityFixture();
  try {
    for (const action of ['other.plugin.water', 'fixture.garden.undeclared']) {
      await expect(f.context.executeRuntimeAction(action, {})).rejects.toMatchObject({ statusCode: 403 });
    }
    await expect(f.context.audit('other.plugin.changed', {})).rejects.toMatchObject({ statusCode: 403 });
    expect(f.executeRuntimeAction).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
    await f.context.executeRuntimeAction('fixture.garden.water', { unitId: 'owned-scope' }, { requireWhatsappReady: true });
    expect(f.executeRuntimeAction).toHaveBeenCalledWith('fixture.garden.water', { unitId: 'owned-scope' }, { requireWhatsappReady: true });
  } finally { f.close(); }
});
