import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Prisma, type PluginInstallation, type PrismaClient } from '@prisma/client';
import { cleanupDir, makeTempDir, prepareAdoptionArchive } from './pluginLifecycleTestUtils';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adoptPluginRelease, adoptionDigest, capturePluginAdoptionSnapshot, preparePluginAdoption, rollbackPluginRelease } from '../src/platform/pluginRuntime/manager/pluginReleaseAdoption';
import type { PreparedPluginPackage } from '../src/platform/pluginRuntime/manager/pluginPackageSource';

const packages = JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/installed-packages.json'), 'utf8')) as PreparedPluginPackage[];
let archivedPlugin: PreparedPluginPackage;
const root = makeTempDir();
beforeAll(async () => { archivedPlugin = await prepareAdoptionArchive(root, 'official.address-book-sync'); });
afterAll(() => cleanupDir(root));
const policy = { allowLocalDev: false, allowUnverifiedLoad: false };
const verifyArtifacts = vi.fn(async () => undefined);

function installation(): PluginInstallation {
  return { id: 'preserved-installation', pluginId: archivedPlugin.packageManifest.pluginId, version: '0.2.1', status: 'INSTALLED',
    sourceKind: 'DIRECTORY', sourceUri: 'file:///app/src/plugins/official-catalog/address-book-sync',
    installedPath: '/app/src/plugins/official-catalog/address-book-sync', packageName: null,
    checksumSha256: null, trustLevel: 'OFFICIAL',
    manifestJson: { pluginId: archivedPlugin.packageManifest.pluginId, version: '0.2.1' },
    packageManifestJson: { pluginId: archivedPlugin.packageManifest.pluginId, version: '0.2.1' }, compatibilityJson: {}, dependencyJson: [],
    dataVersion: '5', installedAt: new Date('2026-06-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z'),
    removedAt: null, removalStateJson: null, lastVerifiedAt: null, lastError: null };
}

type Row = Record<string, any>;
function database() {
  const tables: Record<string, Row[]> = {
    pluginInstallation: [installation()],
    pluginInstance: [{ id: 'scope-plugin', pluginId: archivedPlugin.packageManifest.pluginId, botProfileId: 'scope', enabled: true,
      configJson: { enabled: true, unknownLegacySetting: { retain: 'exactly' }, messages: { resultTemplate: 'custom {question}' } } }],
    pluginIdentityConfig: [{ id: 'identity-override', pluginId: archivedPlugin.packageManifest.pluginId, botProfileId: 'scope', configJson: { retainedOverride: true } }],
    botProfile: [{ id: 'scope', parentProfileId: null, locale: 'pt-PT', timezone: 'Europe/Lisbon' }],
    unitCoverage: [{ id: 'scope-group', botProfileId: 'scope', groupId: 'group', directlyAttached: true }],
    pluginDataRecord: [{ id: 'existing-record', pluginId: archivedPlugin.packageManifest.pluginId, valueJson: { retain: true } }],
    pluginDataMigration: [{ id: 'migration-five', pluginId: archivedPlugin.packageManifest.pluginId, toDataVersion: '5', status: 'APPLIED' }],
    languagePackInstallation: [{ id: 'custom-pt', catalogsJson: { 'official.address-book-sync': { greeting: 'Texto personalizado' } } }],
    localePreference: [{ id: 'locale', locale: 'pt-PT' }], botSetting: [{ key: 'custom-policy', valueJson: { retained: true } }],
    runtimeSetting: [{ id: 'runtime-policy', valueJson: { retained: true } }]
  };
  const db: Record<string, any> = { $executeRaw: vi.fn(async () => 0) };
  const normalizedData = (data: Row) => Object.fromEntries(Object.entries(data).map(([key, value]) => [key, value === Prisma.JsonNull ? null : value]));
  for (const name of Object.keys(tables)) db[name] = {
    count: async ({ where }: { where?: Row } = {}) => tables[name]!.filter(row =>
      !where?.pluginId?.in || where.pluginId.in.includes(row.pluginId)).length,
    findMany: async ({ where }: { where?: Row } = {}) => structuredClone(tables[name]!.filter(row =>
      (!where?.NOT?.key?.startsWith || !row.key.startsWith(where.NOT.key.startsWith)) &&
      (!where?.pluginId?.in || where.pluginId.in.includes(row.pluginId)) &&
      (!where?.status?.in || where.status.in.includes(row.status)))),
    findUnique: async ({ where }: { where: Row }) => structuredClone(tables[name]!.find(row => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = tables[name]!.filter(row => Object.entries(where).every(([key, value]) => row[key] === value));
      rows.forEach(row => Object.assign(row, normalizedData(data), { updatedAt: new Date() }));
      return { count: rows.length };
    },
    create: async ({ data }: { data: Row }) => { tables[name]!.push(structuredClone(normalizedData(data))); return data; },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = tables[name]!.find(row => Object.entries(where).every(([key, value]) => row[key] === value));
      if (!row) throw new Error('Missing fixture row');
      Object.assign(row, normalizedData(data)); return structuredClone(row);
    }
  };
  db.$transaction = async (callback: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    const before = structuredClone(tables);
    try { return await callback(db as Prisma.TransactionClient); }
    catch (error) { for (const name of Object.keys(tables)) tables[name] = before[name]!; throw error; }
  };
  return { db: db as PrismaClient, tables };
}

async function fixture() {
  const state = database();
  const snapshot = await capturePluginAdoptionSnapshot(state.db);
  const input = { snapshot, packages: [archivedPlugin], policy, previousSourceCommit: '1'.repeat(40), sourceCommit: '2'.repeat(40),
    coordinatedReleaseSha256: '3'.repeat(64), recoveryReceiptSha256: '4'.repeat(64) };
  const plan = await preparePluginAdoption(input);
  return { ...state, snapshot, input, plan };
}

describe('in-place plugin package adoption', () => {
  it('rejects a checksum-verified predecessor built for the previous core', async () => {
    const { input } = await fixture();
    const previous = packages.find(candidate => candidate.packageManifest.pluginId === archivedPlugin.packageManifest.pluginId)!;
    await expect(preparePluginAdoption({ ...input, packages: [previous] })).rejects.toThrow('compatible archive');
  });

  it('verifies the actual archive package and changes only installation references', async () => {
    const { db, tables, snapshot, plan } = await fixture();
    const originalInstalledAt = tables.pluginInstallation![0]!.installedAt;
    expect(await adoptPluginRelease(db, plan, verifyArtifacts)).toMatchObject({ changed: true, state: 'adopted' });
    const after = await capturePluginAdoptionSnapshot(db);
    expect(after.protectedStateSha256).toBe(snapshot.protectedStateSha256);
    expect(after.inventorySha256).toBe(plan.afterInventorySha256);
    expect(tables.pluginInstallation![0]).toMatchObject({ id: 'preserved-installation', version: archivedPlugin.packageManifest.version, sourceKind: 'ARCHIVE',
      installedPath: archivedPlugin.packageDir, checksumSha256: archivedPlugin.checksumSha256, dataVersion: '5', installedAt: originalInstalledAt });
    expect(Object.keys(plan.changes[0]!.after)).not.toContain('dataVersion');
    expect(await adoptPluginRelease(db, plan, verifyArtifacts)).toMatchObject({ changed: false });
  }, 30_000);

  it('keeps settings edited after capture and refuses stale adoption before any metadata write', async () => {
    const { db, tables, plan } = await fixture();
    tables.pluginInstance![0]!.configJson.unknownLegacySetting.retain = 'new user edit';
    const current = adoptionDigest(tables);
    await expect(adoptPluginRelease(db, plan, verifyArtifacts)).rejects.toThrow('changed after capture');
    expect(adoptionDigest(tables)).toBe(current);
  });

  it('preserves accepted configuration, records, delivery receipts and completed migrations during rollback', async () => {
    const { db, tables, plan } = await fixture();
    await adoptPluginRelease(db, plan, verifyArtifacts);
    tables.pluginInstance![0]!.configJson.newAcceptedSetting = 'keep';
    tables.pluginDataRecord!.push({ id: 'new-delivery-receipt', valueJson: { sent: true, recipients: ['eligible-fixture'] } });
    tables.pluginDataMigration!.push({ id: 'migration-six', toDataVersion: '6', status: 'APPLIED' });
    tables.pluginInstallation![0]!.dataVersion = '6';
    const accepted = (await capturePluginAdoptionSnapshot(db)).protectedStateSha256;
    expect(await rollbackPluginRelease(db, plan, verifyArtifacts)).toMatchObject({ state: 'rolled-back', changed: true });
    expect((await capturePluginAdoptionSnapshot(db)).protectedStateSha256).toBe(accepted);
    expect(tables.pluginInstallation![0]).toMatchObject({ id: 'preserved-installation', version: '0.2.1', dataVersion: '6' });
    expect(await rollbackPluginRelease(db, plan, verifyArtifacts)).toMatchObject({ changed: false });
  });

  it('keeps committed state recoverable after a lost adoption response', async () => {
    const { db, plan } = await fixture();
    await adoptPluginRelease(db, plan, verifyArtifacts);
    const result = await adoptPluginRelease(db, JSON.parse(JSON.stringify(plan)), verifyArtifacts);
    expect(result).toMatchObject({ changed: false, planSha256: adoptionDigest(plan) });
    expect(await rollbackPluginRelease(db, plan, verifyArtifacts)).toMatchObject({ changed: true });
  });

  it('does not discard a concurrent installation change when rolling back', async () => {
    const { db, tables, plan } = await fixture();
    await adoptPluginRelease(db, plan, verifyArtifacts);
    tables.pluginInstallation![0]!.trustLevel = 'UNSAFE';
    const drifted = adoptionDigest(tables);
    await expect(rollbackPluginRelease(db, plan, verifyArtifacts)).rejects.toThrow('drifted before rollback');
    expect(adoptionDigest(tables)).toBe(drifted);
  });

  it('holds before database writes if artifact verification fails', async () => {
    const { db, tables, plan } = await fixture();
    const original = adoptionDigest(tables);
    await expect(adoptPluginRelease(db, plan, async () => { throw new Error('corrupt artifact'); })).rejects.toThrow('corrupt artifact');
    expect(adoptionDigest(tables)).toBe(original);
  });

  it('rejects a mismatched archive checksum even when metadata claims official trust', async () => {
    const { input } = await fixture();
    await expect(preparePluginAdoption({ ...input, packages: [{ ...archivedPlugin, trustLevel: 'OFFICIAL', checksumSha256: '0'.repeat(64) }] }))
      .rejects.toThrow('artifact identity does not match');
  });
  it('rolls back the database transaction if an installation disappears during the write', async () => {
    const { db, tables, plan } = await fixture();
    const original = adoptionDigest(tables);
    vi.spyOn(db.pluginInstallation, 'updateMany').mockImplementation((async () => {
      tables.pluginInstallation![0]!.version = 'partially-written';
      return { count: 0 };
    }) as never);
    await expect(adoptPluginRelease(db, plan, verifyArtifacts)).rejects.toThrow('identity changed');
    expect(adoptionDigest(tables)).toBe(original);
  });

  it('requires exact installed coverage and retains disabled retired plugin settings', async () => {
    const { db, tables, input } = await fixture();
    tables.pluginInstance!.push({ id: 'retired-settings', pluginId: 'retired.fixture', enabled: false, configJson: { preserve: true } });
    const snapshot = await capturePluginAdoptionSnapshot(db);
    const plan = await preparePluginAdoption({ ...input, snapshot, preservedUnavailablePluginIds: ['retired.fixture'] });
    await adoptPluginRelease(db, plan, verifyArtifacts);
    expect(tables.pluginInstance![1]!.configJson).toEqual({ preserve: true });
    await expect(preparePluginAdoption({ ...input, packages: [] })).rejects.toThrow('exactly cover');
    await expect(preparePluginAdoption({ ...input, packages: [archivedPlugin, packages.find(prepared => prepared.packageManifest.pluginId === 'official.geocoder')!] }))
      .rejects.toThrow('exactly cover');
    await expect(preparePluginAdoption({ ...input, preservedUnavailablePluginIds: [archivedPlugin.packageManifest.pluginId] }))
      .rejects.toThrow('Enabled plugin');
  });
});

describe('retiring a bundled installation', () => {
  it.each([true, false])('keeps enabled=%s and its overrides on adoption and rollback', async enabled => {
    const { db, tables } = database();
    const prepared: PreparedPluginPackage = process.env.WAAP_CONVERSATION_FIXTURE
      ? JSON.parse(readFileSync(process.env.WAAP_CONVERSATION_FIXTURE, 'utf8')) : archivedPlugin;
    const pluginId = prepared.packageManifest.pluginId;
    for (const rows of Object.values(tables)) {
      for (const row of rows) if (row.pluginId === archivedPlugin.packageManifest.pluginId) row.pluginId = pluginId;
    }
    Object.assign(tables.pluginInstallation![0]!, { sourceKind: 'BUNDLED', version: '0.6.1', installedPath: null,
      manifestJson: { pluginId, version: '0.6.1' }, packageManifestJson: { pluginId, version: '0.6.1' } });
    tables.pluginInstance![0]!.enabled = enabled;
    const unrelated = { ...installation(), id: 'unrelated-installation', pluginId: 'official.geocoder' };
    tables.pluginInstallation!.push(unrelated);
    const snapshot = await capturePluginAdoptionSnapshot(db, [pluginId]);
    const plan = await preparePluginAdoption({ snapshot, packages: [prepared], policy, targetPluginIds: [pluginId],
      previousSourceCommit: '1'.repeat(40), sourceCommit: '2'.repeat(40),
      coordinatedReleaseSha256: '3'.repeat(64), recoveryReceiptSha256: '4'.repeat(64) });
    await adoptPluginRelease(db, plan, verifyArtifacts);
    expect(tables.pluginInstallation![0]).toMatchObject({ pluginId, sourceKind: 'ARCHIVE', id: 'preserved-installation' });
    expect((await capturePluginAdoptionSnapshot(db, [pluginId])).protectedStateSha256).toBe(snapshot.protectedStateSha256);
    expect(tables.pluginInstance![0]!.enabled).toBe(enabled);
    expect(tables.pluginInstallation![1]).toEqual(unrelated);
    expect(Object.keys(tables.pluginInstallation![0]!.manifestJson.defaultMessages).length).toBeGreaterThan(0);
    await rollbackPluginRelease(db, plan, verifyArtifacts);
    const restored = await capturePluginAdoptionSnapshot(db, [pluginId]);
    expect(restored.inventorySha256).toBe(snapshot.inventorySha256);
    expect(restored.protectedStateSha256).toBe(snapshot.protectedStateSha256);
  }, 30_000);
});
