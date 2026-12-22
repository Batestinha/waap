import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cleanupDir, makeTempDir, prepareAdoptionArchive } from './pluginLifecycleTestUtils';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { adoptPluginRelease, adoptionDigest, capturePluginAdoptionSnapshot, preparePluginAdoption, rollbackPluginRelease } from '../src/platform/pluginRuntime/manager/pluginReleaseAdoption';
import type { PreparedPluginPackage } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';

const databaseUrl = process.env.WABP_PLUGIN_ADOPTION_POSTGRES_TEST_DATABASE_URL?.trim();
const integration = databaseUrl ? describe : describe.skip;
const policy = { allowLocalDev: false, allowUnverifiedLoad: false };
// This suite isolates database atomicity. Candidate admission and cross-store recovery have separate gates.
const admittedFixture = async () => undefined;

integration('plugin adoption PostgreSQL atomicity and accepted-state preservation', () => {
  const schema = `plugin_adoption_${randomUUID().replaceAll('-', '')}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let scopedUrl: string;
  let root: string;
  let adopted: PreparedPluginPackage;

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !/^\/wabp_plugin_adoption_test(?:_[a-z0-9]+)?$/.test(url.pathname)) {
      throw new Error('Plugin adoption integration requires a loopback, dedicated wabp_plugin_adoption_test database');
    }
    const socket = url.searchParams.get('host');
    if (socket && (!socket.startsWith('/') || socket.includes(','))) throw new Error('Expected local socket');
    admin = new PrismaClient({ datasourceUrl: databaseUrl! });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    await admin.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA "${schema}"`);
    url.searchParams.set('schema', schema);
    scopedUrl = url.toString();
    const ddl = execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'diff',
      '--from-empty', '--to-schema-datamodel', 'prisma/schema.prisma', '--script'],
      { encoding: 'utf8', maxBuffer: 16*1024*1024, timeout: 60_000, env: { ...process.env, DATABASE_URL: scopedUrl } });
    if (/"public"\s*\./.test(ddl)) throw new Error('Fixture DDL must not modify another schema');
    execFileSync('psql', ['--no-psqlrc', '--set=ON_ERROR_STOP=1', '--quiet'], { input: ddl, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000,
      env: { ...process.env, PGHOST: socket || url.hostname, PGPORT: url.port || '5432', PGDATABASE: url.pathname.slice(1),
        PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '5',
        PGOPTIONS: `-c search_path=${schema},public` } });
    db = new PrismaClient({ datasourceUrl: scopedUrl });
    root = makeTempDir();
    adopted = await prepareAdoptionArchive(root, 'official.geocoder');
    // Prisma diff omits migration triggers, including namespace registration.
    await db.pluginNamespace.create({ data: { id: adopted.packageManifest.pluginId } });
  }, 120_000);

  afterAll(async () => {
    if (root) cleanupDir(root);
    await db?.$disconnect();
    if (admin) {
      if (!/^plugin_adoption_[a-f0-9]{32}$/.test(schema)) throw new Error('Unexpected fixture schema');
      await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE "WhatsAppAccount", "WaIdentity", "PluginInstallation", "PluginDataMigration", "PluginDataRecord", "BotSetting", "RuntimeSetting" CASCADE');
    await db.whatsAppAccount.create({ data: { id: 'fixture-account', displayName: 'Adoption fixture' } });
    await db.unit.create({ data: { id: 'fixture-unit', kind: 'GROUP', name: 'Preserved unit' } });
    await db.waIdentity.create({ data: { id: 'fixture-identity', wid: 'fixture-identity@lid' } });
    await db.botProfile.create({ data: { id: 'fixture-scope', whatsAppAccountId: 'fixture-account', kind: 'GROUP_BUNDLE', memberCollection: true, name: 'Preserved fixture', timezone: 'Europe/Lisbon' } });
    await db.pluginInstance.create({ data: { id: 'preserved-instance', pluginId: adopted.packageManifest.pluginId, botProfileId: 'fixture-scope', enabled: true,
      configJson: { enabled: true, unknownLegacyField: { keep: ['exactly', 7] }, messages: { resultTemplate: 'Custom {question}' } } } });
    await db.pluginIdentityConfig.create({ data: { id: 'preserved-override', whatsAppAccountId: 'fixture-account', pluginId: adopted.packageManifest.pluginId,
      botProfileId: 'fixture-scope', identityId: 'fixture-identity', configJson: { preserveOverride: true } } });
    await db.pluginInstallation.create({ data: { id: 'preserved-installation', pluginId: adopted.packageManifest.pluginId,
      version: '0.4.0', sourceKind: 'DIRECTORY', sourceUri: 'file:///fixture/previous-image/catalog/geocoder',
      installedPath: '/fixture/previous-image/catalog/geocoder', trustLevel: 'OFFICIAL', dataVersion: '5',
      manifestJson: { pluginId: adopted.packageManifest.pluginId, version: '0.4.0' },
      packageManifestJson: { pluginId: adopted.packageManifest.pluginId, version: '0.4.0' }, compatibilityJson: {}, dependencyJson: [],
      installedAt: new Date('2026-06-01T00:00:00Z') } });
    await db.pluginDataMigration.create({ data: { whatsAppAccountId: 'fixture-account', pluginId: adopted.packageManifest.pluginId, toDataVersion: '5', status: 'APPLIED' } });
    await db.languagePackInstallation.create({ data: { id: 'preserved-pack', whatsAppAccountId: 'fixture-account', packId: 'fixture.pt-pt', version: '0.1',
      locale: 'pt-PT', displayName: 'Fixture Portuguese', enabled: false, manifestJson: {}, catalogsJson: { 'official.geocoder': { custom: 'Preservar' } } } });
    await db.localePreference.create({ data: { whatsAppAccountId: 'fixture-account', subjectKind: 'PROFILE', subjectId: 'fixture-scope', locale: 'pt-PT' } });
    await db.botSetting.create({ data: { key: 'fixture.trust-policy', valueJson: { preserve: true } } });
    await db.runtimeSetting.create({ data: { key: 'fixture.runtime-policy', whatsAppAccountId: 'fixture-account', valueJson: { preserve: true } } });
  });

  const prepare = async () => preparePluginAdoption({ snapshot: await capturePluginAdoptionSnapshot(db), packages: [adopted], policy,
    previousSourceCommit: '1'.repeat(40), sourceCommit: '2'.repeat(40), coordinatedReleaseSha256: '3'.repeat(64), recoveryReceiptSha256: '4'.repeat(64) });

  it('preserves every captured setting and resumes an adopted release through a fresh database client', async () => {
    const plan = await prepare();
    expect(await adoptPluginRelease(db, plan, admittedFixture)).toMatchObject({ changed: true });
    expect((await capturePluginAdoptionSnapshot(db)).protectedStateSha256).toBe(plan.protectedStateSha256);
    const restarted = new PrismaClient({ datasourceUrl: scopedUrl });
    try {
      const loaded = await new PluginRuntimeLoader({ db: restarted, policy }).loadPlugins();
      expect(loaded.skipped).toEqual([]);
      expect(loaded.plugins.map(plugin => plugin.manifest.pluginId)).toEqual([adopted.packageManifest.pluginId]);
      expect(await adoptPluginRelease(restarted, plan, admittedFixture)).toMatchObject({ changed: false });
      expect(await restarted.botSetting.count({ where: { key: { startsWith: 'plugin-release-adoption.v1.' } } })).toBe(1);
    } finally { await restarted.$disconnect(); }
    expect(await db.pluginInstallation.findUnique({ where: { id: 'preserved-installation' } })).toMatchObject({
      version: adopted.packageManifest.version, sourceKind: 'ARCHIVE', dataVersion: '5', installedAt: new Date('2026-06-01T00:00:00Z') });
  }, 30_000);

  it('holds a stale capture without losing a configuration edit', async () => {
    const plan = await prepare();
    await db.pluginInstance.update({ where: { id: 'preserved-instance' }, data: { configJson: { acceptedEdit: 'keep' } } });
    const current = await capturePluginAdoptionSnapshot(db);
    await expect(adoptPluginRelease(db, plan, admittedFixture)).rejects.toThrow('changed after capture');
    expect(await capturePluginAdoptionSnapshot(db)).toEqual(current);
  }, 30_000);

  it('rolls back package references while retaining newly accepted settings, receipts and migration progress', async () => {
    const plan = await prepare();
    await adoptPluginRelease(db, plan, admittedFixture);
    await db.pluginInstance.update({ where: { id: 'preserved-instance' }, data: { configJson: { newlyAccepted: ['keep', 0] } } });
    await db.pluginDataRecord.create({ data: { id: 'accepted-receipt', pluginId: adopted.packageManifest.pluginId, unitId: 'fixture-unit', key: 'delivery-receipt', valueJson: { sent: true } } });
    await db.pluginDataMigration.create({ data: { whatsAppAccountId: 'fixture-account', pluginId: adopted.packageManifest.pluginId, toDataVersion: '6', status: 'APPLIED' } });
    await db.pluginInstallation.update({ where: { id: 'preserved-installation' }, data: { dataVersion: '6' } });
    const accepted = (await capturePluginAdoptionSnapshot(db)).protectedStateSha256;
    expect(await rollbackPluginRelease(db, plan, admittedFixture)).toMatchObject({ changed: true });
    expect((await capturePluginAdoptionSnapshot(db)).protectedStateSha256).toBe(accepted);
    expect(await db.pluginInstallation.findUnique({ where: { id: 'preserved-installation' } })).toMatchObject({ version: '0.4.0', dataVersion: '6' });
    expect(await rollbackPluginRelease(db, plan, admittedFixture)).toMatchObject({ changed: false });
  }, 30_000);

  it('rolls back the entire transaction if journaling fails after package metadata was written', async () => {
    const plan = await prepare();
    const before = await capturePluginAdoptionSnapshot(db);
    await db.$executeRawUnsafe(`CREATE FUNCTION reject_adoption_journal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.key LIKE 'plugin-release-adoption.v1.%' THEN RAISE EXCEPTION 'injected journal failure'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER reject_adoption_journal BEFORE INSERT ON "BotSetting" FOR EACH ROW EXECUTE FUNCTION reject_adoption_journal()');
    try {
      await expect(adoptPluginRelease(db, plan, admittedFixture)).rejects.toThrow('injected journal failure');
      expect(await capturePluginAdoptionSnapshot(db)).toEqual(before);
      expect(await db.botSetting.findUnique({ where: { key: 'plugin-release-adoption.v1.'+adoptionDigest(plan) } })).toBeNull();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER reject_adoption_journal ON "BotSetting"');
      await db.$executeRawUnsafe('DROP FUNCTION reject_adoption_journal()');
    }
  }, 30_000);

  it('serializes competing adoption transactions without duplicating the journal', async () => {
    const plan = await prepare();
    const second = new PrismaClient({ datasourceUrl: scopedUrl });
    try {
      const results = await Promise.allSettled([adoptPluginRelease(db, plan, admittedFixture), adoptPluginRelease(second, plan, admittedFixture)]);
      expect(results.some(result => result.status === 'fulfilled' && result.value.changed)).toBe(true);
      // PostgreSQL may abort a serializable contender; retry must use the durable committed journal.
      for (const result of results) if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(['P2034', 'P2010']).toContain(result.reason.code);
        if (result.reason.code === 'P2010') expect(['40001', '40P01']).toContain(result.reason.meta?.code);
      }
      expect(await adoptPluginRelease(second, plan, admittedFixture)).toMatchObject({ changed: false });
      expect(await db.botSetting.count({ where: { key: { startsWith: 'plugin-release-adoption.v1.' } } })).toBe(1);
      expect((await capturePluginAdoptionSnapshot(db)).protectedStateSha256).toBe(plan.protectedStateSha256);
    } finally { await second.$disconnect(); }
  }, 30_000);
});
