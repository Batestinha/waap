import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { PluginLifecycleContext, BotPlugin } from '../src/platform/pluginRuntime/types';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { validatePluginManifest } from '../src/platform/pluginRuntime/manifest';
import { assistantManifest } from '../src/plugins/official/nl-assistant/manifest';
import { eventsPlugin } from '../.cache/official-plugin-tests/community-events/src';
import { createPluginDb } from './pluginLifecycleTestUtils';

const TEST_PLUGIN_MANIFESTS = [
  validatePluginManifest({
    pluginId: 'example.plugin',
    name: 'Example Plugin',
    author: { name: 'Test Maintainers' },
    kind: 'managed_group',
    version: '0.1.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'example.plugin',
    descriptionKey: 'example.plugin.description',
    defaultMessages: {
      'example.plugin.description': 'Example plugin for tests.'
    },
    commands: ['/example run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({
      baseUrl: z.string().url().optional(),
      defaultCloseMinutes: z.number().int().positive().optional(),
      authMode: z.enum(['api_key', 'session_login']).optional()
    }),
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] }
  })
];

describe('PluginManager', () => {
  it('seeds plugin roles without rewriting unchanged grants and audits removed assignments', async () => {
    const store = createPluginDb();
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const role = { key: 'group-admin', labelKey: 'example.plugin.role.group.label',
      descriptionKey: 'example.plugin.role.group.description', permissions: ['example.plugin.publish'] };
    const manifest = validatePluginManifest({ ...TEST_PLUGIN_MANIFESTS[0]!, version: '0.1.1',
      requiredPermissions: ['example.plugin.publish'], roles: [role],
      defaultMessages: { ...TEST_PLUGIN_MANIFESTS[0]!.defaultMessages,
        [role.labelKey]: 'Group Admin', [role.descriptionKey]: 'Moderates this scope' } });
    const manager = new PluginManager(store.db, [manifest], audit);
    await manager.syncDefinitions();
    expect(store.roles).toMatchObject([{ name: 'example.plugin:group-admin', builtIn: false }]);
    expect(store.rolePermissions).toHaveLength(1);
    const rolePermissionUpsert = (store.db as any).rolePermission.upsert;
    const roleUpsert = (store.db as any).role.upsert;
    await manager.syncDefinitions();
    expect(rolePermissionUpsert).toHaveBeenCalledTimes(1);
    expect(roleUpsert).toHaveBeenCalledTimes(1);
    store.roleAssignments.push({ id: 'assignment-1', roleId: store.roles[0]!.id, revokedAt: null });
    const withoutRole = new PluginManager(store.db, [{ ...manifest, version: '0.1.2', roles: [] }], audit);
    await withoutRole.syncDefinitions();
    expect(store.roles).toHaveLength(0);
    expect(store.roleAssignments).toHaveLength(0);
    expect((store.db as any).identityAccessRecord.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sourceKind: 'ROLE_ASSIGNMENT', sourceId: { in: ['assignment-1'] } }, data: { active: false }
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.role.removed',
      targetJson: expect.objectContaining({ assignmentsRemoved: 1 }) }));
  });
  it('seeds manifest-required permissions during definition sync', async () => {
    const store = createPluginDb();
    const permissionUpsert = (store.db as any).permission.upsert;
    const manifest = validatePluginManifest({
      ...TEST_PLUGIN_MANIFESTS[0]!,
      requiredPermissions: ['example.plugin.publish']
    });
    const manager = new PluginManager(store.db, [manifest]);

    await manager.syncDefinitions();

    expect(permissionUpsert).toHaveBeenCalledWith({
      where: { action: 'example.plugin.publish' },
      create: {
        action: 'example.plugin.publish',
        description: 'Allows example.plugin.publish for example.plugin.'
      },
      update: {}
    });
  });

  it('preserves existing active installations during definition sync', async () => {
    const store = createPluginDb();
    const manifest = TEST_PLUGIN_MANIFESTS[0]!;
    store.pluginInstallations.push({
      id: 'installation-directory',
      pluginId: manifest.pluginId,
      version: manifest.version,
      status: 'INSTALLED',
      sourceKind: 'DIRECTORY',
      sourceUri: 'file:///plugins/example',
      installedPath: '/plugins/example',
      packageName: null,
      checksumSha256: null,
      trustLevel: 'VERIFIED',
      manifestJson: {},
      packageManifestJson: {},
      compatibilityJson: {},
      dependencyJson: [],
      dataVersion: null,
      installedAt: new Date('2026-06-24T00:00:00.000Z'),
      updatedAt: new Date('2026-06-24T00:00:00.000Z'),
      removedAt: null,
      lastVerifiedAt: null,
      lastError: null
    });
    const manager = new PluginManager(store.db, [manifest]);

    await manager.syncDefinitions();

    expect(store.pluginInstallations).toHaveLength(1);
    expect(store.pluginInstallations[0]).toMatchObject({
      pluginId: manifest.pluginId,
      status: 'INSTALLED',
      sourceKind: 'DIRECTORY',
      removedAt: null
    });
  });

  it('refreshes bundled metadata without upgrading the stored schema for an empty subscription declaration', async () => {
    const store = createPluginDb();
    const manifest = validatePluginManifest({
      ...TEST_PLUGIN_MANIFESTS[0]!,
      version: '0.2.0',
      memberSubscriptions: [],
      assistant: {
        summary: 'Updated bundled assistant metadata.'
      }
    });
    store.pluginInstallations.push({
      id: 'installation-bundled',
      pluginId: manifest.pluginId,
      version: '0.1.0',
      status: 'INSTALLED',
      sourceKind: 'BUNDLED',
      sourceUri: null,
      installedPath: null,
      packageName: null,
      checksumSha256: null,
      trustLevel: 'OFFICIAL',
      manifestJson: { assistant: { summary: 'Old metadata.' } },
      packageManifestJson: { assistant: { summary: 'Old metadata.' } },
      compatibilityJson: {},
      dependencyJson: [],
      dataVersion: null,
      installedAt: new Date('2026-06-24T00:00:00.000Z'),
      updatedAt: new Date('2026-06-24T00:00:00.000Z'),
      removedAt: null,
      lastVerifiedAt: null,
      lastError: null
    });
    const manager = new PluginManager(store.db, [manifest]);

    await manager.syncDefinitions();

    expect(store.pluginInstallations).toHaveLength(1);
    expect(store.pluginInstallations[0]).toMatchObject({
      pluginId: manifest.pluginId,
      version: '0.2.0',
      status: 'INSTALLED',
      sourceKind: 'BUNDLED',
      removedAt: null,
      manifestJson: expect.objectContaining({
        assistant: expect.objectContaining({ summary: 'Updated bundled assistant metadata.' })
      }),
      packageManifestJson: expect.objectContaining({
        schemaVersion: 2,
        assistant: expect.objectContaining({ summary: 'Updated bundled assistant metadata.' })
      })
    });
    expect(store.pluginInstallations[0]?.packageManifestJson).not.toHaveProperty('memberSubscriptions');
  });

  it('refreshes official catalog directory installation metadata during definition sync', async () => {
    const store = createPluginDb();
    const manifest = eventsPlugin.manifest;
    store.pluginInstallations.push({
      id: 'installation-official-catalog',
      pluginId: manifest.pluginId,
      version: manifest.version,
      status: 'INSTALLED',
      sourceKind: 'DIRECTORY',
      sourceUri: 'file:///app/src/plugins/official-catalog/community-events',
      installedPath: path.resolve('.cache/official-plugin-tests/community-events'),
      packageName: null,
      checksumSha256: null,
      trustLevel: 'UNSAFE',
      manifestJson: {},
      packageManifestJson: {
        pluginId: manifest.pluginId,
        name: manifest.pluginId,
        operatorConsole: { configPaths: [], controls: [], pages: [], internalConfigPaths: [] }
      },
      compatibilityJson: {},
      dependencyJson: [],
      dataVersion: null,
      installedAt: new Date('2026-06-24T00:00:00.000Z'),
      updatedAt: new Date('2026-06-24T00:00:00.000Z'),
      removedAt: null,
      lastVerifiedAt: null,
      lastError: null
    });
    const manager = new PluginManager(store.db, [manifest]);

    await manager.syncDefinitions();

    expect(store.pluginInstallations[0]).toMatchObject({
      pluginId: 'official.community-events',
      sourceKind: 'DIRECTORY',
      trustLevel: 'UNSAFE',
      packageManifestJson: expect.objectContaining({
        name: 'Community Events',
        operatorConsole: expect.objectContaining({
          controls: expect.arrayContaining([
            expect.objectContaining({ id: 'plugin.official.community-events.enabled' })
          ])
        })
      }),
      manifestJson: expect.objectContaining({
        operatorConsole: expect.objectContaining({
          controls: expect.arrayContaining([
            expect.objectContaining({ id: 'plugin.official.community-events.enabled' })
          ])
        })
      })
    });
  });

  it('does not advance source-backed data metadata from read-only definition sync', async () => {
    const store = createPluginDb();
    const plugin = sourceBackedMigrationPlugin('example.read-only-migration', vi.fn());
    store.pluginInstallations.push(sourceBackedInstallation(plugin, '7'));
    const manager = new PluginManager(store.db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'account-a'
    });

    await expect(manager.syncDefinitions()).resolves.toBeUndefined();

    expect(store.pluginInstallations[0]?.dataVersion).toBe('7');
    expect(store.pluginDataMigrations).toEqual([]);
  });

  it('uses the account-scoped APPLIED ledger even when installation metadata already equals the target', async () => {
    const store = createPluginDb();
    const migrateData = vi.fn(async (_context: PluginLifecycleContext) => undefined);
    const plugin = sourceBackedMigrationPlugin('example.account-migration', migrateData);
    store.pluginInstallations.push(sourceBackedInstallation(plugin, '8'));
    store.pluginDataMigrations.push({
      id: 'legacy-unscoped-migration',
      whatsAppAccountId: '__legacy_unscoped__',
      pluginId: plugin.manifest.pluginId,
      fromDataVersion: '7',
      toDataVersion: '8',
      status: 'APPLIED',
      error: null,
      startedAt: new Date('2026-08-01T00:00:00.000Z'),
      appliedAt: new Date('2026-08-01T00:00:01.000Z')
    });
    const runtimePluginSources = [{ plugin, packageDir: process.cwd() }];
    const accountA = new PluginManager(store.db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'account-a',
      runtimePluginSources,
      runSourceBackedDataMigrations: true
    });
    const accountB = new PluginManager(store.db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'account-b',
      runtimePluginSources,
      runSourceBackedDataMigrations: true
    });

    await accountA.syncDefinitions();
    await accountA.syncDefinitions();
    await accountB.syncDefinitions();

    expect(migrateData).toHaveBeenCalledTimes(2);
    expect(store.pluginDataMigrations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        whatsAppAccountId: 'account-a',
        pluginId: plugin.manifest.pluginId,
        toDataVersion: '8',
        status: 'APPLIED'
      }),
      expect.objectContaining({
        whatsAppAccountId: 'account-b',
        pluginId: plugin.manifest.pluginId,
        toDataVersion: '8',
        status: 'APPLIED'
      })
    ]));
  });

  it('retries failed source-backed migrations and advances installation dataVersion only after success', async () => {
    const store = createPluginDb();
    const migrateData = vi.fn()
      .mockRejectedValueOnce(new Error('identity finalization failed'))
      .mockResolvedValueOnce(undefined);
    const plugin = sourceBackedMigrationPlugin('example.retry-migration', migrateData);
    store.pluginInstallations.push(sourceBackedInstallation(plugin, '7'));
    const manager = new PluginManager(store.db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'account-a',
      runtimePluginSources: [{ plugin, packageDir: process.cwd() }],
      runSourceBackedDataMigrations: true
    });

    await expect(manager.syncDefinitions()).rejects.toThrow('identity finalization failed');
    expect(store.pluginInstallations[0]?.dataVersion).toBe('7');
    expect(store.pluginDataMigrations).toContainEqual(expect.objectContaining({
      whatsAppAccountId: 'account-a',
      toDataVersion: '8',
      status: 'FAILED',
      error: 'identity finalization failed'
    }));

    await expect(manager.syncDefinitions()).resolves.toBeUndefined();
    expect(migrateData).toHaveBeenCalledTimes(2);
    expect(store.pluginInstallations[0]?.dataVersion).toBe('8');
    expect(store.pluginDataMigrations).toContainEqual(expect.objectContaining({
      whatsAppAccountId: 'account-a',
      toDataVersion: '8',
      status: 'APPLIED',
      error: null
    }));
  });

  it('grants persisted-identity migration access to repository-controlled official catalog sources', async () => {
    const store = createPluginDb();
    const migrateData = vi.fn(async (context: PluginLifecycleContext) => {
      expect(context.resolvePersistedIdentityId).toBeTypeOf('function');
    });
    const plugin = sourceBackedMigrationPlugin('official.catalog-identity-migration', migrateData);
    store.pluginInstallations.push({
      ...sourceBackedInstallation(plugin, '7'),
      sourceKind: 'DIRECTORY',
      sourceUri: '/app/.cache/official-plugin-tests/catalog-identity-migration',
      installedPath: '/app/.cache/official-plugin-tests/catalog-identity-migration',
      trustLevel: 'VERIFIED'
    });
    const manager = new PluginManager(store.db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'account-a',
      runtimePluginSources: [{ plugin, packageDir: process.cwd(), lifecycleAuthority: 'platform' }],
      runSourceBackedDataMigrations: true
    });

    await expect(manager.syncDefinitions()).resolves.toBeUndefined();

    expect(migrateData).toHaveBeenCalledOnce();
    expect(store.pluginDataMigrations).toContainEqual(expect.objectContaining({
      whatsAppAccountId: 'account-a',
      pluginId: plugin.manifest.pluginId,
      toDataVersion: '8',
      status: 'APPLIED'
    }));
  });

  it('does not infer lifecycle identity authority from an installation path or previous package', async () => {
    const store = createPluginDb();
    const migrateData = vi.fn(async (context: PluginLifecycleContext) => {
      expect(context.resolvePersistedIdentityId).toBeUndefined();
    });
    const plugin = sourceBackedMigrationPlugin('official.path-spoof', migrateData);
    store.pluginInstallations.push({
      ...sourceBackedInstallation(plugin, '7'),
      sourceKind: 'DIRECTORY',
      sourceUri: '/tmp/untrusted/.cache/official-plugin-tests/path-spoof',
      installedPath: '/tmp/untrusted/.cache/official-plugin-tests/path-spoof',
      trustLevel: 'VERIFIED'
    });
    const manager = new PluginManager(store.db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'account-a',
      runtimePluginSources: [{ plugin, packageDir: process.cwd() }],
      runSourceBackedDataMigrations: true
    });

    await expect(manager.syncDefinitions()).resolves.toBeUndefined();

    expect(migrateData).toHaveBeenCalledOnce();
    expect(store.pluginDataMigrations).toContainEqual(expect.objectContaining({
      whatsAppAccountId: 'account-a',
      pluginId: plugin.manifest.pluginId,
      toDataVersion: '8',
      status: 'APPLIED'
    }));
  });

  it('serializes concurrent source-backed migrations and rechecks APPLIED under the account lock', async () => {
    const store = createPluginDb();
    const migrateData = vi.fn(async (_context: PluginLifecycleContext) => undefined);
    const plugin = sourceBackedMigrationPlugin('example.concurrent-migration', migrateData);
    store.pluginInstallations.push(sourceBackedInstallation(plugin, '7'));
    const runtimePluginSources = [{ plugin, packageDir: process.cwd() }];
    const managerOptions = {
      whatsAppAccountId: 'account-a',
      runtimePluginSources,
      runSourceBackedDataMigrations: true
    };
    const botRuntimeManager = new PluginManager(store.db, [plugin.manifest], undefined, managerOptions);
    const workerManager = new PluginManager(store.db, [plugin.manifest], undefined, managerOptions);

    let transactionsStarted = 0;
    let releaseTransactionStartBarrier: (() => void) | undefined;
    const bothTransactionsStarted = new Promise<void>((resolve) => {
      releaseTransactionStartBarrier = resolve;
    });
    let transactionTail = Promise.resolve();
    const transactionMock = store.db.$transaction as unknown as {
      mockImplementation: (
        implementation: (operation: (client: PrismaClient) => Promise<unknown>) => Promise<unknown>
      ) => void;
    };
    transactionMock.mockImplementation(async (operation) => {
      const previousTransaction = transactionTail;
      let releaseTransaction: (() => void) | undefined;
      transactionTail = new Promise<void>((resolve) => {
        releaseTransaction = resolve;
      });
      transactionsStarted += 1;
      if (transactionsStarted === 2) {
        releaseTransactionStartBarrier?.();
      }
      await bothTransactionsStarted;
      await previousTransaction;
      try {
        return await operation(store.db);
      } finally {
        releaseTransaction?.();
      }
    });

    await Promise.all([
      botRuntimeManager.syncDefinitions(),
      workerManager.syncDefinitions()
    ]);

    // The installation update shares the global lifecycle lock. Only migrations lock the account.
    const lockKeys = vi.mocked(store.db.$executeRaw).mock.calls.flatMap(([query]) =>
      'sql' in query ? query.values : []);
    const pluginId = plugin.manifest.pluginId;
    expect(lockKeys.filter(key => key === `plugin-data-lifecycle:${pluginId}`)).toHaveLength(4);
    expect(lockKeys.filter(key => key === `plugin-data-migration:account-a:${pluginId}`)).toHaveLength(2);
    expect(migrateData).toHaveBeenCalledTimes(1);
    expect(store.pluginDataMigrations).toEqual([
      expect.objectContaining({
        whatsAppAccountId: 'account-a',
        pluginId: plugin.manifest.pluginId,
        toDataVersion: '8',
        status: 'APPLIED'
      })
    ]);
    expect(store.pluginInstallations[0]?.dataVersion).toBe('8');
  });

  it('syncs top-level config enabled with plugin instance enablement', async () => {
    const store = createPluginDb();
    const manifest = validatePluginManifest({
      pluginId: 'example.toggle',
      kind: 'managed_group',
      version: '0.1.0',
      coreApiRange: '>=0.1.0',
      messageNamespace: 'example.toggle',
      descriptionKey: 'example.toggle.description',
      defaultMessages: {
        'example.toggle.description': 'Toggle plugin for tests.'
      },
      commands: ['/toggle run'],
      requiredPermissions: [],
      requiredBotCapabilities: [],
      configSchema: z.object({
        enabled: z.boolean().default(false),
        label: z.string().default('default')
      }).default({}),
      dangerousActions: [],
      backgroundJobs: [],
      cancellation: { workflows: [] }
    });
    const manager = new PluginManager(store.db, [manifest]);
    store.pluginInstallations.push({
      id: 'installation-example-toggle',
      pluginId: manifest.pluginId,
      version: manifest.version,
      status: 'INSTALLED',
      sourceKind: 'BUNDLED',
      sourceUri: null,
      installedPath: null,
      packageName: null,
      checksumSha256: null,
      trustLevel: 'OFFICIAL',
      manifestJson: {},
      packageManifestJson: {
        schemaVersion: 1,
        pluginId: manifest.pluginId,
        name: manifest.pluginId,
        description: 'Toggle plugin for tests.',
        kind: 'managed_group',
        version: manifest.version,
        coreApiRange: manifest.coreApiRange,
        entrypoint: 'index.js',
        messageNamespace: manifest.messageNamespace,
        descriptionKey: manifest.descriptionKey,
        commands: manifest.commands,
        eventSubscriptions: [],
        requiredPermissions: [],
        requiredBotCapabilities: [],
        dangerousActions: [],
        backgroundJobs: [],
        cancellation: { workflows: [] },
        dependencies: []
      },
      compatibilityJson: { coreApiRange: manifest.coreApiRange, compatible: true },
      dependencyJson: [],
      dataVersion: null,
      installedAt: new Date('2026-06-24T00:00:00.000Z'),
      updatedAt: new Date('2026-06-24T00:00:00.000Z'),
      removedAt: null,
      lastVerifiedAt: null,
      lastError: null
    });

    await manager.setEnabled('example.toggle', 'scope-1', true);

    expect(store.pluginInstances[0]).toMatchObject({
      pluginId: 'example.toggle',
      botProfileId: 'scope-1',
      enabled: true,
      configJson: {
        enabled: true,
        label: 'default'
      }
    });

    store.pluginInstances[0]!.configJson.label = 'custom';
    await manager.setEnabled('example.toggle', 'scope-1', false);

    expect(store.pluginInstances[0]).toMatchObject({
      enabled: false,
      configJson: {
        enabled: false,
        label: 'custom'
      }
    });
  });

  it('resolves plugin config from parent scopes to child scopes', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'community'
      },
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'global',
          enabled: true,
          configJson: { baseUrl: 'https://photos.example.test/' }
        },
        {
          pluginId: 'example.plugin',
          botProfileId: 'group',
          enabled: false,
          configJson: { authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.resolveConfig('example.plugin', 'group')).resolves.toEqual({
      config: {
        baseUrl: 'https://photos.example.test/',
        authMode: 'session_login'
      },
      sources: [
        {
          scopeId: 'global',
          config: { baseUrl: 'https://photos.example.test/' }
        },
        {
          scopeId: 'group',
          config: { authMode: 'session_login' }
        }
      ]
    });
  });

  it('resolves dispatch configs for plugins and scopes in one plugin-instance query', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'community'
      },
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'global',
          enabled: true,
          configJson: { baseUrl: 'https://photos.example.test/' }
        },
        {
          pluginId: 'example.plugin',
          botProfileId: 'group',
          enabled: false,
          configJson: { authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    const configs = await manager.resolveDispatchConfigs({
      pluginIds: ['example.plugin'],
      scopeIds: ['group']
    });
    const entry = configs.get('group')?.get('example.plugin');

    expect(entry?.kind).toBe('enabled');
    if (entry?.kind !== 'enabled') {
      throw new Error('Expected enabled dispatch config.');
    }
    expect(entry.config).toEqual({
      baseUrl: 'https://photos.example.test/',
      authMode: 'session_login'
    });
    expect(entry.sources).toEqual([
      {
        scopeId: 'global',
        config: { baseUrl: 'https://photos.example.test/' }
      },
      {
        scopeId: 'group',
        config: { authMode: 'session_login' }
      }
    ]);
    expect(db.pluginInstance.findMany).toHaveBeenCalledTimes(1);
    expect(db.pluginInstance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        pluginId: { in: ['example.plugin'] },
        botProfileId: { in: ['global', 'community', 'group'] }
      }
    }));
  });

  it('deep-merges nested plugin config from parent scopes to child scopes', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'community'
      },
      pluginInstances: [
        {
          pluginId: assistantManifest.pluginId,
          botProfileId: 'global',
          enabled: true,
          configJson: {
            enabled: true,
            acknowledgement: {
              enabled: true,
              text: 'Parent ack'
            },
            failure: {
              text: 'Parent failure'
            }
          }
        },
        {
          pluginId: assistantManifest.pluginId,
          botProfileId: 'group',
          enabled: true,
          configJson: {
            acknowledgement: {
              text: 'Child ack'
            }
          }
        }
      ]
    });
    const manager = new PluginManager(db, [assistantManifest]);

    await expect(manager.resolveConfig(assistantManifest.pluginId, 'group')).resolves.toMatchObject({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          text: 'Child ack'
        },
        failure: {
          text: 'Parent failure'
        }
      },
      sources: [
        {
          scopeId: 'global',
          config: {
            acknowledgement: {
              enabled: true,
              text: 'Parent ack'
            }
          }
        },
        {
          scopeId: 'group',
          config: {
            acknowledgement: {
              text: 'Child ack'
            }
          }
        }
      ]
    });
  });

  it('applies identity config after scope inheritance when an actor is provided', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'community'
      },
      identities: [
        { id: 'identity-1', wid: 'user@c.us' }
      ],
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'global',
          enabled: true,
          configJson: { baseUrl: 'https://photos.example.test/', authMode: 'api_key' }
        },
        {
          pluginId: 'example.plugin',
          botProfileId: 'group',
          enabled: false,
          configJson: { defaultCloseMinutes: 30 }
        }
      ],
      pluginIdentityConfigs: [
        {
          pluginId: 'example.plugin',
          identityId: 'identity-1',
          botProfileId: null,
          configJson: { authMode: 'session_login' }
        },
        {
          pluginId: 'example.plugin',
          identityId: 'identity-1',
          botProfileId: 'group',
          configJson: { defaultCloseMinutes: 10 }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.resolveConfig('example.plugin', 'group', 'identity-1')).resolves.toEqual({
      config: {
        baseUrl: 'https://photos.example.test/',
        authMode: 'session_login',
        defaultCloseMinutes: 10
      },
      sources: [
        {
          scopeId: 'global',
          config: { baseUrl: 'https://photos.example.test/', authMode: 'api_key' }
        },
        {
          scopeId: 'group',
          config: { defaultCloseMinutes: 30 }
        },
        {
          identityId: 'identity-1',
          scopeId: null,
          config: { authMode: 'session_login' }
        },
        {
          identityId: 'identity-1',
          scopeId: 'group',
          config: { defaultCloseMinutes: 10 }
        }
      ]
    });
  });

  it('applies nl-assistant per-account quota overrides after scope config', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      identities: [
        { id: 'identity-1', wid: 'user@c.us' }
      ],
      pluginInstances: [
        {
          pluginId: assistantManifest.pluginId,
          botProfileId: 'global',
          enabled: true,
          configJson: {
            enabled: true,
            model: { provider: 'openai' },
            quota: {
              enabled: true,
              mode: 'enforce',
              accountDailyLimit: 20,
              accountMonthlyLimit: 500,
              scopeDailyLimit: 200
            }
          }
        }
      ],
      pluginIdentityConfigs: [
        {
          pluginId: assistantManifest.pluginId,
          identityId: 'identity-1',
          botProfileId: 'group',
          configJson: {
            quota: {
              enabled: true,
              mode: 'audit',
              accountDailyLimit: 5,
              accountMonthlyLimit: 50,
              scopeDailyLimit: 25
            }
          }
        }
      ]
    });
    const manager = new PluginManager(db, [assistantManifest]);

    await expect(manager.resolveConfig(assistantManifest.pluginId, 'group', 'identity-1')).resolves.toMatchObject({
      config: {
        enabled: true,
        model: { provider: 'accounts' },
        quota: {
          enabled: true,
          mode: 'audit',
          accountDailyLimit: 5,
          accountMonthlyLimit: 50,
          scopeDailyLimit: 25
        }
      },
      sources: [
        {
          scopeId: 'global'
        },
        {
          identityId: 'identity-1',
          scopeId: 'group'
        }
      ]
    });
  });

  it('deep-merges nested identity config after inherited scope config', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      identities: [
        { id: 'identity-1', wid: 'user@c.us' }
      ],
      pluginInstances: [
        {
          pluginId: assistantManifest.pluginId,
          botProfileId: 'global',
          enabled: true,
          configJson: {
            enabled: true,
            acknowledgement: {
              enabled: true,
              text: 'Parent ack'
            }
          }
        }
      ],
      pluginIdentityConfigs: [
        {
          pluginId: assistantManifest.pluginId,
          identityId: 'identity-1',
          botProfileId: 'group',
          configJson: {
            acknowledgement: {
              text: 'Identity ack'
            }
          }
        }
      ]
    });
    const manager = new PluginManager(db, [assistantManifest]);

    await expect(manager.resolveConfig(assistantManifest.pluginId, 'group', 'identity-1')).resolves.toMatchObject({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          text: 'Identity ack'
        }
      }
    });
  });

  it('ignores identity config when no actor is provided', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      identities: [
        { id: 'identity-1', wid: 'user@c.us' }
      ],
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'global',
          enabled: true,
          configJson: { authMode: 'api_key' }
        }
      ],
      pluginIdentityConfigs: [
        {
          pluginId: 'example.plugin',
          identityId: 'identity-1',
          botProfileId: null,
          configJson: { authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.resolveConfig('example.plugin', 'group')).resolves.toEqual({
      config: {
        authMode: 'api_key'
      },
      sources: [
        {
          scopeId: 'global',
          config: { authMode: 'api_key' }
        }
      ]
    });
  });

  it('configures scoped identity config with validation and audit', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      identities: [
        { id: 'identity-1', wid: 'user@c.us' },
        { id: 'identity-admin', wid: 'admin@c.us' }
      ],
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'global',
          enabled: true,
          configJson: { authMode: 'api_key' }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.configureIdentity(
      'example.plugin',
      'group',
      'identity-1',
      { defaultCloseMinutes: 15 },
      'identity-admin'
    )).resolves.toMatchObject({
      kind: 'updated',
      pluginId: 'example.plugin',
      scopeId: 'group',
      identityId: 'identity-1',
      updatedKeys: ['defaultCloseMinutes']
    });
    await expect(manager.resolveConfig('example.plugin', 'group', 'identity-1')).resolves.toMatchObject({
      config: {
        authMode: 'api_key',
        defaultCloseMinutes: 15
      }
    });
    await expect(manager.resolveConfig('example.plugin', 'group', 'user@c.us')).rejects.toThrow(
      'Authoritative identity user@c.us is unavailable.'
    );
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        actorIdentityId: 'identity-admin',
        scopeId: 'group',
        action: 'plugin.identity_config.updated'
      })
    }));
  });

  it('shows direct and effective config in plugin status', async () => {
    const db = createDb({
      scopes: {
        global: null,
        group: 'global'
      },
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'global',
          enabled: true,
          configJson: { defaultCloseMinutes: 45 }
        },
        {
          pluginId: 'example.plugin',
          botProfileId: 'group',
          enabled: false,
          configJson: {}
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.status('example.plugin', 'group')).resolves.toBe(
      [
        'example.plugin@0.1.0',
        'enabled=true',
        'databases=none',
        'directConfig={}',
        'effectiveConfig={"defaultCloseMinutes":45}',
        'inheritance=global -> group'
      ].join('\n')
    );
  });

  it('includes inherited community scope config only while inherited coverage exists', async () => {
    const db = createDb({
      scopes: {
        global: null,
        community: 'global',
        group: 'global'
      },
      groups: [
        {
          id: 'child-group',
          chatId: 'child@g.us',
          scopeIds: ['group'],
          inheritedScopeIds: ['community'],
          communityMetadata: {
            linkedParentChatId: 'community@g.us'
          }
        }
      ],
      pluginInstances: [
        {
          pluginId: 'example.plugin',
          botProfileId: 'community',
          enabled: true,
          configJson: { defaultCloseMinutes: 30, authMode: 'api_key' }
        },
        {
          pluginId: 'example.plugin',
          botProfileId: 'group',
          enabled: false,
          configJson: { authMode: 'session_login' }
        }
      ]
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.isEnabled('example.plugin', 'group')).resolves.toBe(true);
    await expect(manager.resolveConfig('example.plugin', 'group')).resolves.toEqual({
      config: {
        defaultCloseMinutes: 30,
        authMode: 'session_login'
      },
      sources: [
        {
          scopeId: 'community',
          config: { defaultCloseMinutes: 30, authMode: 'api_key' }
        },
        {
          scopeId: 'group',
          config: { authMode: 'session_login' }
        }
      ]
    });

    const child = db.__groups.find((group) => group.chatId === 'child@g.us');
    if (!child) {
      throw new Error('expected child group');
    }
    child.inheritedScopeIds = [];

    await expect(manager.isEnabled('example.plugin', 'group')).resolves.toBe(false);
    await expect(manager.resolveConfig('example.plugin', 'group')).resolves.toEqual({
      config: {
        authMode: 'session_login'
      },
      sources: [
        {
          scopeId: 'group',
          config: { authMode: 'session_login' }
        }
      ]
    });
  });

  it('keeps the Core API text for a scope this account does not hold', async () => {
    const db = createDb({ scopes: { a: null }, pluginInstances: [] });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    // Released plugins match this exact message (Poll Assistant's ballot cleanup).
    await expect(manager.resolveConfig('example.plugin', 'gone')).rejects.toThrow(/^Unknown scope: gone$/);
    await expect(manager.configure('example.plugin', 'gone', {})).rejects.toThrow(/^Unknown scope: gone$/);
    await expect(manager.setEnabled('example.plugin', 'gone', true)).rejects.toThrow(/^Unknown scope: gone$/);
  });

  it('rejects cyclic scope trees', async () => {
    const db = createDb({
      scopes: {
        a: 'b',
        b: 'a'
      },
      pluginInstances: []
    });
    const manager = new PluginManager(db, TEST_PLUGIN_MANIFESTS);

    await expect(manager.resolveConfig('example.plugin', 'a')).rejects.toThrow('Bot Profile hierarchy contains a cycle at a');
  });
});

function sourceBackedMigrationPlugin(
  pluginId: string,
  migrateData: (context: PluginLifecycleContext) => Promise<void>
): BotPlugin {
  return {
    manifest: validatePluginManifest({
      ...TEST_PLUGIN_MANIFESTS[0]!,
      pluginId,
      version: '0.8.0',
      dataVersion: '8',
      messageNamespace: pluginId,
      descriptionKey: `${pluginId}.description`,
      defaultMessages: {
        [`${pluginId}.description`]: `${pluginId} description.`
      }
    }),
    lifecycle: { migrateData }
  };
}

function sourceBackedInstallation(plugin: BotPlugin, dataVersion: string): Record<string, unknown> {
  return {
    id: `installation-${plugin.manifest.pluginId}`,
    pluginId: plugin.manifest.pluginId,
    version: '0.7.0',
    status: 'INSTALLED',
    sourceKind: 'BUNDLED',
    sourceUri: null,
    installedPath: null,
    packageName: null,
    checksumSha256: null,
    trustLevel: 'OFFICIAL',
    manifestJson: {},
    packageManifestJson: {},
    compatibilityJson: {},
    dependencyJson: [],
    dataVersion,
    installedAt: new Date('2026-08-01T00:00:00.000Z'),
    updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    removedAt: null,
    lastVerifiedAt: null,
    lastError: null
  };
}

function createDb(input: {
  scopes: Record<string, string | null>;
  pluginInstances: Array<{ pluginId: string; botProfileId: string; enabled: boolean; configJson: Record<string, unknown> }>;
  identities?: Array<{ id: string; wid: string }> | undefined;
  pluginIdentityConfigs?: Array<{ pluginId: string; identityId: string; botProfileId: string | null; configJson: Record<string, unknown> }> | undefined;
  groups?: Array<{
    id: string;
    chatId: string;
    scopeIds?: string[] | undefined;
    inheritedScopeIds?: string[] | undefined;
    communityMetadata?: { linkedParentChatId: string | null } | undefined;
    coveragePolicy?: { enabled: boolean } | undefined;
  }> | undefined;
}): PrismaClient & {
  __groups: NonNullable<Parameters<typeof createDb>[0]['groups']>;
} {
  const groups = input.groups ?? [];
  const identities = [...(input.identities ?? [])];
  const pluginIdentityConfigs = (input.pluginIdentityConfigs ?? []).map((config, index) => ({
    id: `plugin-identity-config-${index}`,
    ...config
  }));
  return {
    __groups: groups,
    botProfile: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (!(where.id in input.scopes)) {
          return null;
        }
        return {
          id: where.id,
          parentScopeId: input.scopes[where.id]
        };
      })
    },
    pluginInstance: {
      findUnique: vi.fn(async ({ where }: { where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } } }) => {
        const key = where.pluginId_botProfileId;
        return input.pluginInstances.find((instance) => instance.pluginId === key.pluginId && instance.botProfileId === key.botProfileId) ?? null;
      }),
      findFirst: vi.fn(async ({ where }: {
        where: {
          pluginId: string;
          enabled?: boolean | undefined;
          botProfileId?: string | { in: string[] } | undefined;
        };
      }) =>
        input.pluginInstances.find((instance) =>
          instance.pluginId === where.pluginId &&
          (where.enabled === undefined || instance.enabled === where.enabled) &&
          scopeIdMatches(instance.botProfileId, where.botProfileId)
        ) ?? null
      ),
      findMany: vi.fn(async ({ where }: {
        where: {
          pluginId: string | { in: string[] };
          botProfileId: { in: string[] };
          enabled?: boolean | undefined;
        };
      }) =>
        input.pluginInstances.filter((instance) =>
          pluginIdMatches(instance.pluginId, where.pluginId) &&
          where.botProfileId.in.includes(instance.botProfileId) &&
          (where.enabled === undefined || instance.enabled === where.enabled)
        )
      )
    },
    pluginIdentityConfig: {
      findFirst: vi.fn(async ({ where }: {
        where: {
          pluginId: string;
          identityId: string;
          botProfileId: string | null;
        };
      }) =>
        pluginIdentityConfigs.find((config) =>
          config.pluginId === where.pluginId &&
          config.identityId === where.identityId &&
          config.botProfileId === where.botProfileId
        ) ?? null
      ),
      findMany: vi.fn(async ({ where }: {
        where: {
          pluginId: string;
          identityId: string;
          OR: Array<{ botProfileId: string | null }>;
        };
      }) => {
        const scopeIds = where.OR.map((condition) => condition.botProfileId);
        return pluginIdentityConfigs.filter((config) =>
          config.pluginId === where.pluginId &&
          config.identityId === where.identityId &&
          scopeIds.includes(config.botProfileId)
        );
      }),
      upsert: vi.fn(async ({ where, create, update }: {
        where: {
          pluginId_identityId_scopeId?: { pluginId: string; identityId: string; scopeId: string };
          whatsAppAccountId_pluginId_identityId_botProfileId?: { pluginId: string; identityId: string; botProfileId: string };
        };
        create: { pluginId: string; identityId: string; botProfileId: string; configJson: Record<string, unknown> };
        update: { configJson: Record<string, unknown> };
      }) => {
        const key = where.whatsAppAccountId_pluginId_identityId_botProfileId ?? where.pluginId_identityId_scopeId!;
        const existing = pluginIdentityConfigs.find((config) =>
          config.pluginId === key.pluginId &&
          config.identityId === key.identityId &&
          config.botProfileId === ('botProfileId' in key ? key.botProfileId : key.scopeId)
        );
        if (existing) {
          existing.configJson = update.configJson;
          return existing;
        }
        const record = {
          id: `plugin-identity-config-${pluginIdentityConfigs.length}`,
          ...create
        };
        pluginIdentityConfigs.push(record);
        return record;
      }),
      update: vi.fn(async ({ where, data }: {
        where: { id: string };
        data: { configJson: Record<string, unknown> };
      }) => {
        const existing = pluginIdentityConfigs.find((config) => config.id === where.id);
        if (!existing) {
          throw new Error(`missing plugin identity config ${where.id}`);
        }
        existing.configJson = data.configJson;
        return existing;
      }),
      deleteMany: vi.fn(async ({ where }: {
        where: { pluginId: string; identityId: string; botProfileId: string };
      }) => {
        const before = pluginIdentityConfigs.length;
        for (let index = pluginIdentityConfigs.length - 1; index >= 0; index -= 1) {
          const config = pluginIdentityConfigs[index];
          if (!config) {
            continue;
          }
          if (
            config.pluginId === where.pluginId &&
            config.identityId === where.identityId &&
            config.botProfileId === where.botProfileId
          ) {
            pluginIdentityConfigs.splice(index, 1);
          }
        }
        return { count: before - pluginIdentityConfigs.length };
      })
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; wid?: string } }) => {
        const identity = identities.find((candidate) =>
          (where.id !== undefined && candidate.id === where.id) ||
          (where.wid !== undefined && candidate.wid === where.wid)
        );
        return identity ? { ...identity, aliases: [] } : null;
      }),
      findFirst: vi.fn(async ({ where }: { where: { wid: { in: string[] } } }) =>
        identities.find((identity) => where.wid.in.includes(identity.wid)) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const existing = identities.find((identity) => identity.id === where.id);
        if (!existing) {
          throw new Error(`missing identity ${where.id}`);
        }
        Object.assign(existing, data);
        return existing;
      }),
      create: vi.fn(async ({ data }: { data: { wid: string; displayName?: string | null } }) => {
        const identity = {
          id: `identity-${identities.length + 1}`,
          wid: data.wid
        };
        identities.push(identity);
        return identity;
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      upsert: vi.fn(async () => ({}))
    },
    chatProfile: {
      findMany: vi.fn(async ({ where }: { where: { botProfileId?: string; groupId?: string } }) => {
        if (where.botProfileId) {
          return groups
            .filter((group) =>
              group.scopeIds?.includes(where.botProfileId!) ||
              group.inheritedScopeIds?.includes(where.botProfileId!)
            )
            .map((group, index) => ({
              id: `scope-group-${index}`,
              groupId: group.id
            }));
        }
        const group = groups.find((candidate) => candidate.id === where.groupId);
        return (group?.inheritedScopeIds ?? []).map((botProfileId, index) => ({
          id: `inherited-scope-group-${index}`,
          botProfileId
        }));
      })
    },
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: { where: { chatId?: string; runtimeBindingId_chatId?: { chatId: string } } }) => {
        const chatId = where.runtimeBindingId_chatId?.chatId ?? where.chatId;
        const group = groups.find((candidate) => candidate.chatId === chatId);
        return group
          ? {
              coveragePolicy: group.coveragePolicy ?? null
            }
          : null;
      })
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data)
    }
  } as unknown as PrismaClient & { __groups: typeof groups };
}

function scopeIdMatches(scopeId: string, filter: string | { in: string[] } | undefined): boolean {
  if (filter === undefined) {
    return true;
  }
  return typeof filter === 'string'
    ? scopeId === filter
    : filter.in.includes(scopeId);
}

function pluginIdMatches(pluginId: string, filter: string | { in: string[] }): boolean {
  return typeof filter === 'string'
    ? pluginId === filter
    : filter.in.includes(pluginId);
}
