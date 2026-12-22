import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PluginInstallationStatus } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';
import { migrateOfficialPluginIds } from '../src/platform/pluginRuntime/manager/officialPluginIdMigration';
import { pluginDatabaseDirectory } from '../src/platform/pluginRuntime/runtime/pluginDatabase';

// Adoption consumes the historical package identity, never an executable plugin.
const adoptionPackages = new Map([
  ['official.event-manager', { name: 'Community Events', version: '0.20.2' }],
  ['official.archive-courier', { name: 'Send Group History', version: '0.5.0' }]
]);
const renamedPackages: string[] = [];
const packageDirectoryFor = async (pluginId: string) => {
  const identity = adoptionPackages.get(pluginId);
  if (!identity) throw new Error('Unexpected adoption target ' + pluginId);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'renamed-plugin-package-'));
  renamedPackages.push(directory);
  await writeFile(path.join(directory, 'wa-plugin.json'), JSON.stringify({
    ...identity, schemaVersion: 1, pluginId, kind: 'managed_group', description: 'Migration fixture',
    coreApiRange: '^0.3.0', entrypoint: 'dist/index.js', eventSubscriptions: ['message'],
    messageNamespace: pluginId, descriptionKey: pluginId + '.description', cancellation: { workflows: [] }
  }));
  return directory;
};
afterAll(async () => { for (const directory of renamedPackages) await rm(directory, { recursive: true, force: true }); });

describe('official plugin id migration', () => {
  it('does not need optional source packages when legacy IDs are absent', async () => {
    const state = migrationState();
    for (const rows of Object.values(state)) rows.splice(0);
    const result = await migrateOfficialPluginIds(fakeDb(state), {
      packageDirectoryFor: async () => { throw new Error('No package should be requested'); }
    });
    expect(result).toHaveLength(2);
    expect(result.every(entry => entry.pluginInstallationsPromoted === 0 && entry.pluginConfigsMigrated === 0)).toBe(true);
    expect(Object.values(state).every(rows => rows.length === 0)).toBe(true);
  });

  it('retains every legacy row if any required verified package is unavailable', async () => {
    const state = migrationState();
    const before = JSON.stringify(state);
    await expect(migrateOfficialPluginIds(fakeDb(state), {
      packageDirectoryFor: async pluginId => pluginId === 'official.archive-courier'
        ? packageDirectoryFor(pluginId) : undefined
    })).rejects.toThrow('requires a verified official.event-manager package');
    expect(JSON.stringify(state)).toBe(before);
  });

  it('renames persisted old official plugin ids and moves plugin database files', async () => {
    const pluginDatabaseDir = await mkdtemp(path.join(os.tmpdir(), 'official-plugin-id-migration-'));
    try {
      const oldEventsDbDir = pluginDatabaseDirectory(pluginDatabaseDir, 'profile-1', 'official.events');
      await mkdir(oldEventsDbDir, { recursive: true });
      await writeFile(path.join(oldEventsDbDir, 'events.sqlite'), 'sqlite-data');

      const state = migrationState();
      const result = await migrateOfficialPluginIds(fakeDb(state), {
        packageDirectoryFor,
        pluginDatabaseDir,
        whatsAppAccountId: 'profile-1'
      });

      expect(result.find((entry) => entry.pluginId === 'official.event-manager')).toMatchObject({
        previousPluginId: 'official.events',
        pluginInstancesMerged: 1,
        pluginInstallationsPromoted: 1,
        pluginDatabaseDirectoriesMoved: 1
      });
      expect(result.find((entry) => entry.pluginId === 'official.archive-courier')).toMatchObject({
        previousPluginId: 'official.archive-history-on-join',
        pluginInstancesRenamed: 1,
        pluginInstallationsPromoted: 1
      });

      expect(state.pluginInstances).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'events-new',
          pluginId: 'official.event-manager',
          botProfileId: 'scope-1',
          enabled: true,
          configJson: {
            enabled: true,
            timezone: 'Europe/Lisbon'
          }
        }),
        expect.objectContaining({
          id: 'history-old',
          pluginId: 'official.archive-courier',
          botProfileId: 'scope-2',
          enabled: true,
          configJson: { introText: 'Welcome.' }
        })
      ]));
      expect(state.pluginInstances.some((row) => row.pluginId === 'official.events')).toBe(false);
      expect(state.pluginInstances.some((row) => row.pluginId === 'official.archive-history-on-join')).toBe(false);

      expect(state.pluginInstallations).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'events-install',
          pluginId: 'official.event-manager',
          status: PluginInstallationStatus.INSTALLED,
          packageManifestJson: expect.objectContaining({
            pluginId: 'official.event-manager',
            name: 'Community Events'
          })
        }),
        expect.objectContaining({
          id: 'history-install',
          pluginId: 'official.archive-courier',
          status: PluginInstallationStatus.INSTALLED,
          packageManifestJson: expect.objectContaining({
            pluginId: 'official.archive-courier',
            name: 'Send Group History'
          })
        })
      ]));
      expect(state.pluginDefinitions.some((row) => row.pluginId === 'official.events')).toBe(false);
      expect(state.pluginDataRecords[0]?.pluginId).toBe('official.event-manager');
      expect(state.pluginDataMigrations[0]?.pluginId).toBe('official.event-manager');
      expect(state.pluginQuotaUsages[0]?.pluginId).toBe('official.event-manager');

      await expect(access(path.join(
        pluginDatabaseDirectory(pluginDatabaseDir, 'profile-1', 'official.event-manager'),
        'events.sqlite'
      ))).resolves.toBeUndefined();
      await expect(access(oldEventsDbDir)).rejects.toThrow();
    } finally {
      await rm(pluginDatabaseDir, { recursive: true, force: true });
    }
  });

  it('migrates community-event location and removes obsolete weather paths', async () => {
    const state = migrationState();
    state.pluginInstances.push({
      id: 'events-legacy-config',
      pluginId: 'official.event-manager',
      botProfileId: 'scope-legacy',
      enabled: true,
      configJson: {
        eventProfiles: [{
          id: 'climbing',
          questions: [{ key: 'crag' }],
          calendar: {
            locationQuestionKey: 'crag',
            durationMinutes: 240
          },
          weather: {
            enabled: true,
            locationSource: 'weather-default',
            location: {
              label: 'Lisbon',
              latitude: 38.7223,
              longitude: -9.1393,
              timezone: 'Europe/Lisbon'
            },
            metrics: {
              temperature: true,
              tide: false
            }
          }
        }]
      } as never
    });

    const result = await migrateOfficialPluginIds(fakeDb(state), { packageDirectoryFor });
    expect(result.find((entry) => entry.pluginId === 'official.event-manager')).toMatchObject({
      pluginConfigsMigrated: 1
    });
    expect(state.pluginInstances.find((row) => row.id === 'events-legacy-config')?.configJson).toEqual({
      eventProfiles: [{
        id: 'climbing',
        questions: [{ key: 'crag' }],
        location: {
          source: 'question',
          questionKey: 'crag'
        },
        calendar: {
          durationMinutes: 240
        },
        weather: {
          enabled: true
        }
      }]
    });
  });

  it('scrubs legacy calendar publication secrets after deployment-file cutover', async () => {
    const state = migrationState();
    state.pluginInstances.push({
      id: 'events-legacy-publication',
      pluginId: 'official.event-manager',
      botProfileId: 'scope-publication',
      enabled: true,
      configJson: {
        calendars: [{
          id: 'events',
          label: 'Events',
          publication: {
            enabled: true,
            endpointUrl: 'https://gallery.example.test/calendar',
            secretSource: 'piwigo-default',
            secret: 'legacy-inline-secret',
            secretFieldName: 'bot_secret',
            feedId: 'events'
          }
        }]
      } as never
    });

    const result = await migrateOfficialPluginIds(fakeDb(state), { packageDirectoryFor });

    expect(result.find((entry) => entry.pluginId === 'official.event-manager')).toMatchObject({
      pluginConfigsMigrated: 1
    });
    expect(state.pluginInstances.find((row) => row.id === 'events-legacy-publication')?.configJson).toEqual({
      calendars: [{
        id: 'events',
        label: 'Events',
        publication: {
          enabled: true,
          endpointUrl: 'https://gallery.example.test/calendar',
          secretFieldName: 'bot_secret',
          feedId: 'events'
        }
      }]
    });
  });
});

function migrationState() {
  const installedAt = new Date('2026-07-10T00:00:00.000Z');
  return {
    pluginInstances: [
      {
        id: 'events-old',
        pluginId: 'official.events',
        botProfileId: 'scope-1',
        enabled: true,
        configJson: { enabled: true, timezone: 'UTC' }
      },
      {
        id: 'events-new',
        pluginId: 'official.event-manager',
        botProfileId: 'scope-1',
        enabled: false,
        configJson: { timezone: 'Europe/Lisbon' }
      },
      {
        id: 'history-old',
        pluginId: 'official.archive-history-on-join',
        botProfileId: 'scope-2',
        enabled: true,
        configJson: { introText: 'Welcome.' }
      }
    ],
    pluginInstallations: [
      {
        id: 'events-install',
        pluginId: 'official.events',
        version: '0.1.0',
        status: PluginInstallationStatus.INSTALLED,
        installedAt,
        packageManifestJson: { pluginId: 'official.events' },
        compatibilityJson: {},
        dependencyJson: []
      },
      {
        id: 'history-install',
        pluginId: 'official.archive-history-on-join',
        version: '0.1.0',
        status: PluginInstallationStatus.INSTALLED,
        installedAt,
        packageManifestJson: { pluginId: 'official.archive-history-on-join' },
        compatibilityJson: {},
        dependencyJson: []
      }
    ],
    pluginDefinitions: [
      {
        id: 'events-definition',
        pluginId: 'official.events',
        version: '0.1.0',
        name: 'Events',
        description: 'Old events definition.'
      }
    ],
    pluginIdentityConfigs: [
      {
        id: 'identity-old',
        whatsAppAccountId: 'profile-1',
        pluginId: 'official.events',
        identityId: 'identity-1',
        unitId: 'scope-1',
        configJson: { enabled: true }
      }
    ],
    pluginDataRecords: [
      {
        id: 'data-old',
        pluginId: 'official.events',
        unitId: null,
        key: 'state',
        valueJson: { ok: true }
      }
    ],
    pluginDataMigrations: [
      {
        id: 'migration-old',
        whatsAppAccountId: 'profile-1',
        pluginId: 'official.events',
        toDataVersion: '1'
      }
    ],
    pluginQuotaUsages: [
      {
        id: 'quota-old',
        runtimeBindingId: 'runtime-1',
        pluginId: 'official.events',
        identityId: 'identity-1',
        scopeKey: 'scope-1',
        provider: 'provider',
        periodKind: 'day',
        periodKey: '2026-07-10',
        requestCount: 2
      }
    ]
  };
}

function fakeDb(state: ReturnType<typeof migrationState>) {
  return {
    pluginInstance: model(state.pluginInstances),
    pluginInstallation: model(state.pluginInstallations),
    pluginDefinition: model(state.pluginDefinitions),
    pluginIdentityConfig: model(state.pluginIdentityConfigs),
    pluginDataRecord: model(state.pluginDataRecords),
    pluginDataMigration: model(state.pluginDataMigrations),
    pluginQuotaUsage: model(state.pluginQuotaUsages)
  } as never;
}

function model<T extends { id: string }>(rows: T[]) {
  return {
    findMany: async (input?: { where?: Partial<T> }) => rows.filter((row) => matchesWhere(row, input?.where)),
    findFirst: async (input?: { where?: Partial<T> }) => rows.find((row) => matchesWhere(row, input?.where)) ?? null,
    update: async (input: { where: { id: string }; data: Partial<T> }) => {
      const row = rows.find((candidate) => candidate.id === input.where.id);
      if (!row) {
        throw new Error(`Unknown row ${input.where.id}`);
      }
      Object.assign(row, input.data);
      return row;
    },
    delete: async (input: { where: { id: string } }) => {
      const index = rows.findIndex((candidate) => candidate.id === input.where.id);
      if (index === -1) {
        throw new Error(`Unknown row ${input.where.id}`);
      }
      return rows.splice(index, 1)[0];
    }
  };
}

function matchesWhere<T extends Record<string, unknown>>(row: T, where: Partial<T> | undefined): boolean {
  if (!where) {
    return true;
  }
  return Object.entries(where).every(([key, value]) => {
    const list = (value as { in?: unknown[] } | undefined)?.in;
    return Array.isArray(list) ? list.includes(row[key]) : row[key] === value;
  });
}
