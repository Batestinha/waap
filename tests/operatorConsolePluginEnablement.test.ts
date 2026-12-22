import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';

afterEach(() => vi.restoreAllMocks());

it('runs the declared enablement operation for an unrelated installed provider and returns its result', async () => {
  const handler = vi.fn(async (payload: unknown) => ({ prepared: true, payload }));
  const plugin: BotPlugin = {
    manifest: {
      pluginId: 'fixture.garden', kind: 'managed_group', version: '1.0.0', coreApiRange: '^0.3.5',
      messageNamespace: 'fixture.garden', descriptionKey: 'fixture.garden.description',
      defaultMessages: { 'fixture.garden.description': 'Fixture garden' }, commands: [],
      requiredPermissions: [], requiredBotCapabilities: [], configSchema: z.object({}),
      dangerousActions: [], backgroundJobs: [], cancellation: { workflows: [] },
      consoleOperations: [{ operationId: 'fixture.garden.prepare', access: 'mutation', authorization: 'operator', description: 'Prepare garden' }],
      configuration: { profileEnabledOperationId: 'fixture.garden.prepare', permissionDeclarations: [] }
    },
    registerConsoleOperations: context => {
      expect(context).toMatchObject({ pluginId: 'fixture.garden', runtimeBindingId: 'runtime-fixture', whatsAppAccountId: 'account-fixture' });
      return [{ operationId: 'fixture.garden.prepare', handler }];
    }
  };
  const enable = vi.spyOn(PluginStoreService.prototype, 'enable').mockResolvedValue({ kind: 'enabled' } as never);
  const discover = vi.spyOn(PluginStoreService.prototype, 'consolePlugin').mockResolvedValue({
    source: { plugin, packageDir: tmpdir() }, manager: { dataHomeFor: () => ({ rootDir: tmpdir(), owner: 'account-fixture' }) } as never
  });
  const operations = new OperatorConsoleOperationsService({ runtimeBinding: { findUnique: async () => ({
    id: 'runtime-fixture', whatsAppAccountId: 'account-fixture', whatsAppSessionId: 'session-fixture', envFile: null
  }) } } as never, { WHATSAPP_ACCOUNT_ID: 'console-fixture', PLUGIN_DATABASE_DIR: tmpdir() } as never);
  vi.spyOn(operations, 'runPluginConfigurationAction').mockResolvedValue(undefined);
  await expect(operations.enablePluginScope({ pluginId: 'fixture.garden', profileId: 'scope-fixture', runtimeBindingId: 'runtime-fixture' }))
    .resolves.toEqual({ kind: 'enabled', unitEnabledResult: { prepared: true,
      payload: { profileId: 'scope-fixture', runtimeBindingId: 'runtime-fixture' } } });
  expect(enable).toHaveBeenCalledWith('fixture.garden', 'scope-fixture', expect.objectContaining({ whatsAppAccountId: 'account-fixture' }));
  expect(discover).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledTimes(1);
});

it('resolves only the enabled profile IDs to names and runtime links for Platform', async () => {
  const findMany = vi.fn(async () => [
    { id: 'one', name: 'Bookings', kind: 'SINGLE_GROUP', account: { runtimeBinding: { id: 'bot-a', displayName: 'First bot' } } },
    { id: 'two', name: 'Events', kind: 'SINGLE_GROUP', account: { runtimeBinding: null } }
  ]);
  const operations = new OperatorConsoleOperationsService({ botProfile: { findMany } } as never,
    { WHATSAPP_ACCOUNT_ID: 'console-fixture', PLUGIN_DATABASE_DIR: tmpdir() } as never);
  vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true, connected: true, migrated: true });
  const detail = vi.spyOn(PluginStoreService.prototype, 'getPlugin').mockResolvedValue({ enabledScopes: ['one', 'two'] } as never);
  await expect(operations.pluginStoreDetail('fixture.garden')).resolves.toMatchObject({
    enabledScopes: ['one', 'two'],
    enabledProfiles: [
      { id: 'one', name: 'Bookings', runtimeBindingId: 'bot-a', botName: 'First bot' },
      { id: 'two', name: 'Events' }
    ]
  });
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['one', 'two'] } } }));
  detail.mockResolvedValue({ enabledScopes: [] } as never);
  await expect(operations.pluginStoreDetail('fixture.garden')).resolves.toMatchObject({ enabledProfiles: [] });
  expect(findMany).toHaveBeenCalledTimes(1);
});
