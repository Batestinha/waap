import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import {
  createPluginDatabaseRegistry,
  pluginDatabaseFilePath
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';

const tempDirs: string[] = [];

describe('runtime plugin startup migrations', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates declared plugin databases even when an empty sqlite file already exists', async () => {
    const packageDir = tempDir();
    const rootDir = tempDir();
    const migrationsDir = path.join(packageDir, 'migrations/events');
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(path.join(migrationsDir, '001_init.sql'), [
      'CREATE TABLE event_records (id TEXT PRIMARY KEY, value TEXT NOT NULL);',
      "INSERT INTO event_records (id, value) VALUES ('event-1', 'migrated');"
    ].join('\n'));
    const plugin = testPlugin();
    const declaration = plugin.manifest.databases![0]!;
    const filePath = pluginDatabaseFilePath(rootDir, 'profile-1', plugin.manifest.pluginId, declaration);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, '');

    const lockQueries: unknown[] = [];
    const db = {
      $executeRaw: async (query: unknown) => {
        lockQueries.push(query);
        return 1;
      },
      $transaction: async (operation: (client: PrismaClient) => Promise<unknown>) => operation(db as PrismaClient)
    } as unknown as PrismaClient;
    const manager = new PluginManager(db, [plugin.manifest], undefined, {
      whatsAppAccountId: 'profile-1',
      pluginDatabaseDir: rootDir,
      runtimePluginSources: [{ plugin, packageDir }]
    });

    await manager.prepareSourceBackedDatabases();
    await manager.prepareSourceBackedDatabases();

    // Each preparation takes the plugin lifecycle, account lifecycle, and
    // account/plugin migration locks. The second pass proves this remains
    // idempotent while still participating in all three exclusion domains.
    expect(lockQueries).toHaveLength(6);

    const registry = createPluginDatabaseRegistry({
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: plugin.manifest.pluginId,
      declarations: [declaration]
    });
    try {
      expect(registry.open('events').get('SELECT value FROM event_records WHERE id = ?', 'event-1')).toEqual({
        value: 'migrated'
      });
    } finally {
      registry.closeAll();
    }
  });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wabp-plugin-runtime-'));
  tempDirs.push(dir);
  return dir;
}

function testPlugin(): BotPlugin {
  return {
    manifest: {
      pluginId: 'vendor.events',
      kind: 'managed_group',
      version: '1.0.0',
      coreApiRange: '>=0.1.0',
      messageNamespace: 'vendor.events',
      descriptionKey: 'vendor.events.description',
      defaultMessages: { 'vendor.events.description': 'Events' },
      commands: ['/vendor-events'],
      eventSubscriptions: [],
      requiredPermissions: [],
      requiredBotCapabilities: [],
      dangerousActions: [],
      backgroundJobs: [],
      cancellation: { workflows: [] },
      dependencies: [],
      configSchema: { parse: (value: unknown) => value ?? {} } as never,
      databases: [{
        name: 'events',
        engine: 'sqlite',
        binding: 'account',
        migrations: 'migrations/events'
      }]
    }
  };
}
