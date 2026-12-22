import { createHash } from 'node:crypto';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { PrismaClient } from '@prisma/client';
import { vi } from 'vitest';
import type { PluginPackageManifestInput } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';

export interface TestPluginDb {
  whatsAppAccounts: Array<{ id: string }>;
  pluginInstallations: Array<Record<string, any>>;
  pluginDefinitions: Array<Record<string, any>>;
  pluginInstances: Array<{ pluginId: string; botProfileId: string; enabled: boolean; configJson: Record<string, unknown> }>;
  pluginIdentityConfigs: Array<Record<string, any>>;
  pluginDataMigrations: Array<Record<string, any>>;
  pluginDataRecords: Array<Record<string, any>>;
  pluginQuotaUsages: Array<Record<string, any>>;
  pluginRuntimeActivations: Array<Record<string, any>>;
  pluginRuntimeDrainAcks: Array<Record<string, any>>;
  pluginRemovalAccountAcks: Array<Record<string, any>>;
  pluginRuntimeRevision: Record<string, any> | null;
  permissions: Array<Record<string, any>>;
  roles: Array<Record<string, any>>;
  rolePermissions: Array<Record<string, any>>;
  roleAssignments: Array<Record<string, any>>;
  db: PrismaClient;
}

export function createPluginDb(): TestPluginDb {
  const state: Omit<TestPluginDb, 'db'> = {
    whatsAppAccounts: [],
    pluginInstallations: [],
    pluginDefinitions: [],
    pluginInstances: [],
    pluginIdentityConfigs: [],
    pluginDataMigrations: [],
    pluginDataRecords: [],
    pluginQuotaUsages: [],
    pluginRuntimeActivations: [],
    pluginRuntimeDrainAcks: [],
    pluginRemovalAccountAcks: [],
    pluginRuntimeRevision: null,
    permissions: [], roles: [], rolePermissions: [], roleAssignments: []
  };
  const db = {
    // The store resolves the account context against crew settings. Fixtures start with no crews.
    crewRoster: { findUnique: vi.fn(async () => null) },
    botSetting: { findUnique: vi.fn(async () => null) },
    whatsAppAccount: {
      findMany: vi.fn(async () => state.whatsAppAccounts)
    },
    pluginInstallation: {
      create: vi.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = {
          id: `installation-${state.pluginInstallations.length + 1}`,
          installedAt: new Date(),
          updatedAt: new Date(),
          removedAt: null,
          lastVerifiedAt: null,
          lastError: null,
          ...data
        };
        state.pluginInstallations.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, any> }) =>
        state.pluginInstallations.find((row) => matchesWhere(row, where)) ?? null
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.pluginInstallations.find((row) => row.id === where.id) ?? null
      ),
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginInstallations.filter((row) => matchesWhere(row, where ?? {}))
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = state.pluginInstallations.find((candidate) => candidate.id === where.id);
        if (!row) {
          throw new Error(`missing installation ${where.id}`);
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const rows = state.pluginInstallations.filter((row) => matchesWhere(row, where));
        for (const row of rows) {
          Object.assign(row, data, { updatedAt: new Date() });
        }
        return { count: rows.length };
      })
    },
    pluginDefinition: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginDefinitions.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginDefinitions.find((row) => matchesWhere(row, where ?? {})) ?? null
      ),
      upsert: vi.fn(async ({ where, create, update }: { where: { pluginId_version: { pluginId: string; version: string } }; create: Record<string, any>; update: Record<string, any> }) => {
        const key = where.pluginId_version;
        const row = state.pluginDefinitions.find((candidate) => candidate.pluginId === key.pluginId && candidate.version === key.version);
        if (row) {
          Object.assign(row, update);
          return row;
        }
        const next = { id: `definition-${state.pluginDefinitions.length + 1}`, ...create };
        state.pluginDefinitions.push(next);
        return next;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = rowById(state.pluginDefinitions, where.id, 'definition');
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => deleteById(state.pluginDefinitions, where.id, 'definition'))
    },
    pluginIdentityConfig: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginIdentityConfigs.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginIdentityConfigs.find((row) => matchesWhere(row, where ?? {})) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = rowById(state.pluginIdentityConfigs, where.id, 'plugin identity config');
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => deleteById(state.pluginIdentityConfigs, where.id, 'plugin identity config'))
    },
    pluginQuotaUsage: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginQuotaUsages.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginQuotaUsages.find((row) => matchesWhere(row, where ?? {})) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = rowById(state.pluginQuotaUsages, where.id, 'plugin quota usage');
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => deleteById(state.pluginQuotaUsages, where.id, 'plugin quota usage'))
    },
    pluginInstance: {
      findUnique: vi.fn(async ({ where }: { where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } } }) => {
        const key = where.pluginId_botProfileId;
        return state.pluginInstances.find((row) => row.pluginId === key.pluginId && row.botProfileId === key.botProfileId) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginInstances.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginInstances.find((row) => matchesWhere(row, where ?? {})) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = rowById(state.pluginInstances as Array<Record<string, any>>, where.id, 'plugin instance');
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) =>
        deleteById(state.pluginInstances as Array<Record<string, any>>, where.id, 'plugin instance')
      ),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const rows = state.pluginInstances.filter((row) => matchesWhere(row, where));
        for (const row of rows) {
          Object.assign(row, data);
        }
        return { count: rows.length };
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } }; create: any; update: any }) => {
        const key = where.pluginId_botProfileId;
        const row = state.pluginInstances.find((candidate) => candidate.pluginId === key.pluginId && candidate.botProfileId === key.botProfileId);
        if (row) {
          Object.assign(row, update);
          return row;
        }
        const next = { id: `plugin-instance-${state.pluginInstances.length + 1}`, ...create };
        state.pluginInstances.push(next);
        return next;
      })
    },
    pluginDataMigration: {
      findUnique: vi.fn(async ({ where }: { where: { whatsAppAccountId_pluginId_toDataVersion: { whatsAppAccountId: string; pluginId: string; toDataVersion: string } } }) => {
        const key = where.whatsAppAccountId_pluginId_toDataVersion;
        return state.pluginDataMigrations.find((row) =>
          row.whatsAppAccountId === key.whatsAppAccountId &&
          row.pluginId === key.pluginId &&
          row.toDataVersion === key.toDataVersion
        ) ?? null;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { whatsAppAccountId_pluginId_toDataVersion: { whatsAppAccountId: string; pluginId: string; toDataVersion: string } }; create: any; update: any }) => {
        const key = where.whatsAppAccountId_pluginId_toDataVersion;
        const row = state.pluginDataMigrations.find((candidate) =>
          candidate.whatsAppAccountId === key.whatsAppAccountId &&
          candidate.pluginId === key.pluginId &&
          candidate.toDataVersion === key.toDataVersion
        );
        if (row) {
          Object.assign(row, update);
          return row;
        }
        const next = { id: `migration-${state.pluginDataMigrations.length + 1}`, ...create };
        state.pluginDataMigrations.push(next);
        return next;
      }),
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginDataMigrations.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginDataMigrations.find((row) => matchesWhere(row, where ?? {})) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id?: string; whatsAppAccountId_pluginId_toDataVersion?: { whatsAppAccountId: string; pluginId: string; toDataVersion: string } }; data: any }) => {
        const key = where.whatsAppAccountId_pluginId_toDataVersion;
        const row = where.id
          ? state.pluginDataMigrations.find((candidate) => candidate.id === where.id)
          : state.pluginDataMigrations.find((candidate) =>
            candidate.whatsAppAccountId === key?.whatsAppAccountId &&
            candidate.pluginId === key?.pluginId &&
            candidate.toDataVersion === key?.toDataVersion
          );
        if (!row) {
          throw new Error('missing migration');
        }
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => deleteById(state.pluginDataMigrations, where.id, 'migration'))
    },
    pluginDataRecord: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginDataRecords.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findFirst: vi.fn(async ({ where }: { where: Record<string, any> }) =>
        state.pluginDataRecords.find((row) => matchesWhere(row, where)) ?? null
      ),
      create: vi.fn(async ({ data }: { data: any }) => {
        const row = { id: `data-${state.pluginDataRecords.length + 1}`, ...data };
        state.pluginDataRecords.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: any }) => {
        const row = state.pluginDataRecords.find((candidate) => candidate.id === where.id);
        if (!row) {
          throw new Error('missing data record');
        }
        Object.assign(row, data);
        return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => deleteById(state.pluginDataRecords, where.id, 'data record')),
      deleteMany: vi.fn(async ({ where }: { where: any }) => {
        const before = state.pluginDataRecords.length;
        state.pluginDataRecords = state.pluginDataRecords.filter((row) => !matchesWhere(row, where));
        return { count: before - state.pluginDataRecords.length };
      })
    },
    pluginRuntimeActivation: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginRuntimeActivations.filter((row) => matchesWhere(row, where ?? {}))
      )
    },
    pluginRuntimeDrainAck: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, any> }) =>
        state.pluginRuntimeDrainAcks.find(row => matchesWhere(row, where)) ?? null
      ),
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginRuntimeDrainAcks.filter((row) => matchesWhere(row, where ?? {}))
      )
    },
    pluginRemovalAccountAck: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, any> } = {}) =>
        state.pluginRemovalAccountAcks.filter((row) => matchesWhere(row, where ?? {}))
      ),
      findUnique: vi.fn(async ({ where }: { where: { pluginInstallationId_whatsAppAccountId: { pluginInstallationId: string; whatsAppAccountId: string } } }) => {
        const key = where.pluginInstallationId_whatsAppAccountId;
        return state.pluginRemovalAccountAcks.find((row) =>
          row.pluginInstallationId === key.pluginInstallationId
          && row.whatsAppAccountId === key.whatsAppAccountId
        ) ?? null;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { pluginInstallationId_whatsAppAccountId: { pluginInstallationId: string; whatsAppAccountId: string } }; create: Record<string, any>; update: Record<string, any> }) => {
        const key = where.pluginInstallationId_whatsAppAccountId;
        const existing = state.pluginRemovalAccountAcks.find((row) =>
          row.pluginInstallationId === key.pluginInstallationId
          && row.whatsAppAccountId === key.whatsAppAccountId
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: `removal-ack-${state.pluginRemovalAccountAcks.length + 1}`, ...create };
        state.pluginRemovalAccountAcks.push(row);
        return row;
      })
    },
    pluginRuntimeRevision: {
      findUnique: vi.fn(async () => state.pluginRuntimeRevision)
    },
    permission: {
      upsert: vi.fn(async ({ where, create, update }: { where: { action: string }; create: any; update: any }) => {
        const row = state.permissions.find((candidate) => candidate.action === where.action);
        if (row) {
          Object.assign(row, update);
          return row;
        }
        const next = { id: `permission-${state.permissions.length + 1}`, ...create };
        state.permissions.push(next);
        return next;
      }),
      findMany: vi.fn(async ({ where }: { where: { action: { in: string[] } } }) =>
        state.permissions.filter((row) => where.action.in.includes(row.action)))
    },
    role: {
      findMany: vi.fn(async ({ where }: { where: { name: { startsWith: string }; builtIn: boolean } }) =>
        state.roles.filter((row) => row.name.startsWith(where.name.startsWith) && row.builtIn === where.builtIn)
          .map((row) => ({ ...row, permissions: state.rolePermissions.filter((permission) => permission.roleId === row.id) }))),
      create: vi.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = { id: `role-${state.roles.length + 1}`, ...data }; state.roles.push(row); return row;
      }),
      upsert: vi.fn(async ({ where, create, update }: { where: { name: string }; create: Record<string, any>; update: Record<string, any> }) => {
        const row = state.roles.find((candidate) => candidate.name === where.name);
        if (row) { Object.assign(row, update); return row; }
        const next = { id: `role-${state.roles.length + 1}`, ...create };
        state.roles.push(next); return next;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = state.roles.find((candidate) => candidate.id === where.id)!; Object.assign(row, data); return row;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const index = state.roles.findIndex((row) => row.id === where.id);
        const [row] = state.roles.splice(index, 1);
        state.rolePermissions.splice(0, state.rolePermissions.length, ...state.rolePermissions.filter((permission) => permission.roleId !== where.id));
        state.roleAssignments.splice(0, state.roleAssignments.length, ...state.roleAssignments.filter((assignment) => assignment.roleId !== where.id));
        return row;
      })
    },
    rolePermission: {
      upsert: vi.fn(async ({ where, create, update }: { where: { roleId_permissionId: { roleId: string; permissionId: string } }; create: Record<string, any>; update: Record<string, any> }) => {
        const key = where.roleId_permissionId;
        const row = state.rolePermissions.find((candidate) => candidate.roleId === key.roleId && candidate.permissionId === key.permissionId);
        if (row) { Object.assign(row, update); return row; }
        const next = { id: `role-permission-${state.rolePermissions.length + 1}`, ...create };
        state.rolePermissions.push(next); return next;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = { id: `role-permission-${state.rolePermissions.length + 1}`, ...data };
        state.rolePermissions.push(row); return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, any> }) => {
        const row = state.rolePermissions.find((candidate) => candidate.id === where.id)!; Object.assign(row, data); return row;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        const before = state.rolePermissions.length;
        state.rolePermissions.splice(0, before, ...state.rolePermissions.filter((row) => !where.id.in.includes(row.id)));
        return { count: before - state.rolePermissions.length };
      })
    },
    roleAssignment: {
      findMany: vi.fn(async ({ where }: { where: { roleId: string; revokedAt: null } }) =>
        state.roleAssignments.filter((row) => row.roleId === where.roleId && row.revokedAt === null).map((row) => ({ id: row.id }))),
      count: vi.fn(async ({ where }: { where: { roleId: string; revokedAt: null } }) =>
        state.roleAssignments.filter((row) => row.roleId === where.roleId && row.revokedAt === null).length)
    },
    identityAccessRecord: { updateMany: vi.fn(async () => ({ count: 0 })) },
    botProfile: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, parentProfileId: null }))
    }
  } as unknown as PrismaClient;

  Object.assign(db, {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => state.whatsAppAccounts),
    $transaction: vi.fn(async (operation: (client: PrismaClient) => Promise<unknown>) => operation(db))
  });

  return Object.assign(state, { db }) as TestPluginDb;
}

export function makeTempDir(prefix = 'wa-plugin-test-'): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function createPluginPackage(
  root: string,
  manifestInput: Partial<PluginPackageManifestInput> & {
    pluginId: string;
    version: string;
    runtimeConfigDefaults?: Record<string, unknown> | undefined;
  }
): string {
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  const { runtimeConfigDefaults, ...packageManifestInput } = manifestInput;
  const manifest = {
    schemaVersion: 2,
    sdkVersion: '0.4.0',
    name: testPluginTitle(packageManifestInput.pluginId),
    author: { name: 'Test Maintainers' },
    description: `${packageManifestInput.pluginId} description`,
    kind: 'managed_group',
    coreApiRange: '>=0.1.0',
    entrypoint: 'dist/index.js',
    messageNamespace: packageManifestInput.pluginId,
    descriptionKey: `${packageManifestInput.pluginId}.description`,
    commands: [`/${packageManifestInput.pluginId.split('.').at(-1)} run`],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    dependencies: [],
    integrations: [],
    ...packageManifestInput
  };
  writeSdkEvidence(root, manifest.sdkVersion);
  writeFileSync(path.join(root, 'wa-plugin.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(root, 'dist', 'index.js'), runtimePluginSource(manifest, runtimeConfigDefaults ?? {}));
  return root;
}

/** A human title for a test plugin ID, as wa-plugin.json schemaVersion 2 requires: vendor.plugin -> Vendor Plugin. */
export function testPluginTitle(pluginId: string): string {
  return pluginId.split(/[.-]/u).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

export function createArchiveFromDirectory(sourceDir: string, archivePath: string): string {
  const entries: TarEntry[] = [];
  collectTarEntries(sourceDir, sourceDir, entries);
  createTarGzArchive(archivePath, entries);
  return archivePath;
}

export interface TarEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink';
  content?: Buffer | undefined;
}

export function createTarGzArchive(archivePath: string, entries: TarEntry[]): string {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const content = entry.content ?? Buffer.alloc(0);
    chunks.push(tarHeader(entry.name, entry.type, content.length));
    if (entry.type === 'file') {
      chunks.push(content);
      const padding = (512 - (content.length % 512)) % 512;
      if (padding > 0) {
        chunks.push(Buffer.alloc(padding));
      }
    }
  }
  chunks.push(Buffer.alloc(1024));
  writeFileSync(archivePath, gzipSync(Buffer.concat(chunks)));
  return archivePath;
}

function runtimePluginSource(manifest: Record<string, any>, runtimeConfigDefaults: Record<string, unknown>): string {
  const hookCode = manifest.pluginId === 'vendor.migrator'
    ? `
  lifecycle: {
    async migrateData(ctx) {
      const count = (await ctx.pluginDataStore.get('count')) || 0;
      await ctx.pluginDataStore.set('count', count + 1);
    }
  },
`
    : manifest.pluginId === 'vendor.fail' && manifest.version !== '1.0.0'
      ? `
  lifecycle: {
    async migrateData() {
      throw new Error('migration failed');
    }
  },
`
      : '';
  return `
const manifest = ${JSON.stringify({
    pluginId: manifest.pluginId,
    kind: manifest.kind,
    version: manifest.version,
    sdkVersion: manifest.sdkVersion,
    coreApiRange: manifest.coreApiRange,
    messageNamespace: manifest.messageNamespace,
    descriptionKey: manifest.descriptionKey,
    defaultMessages: { [manifest.descriptionKey]: manifest.description },
    commands: manifest.commands,
    requiredPermissions: manifest.requiredPermissions,
    requiredBotCapabilities: manifest.requiredBotCapabilities,
    dangerousActions: manifest.dangerousActions,
    backgroundJobs: manifest.backgroundJobs,
    cancellation: manifest.cancellation,
    dependencies: manifest.dependencies,
    integrations: manifest.integrations,
    databases: manifest.databases,
    ownedData: manifest.ownedData,
    dataVersion: manifest.dataVersion
  })};
const runtimeConfigDefaults = ${JSON.stringify(runtimeConfigDefaults)};
module.exports = {
  manifest: { ...manifest, configSchema: { parse(value) { return Object.keys(value || {}).length ? value : runtimeConfigDefaults; } } },
${hookCode}
  registerCommands() {}
};
`;
}

function collectTarEntries(root: string, current: string, entries: TarEntry[]): void {
  for (const name of readdirSync(current)) {
    const fullPath = path.join(current, name);
    const relative = path.relative(root, fullPath).replace(/\\/g, '/');
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      entries.push({ name: `${relative}/`, type: 'directory' });
      collectTarEntries(root, fullPath, entries);
    } else if (stat.isFile()) {
      entries.push({ name: relative, type: 'file', content: readFileSync(fullPath) });
    }
  }
}

function tarHeader(name: string, type: TarEntry['type'], size: number): Buffer {
  const header = Buffer.alloc(512);
  writeTarString(header, 0, 100, name);
  writeTarString(header, 100, 8, '0000777');
  writeTarString(header, 108, 8, '0000000');
  writeTarString(header, 116, 8, '0000000');
  writeTarString(header, 124, 12, size.toString(8).padStart(11, '0'));
  writeTarString(header, 136, 12, '00000000000');
  header.fill(' ', 148, 156);
  writeTarString(header, 156, 1, type === 'directory' ? '5' : type === 'symlink' ? '2' : '0');
  writeTarString(header, 257, 6, 'ustar');
  writeTarString(header, 263, 2, '00');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeTarString(header, 148, 8, checksum.toString(8).padStart(6, '0'));
  header[154] = 0;
  header[155] = 32;
  return header;
}

function writeTarString(header: Buffer, offset: number, length: number, value: string): void {
  header.write(value.slice(0, length), offset, length, 'utf8');
}

function rowById(rows: Array<Record<string, any>>, id: string, label: string): Record<string, any> {
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) {
    throw new Error(`missing ${label} ${id}`);
  }
  return row;
}

function deleteById(rows: Array<Record<string, any>>, id: string, label: string): Record<string, any> {
  const index = rows.findIndex((candidate) => candidate.id === id);
  if (index < 0) {
    throw new Error(`missing ${label} ${id}`);
  }
  const [row] = rows.splice(index, 1);
  return row!;
}

function matchesWhere(row: Record<string, any>, where: Record<string, any>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('startsWith' in expected) {
        if (!row[key]?.startsWith(expected.startsWith)) return false;
        continue;
      }
      if ('in' in expected) {
        if (!expected.in.includes(row[key])) {
          return false;
        }
        continue;
      }
      if ('notIn' in expected) {
        if (expected.notIn.includes(row[key])) {
          return false;
        }
        continue;
      }
      if ('not' in expected) {
        if (row[key] === expected.not) {
          return false;
        }
        continue;
      }
      if (!matchesWhere(row[key] ?? {}, expected as Record<string, any>)) {
        return false;
      }
      continue;
    }
    if (row[key] !== expected) {
      return false;
    }
  }
  return true;
}

// Exercise adoption with an immutable archive that the current core can load.
export async function prepareAdoptionArchive(
  root: string, pluginId: string, version = '1.0.0',
  storage: Pick<Partial<PluginPackageManifestInput>, 'dataVersion' | 'databases'> = {}
) {
  const source = createPluginPackage(path.join(root, 'source'), {
    pluginId, version, coreApiRange: '^0.4.0', runtimeConfigDefaults: { enabled: false }, ...storage
  });
  for (const declaration of storage.databases ?? []) {
    const dir = path.join(source, declaration.migrations);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, '001_init.sql'), 'CREATE TABLE fixture (id INTEGER PRIMARY KEY);');
  }
  const bytes = readFileSync(createArchiveFromDirectory(source, path.join(root, 'candidate.tgz')));
  const checksumSha256 = createHash('sha256').update(bytes).digest('hex');
  const service = new PluginPackageSourceService({
    installDir: path.join(root, 'installed'), requireChecksum: true,
    policy: { allowLocalDev: false, allowUnverifiedLoad: false },
    fetchImpl: async () => new Response(new Uint8Array(bytes))
  });
  return service.prepare({ source: { kind: 'archive', uri: 'https://example.invalid/candidate.tgz', checksumSha256 } });
}

export function writeSdkEvidence(root: string, version: string | undefined) {
  const sdk = path.join(root, 'node_modules/@waaps/plugin-sdk');
  mkdirSync(sdk, { recursive: true });
  const metadata = JSON.stringify({ name: '@waaps/plugin-sdk', version });
  writeFileSync(path.join(sdk, 'package.json'), metadata);
  writeFileSync(path.join(root, 'provenance.json'), JSON.stringify({
    sdk: { version, sha256: createHash('sha256').update(metadata).digest('hex') }
  }));
}
