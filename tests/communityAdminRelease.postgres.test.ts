import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { adminId, predecessors } from '../src/platform/pluginRuntime/manager/communityAdminMigration';
import { reviewCommunityAdmin, activateCommunityAdmin, rollbackCommunityAdmin } from '../src/platform/pluginRuntime/manager/communityAdminRelease';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { pluginDatabaseDirectory } from '../src/platform/pluginRuntime/runtime/pluginDatabase';

const RETIRED_CHECK = '"PluginInstallation_retired_predecessor_not_installed"';
const RETIRED_CHECK_SQL = `CHECK (status::text <> 'INSTALLED' OR "pluginId" NOT IN ('official.moderation', 'official.doas', 'official.community-subgroups'))`;
const database = process.env.COMMUNITY_ADMIN_TEST_DATABASE_URL;
const archives = process.env.COMMUNITY_ADMIN_TEST_ARCHIVES;
describe.skipIf(!database || !archives)('Community administration release against disposable PostgreSQL and SQLite', () => {
  it('reviews collisions, folds three scopes and preserves grants, standings, pending flows and the case database through rollback', async () => {
    const db = new PrismaClient({ datasources: { db: { url: database! } } });
    const dir = await mkdtemp(path.join(os.tmpdir(),'community-admin-release-'));
    const accountId = randomUUID(), scopeId = randomUUID(), binding = randomUUID(), identityId = randomUUID();
    const accounts = [{ accountId, databaseRoot: path.join(dir,'databases') }];
    let owned = false;
    try {
      if (await db.whatsAppAccount.count() || await db.pluginInstallation.count()) throw new Error('Use an empty disposable database.');
      owned = true;
      // The release ran on 11-25 against databases from before migration 20261125143000, which then forbade installed
      // predecessors (its rollback reinstalls them). Recreate that schema; the check comes back below to show that the
      // activated state is one the migration accepts, and again, unchecked, when the test ends.
      await db.$executeRawUnsafe(`ALTER TABLE "PluginInstallation" DROP CONSTRAINT IF EXISTS ${RETIRED_CHECK}`);
      await db.whatsAppAccount.create({ data: { id: accountId } });
      await db.botProfile.create({ data: { id: scopeId, name: 'test', kind: 'SINGLE_GROUP', whatsAppAccountId: accountId } });
      await db.whatsAppSession.create({ data: { id: binding, localAuthPath: dir, whatsAppAccountId: accountId } });
      await db.runtimeBinding.create({ data: { id: binding, whatsAppSessionId: binding, whatsAppAccountId: accountId } });
      await db.waIdentity.create({ data: { id: identityId, wid: 'fixture@c.us' } });
      const source = new PluginPackageSourceService({ installDir: path.join(dir,'install'), requireChecksum: true,
        policy: { allowLocalDev: false,allowUnverifiedLoad: false } });
      const packages = [];
      for (const file of ['official.community-admin-1.0.0.tgz','official.community-events-0.24.0.tgz']) {
        const uri = path.join(archives!,file), checksumSha256 = createHash('sha256').update(await readFile(uri)).digest('hex');
        packages.push(await source.prepare({ source: { kind: 'archive', uri, checksumSha256 },trustLevel: 'VERIFIED' }));
      }
      const oldInstall = { sourceKind: 'ARCHIVE' as const, trustLevel: 'VERIFIED' as const, manifestJson: {}, packageManifestJson: {}, compatibilityJson: {}, dependencyJson: [] };
      const settings = [{ dryRun: false, suspension: { defaultDays: 9, rejoinGuard: true } }, { requireConfirmForHighRisk: false }, { maxParticipants: 15 }];
      for (const [i,pluginId] of predecessors.entries()) {
        await db.pluginInstallation.create({ data: { ...oldInstall, pluginId, version: ['0.2.2','0.4.0','0.1.2'][i]! } });
        await db.pluginInstance.create({ data: { pluginId, botProfileId: scopeId, enabled: i === 2, configJson: settings[i]! } });
      }
      const events = packages[1]!.packageManifest;
      await db.pluginInstallation.create({ data: { ...oldInstall, pluginId: 'official.community-events', version: '0.23.0',
        dataVersion: events.dataVersion!, packageManifestJson: { databases: JSON.parse(JSON.stringify(events.databases)) } } });
      const retainedTranslation = { core: { 'operator.edited': 'Texto personalizado' } };
      const sourcePack = await db.languagePackInstallation.create({ data: {
        whatsAppAccountId: accountId, scopeKind: 'SCOPE', scopeId, packId: 'community.pt-pt', locale: 'pt-PT',
        version: '0.1.0', source: path.resolve('language-packs/pt-PT'), displayName: 'Portuguese',
        manifestJson: { packId: 'community.pt-pt', version: '0.1.0', locale: 'pt-PT', displayName: 'Portuguese', namespaces: ['core'] },
        catalogsJson: retainedTranslation, enabled: false
      } });
      const oldPerm = await db.permission.create({ data: { action: 'doas.moderate', description: 'old' } });
      const otherPerm = await db.permission.create({ data: { action: 'plugin.moderation.manage', description: 'old' } });
      const role = await db.role.create({ data: { name: 'fixture-curator', description: 'fixture' } });
      const granted = await db.rolePermission.create({ data: { roleId: role.id, permissionId: oldPerm.id, effect: 'ALLOW' } });
      const assigned = await db.roleAssignment.create({ data: { roleId: role.id,scopeId,identityId } });
      const denied = await db.permissionOverride.create({ data: { identityId, scopeId, permissionId: oldPerm.id, effect: 'DENY' } });
      const clash = await db.permissionOverride.create({ data: { identityId,scopeId,permissionId: otherPerm.id,effect: 'ALLOW' } });
      await expect(reviewCommunityAdmin(db,accounts)).rejects.toThrow('Conflicting grants');
      await db.permissionOverride.delete({ where: { id: clash.id } });
      const flow = await db.flowSession.create({ data: { runtimeBindingId: binding,scopeId,identityId,chatId:'fixture@g.us',
        flowType:'official.community-subgroups.create.fixture', stateJson:{ currentStepId:'confirm' }, expiresAt: new Date(Date.now()+3600000) } });
      const lockedPrompt = await db.flowPrompt.create({ data: {
        flowSessionId: flow.id, stepId: 'confirm', purpose: 'subgroup-create', question: 'Confirm?',
        optionsJson: ['yes', 'no'], status: 'LOCKED', lockedByIdentityId: identityId,
        lockedOptionIdsJson: ['yes'], lockedAt: new Date(), deliveryKey: 'subgroup-confirm-fixture'
      } });
      const draft = await db.pluginDataRecord.create({ data: { pluginId: predecessors[2]!,scopeId,key:'draft',valueJson:{ flow:flow.id } } });
      const previousDir = pluginDatabaseDirectory(accounts[0]!.databaseRoot,accountId,predecessors[0]!);
      const currentDir = pluginDatabaseDirectory(accounts[0]!.databaseRoot,accountId,adminId);
      await mkdir(previousDir,{ recursive:true });
      const sqlite = new DatabaseSync(path.join(previousDir,'moderation.sqlite'));
      sqlite.exec("CREATE TABLE cases(id text PRIMARY KEY); INSERT INTO cases VALUES ('case-1')");
      sqlite.close();
      const inode = (await stat(path.join(previousDir,'moderation.sqlite'))).ino;
      const reviewed = await reviewCommunityAdmin(db,accounts);
      expect(reviewed).toMatchObject({ activeSubgroupFlows:1, lockedPrompts:1, databaseDirectories:1, sourceBackedPortuguesePacks:1 });
      expect(await db.pluginInstallation.count({ where: {status:'INSTALLED'} })).toBe(4);
      await expect(activateCommunityAdmin(db,accounts,packages,'0'.repeat(64))).rejects.toThrow('changed since the dry run');
      const receipt = await activateCommunityAdmin(db,accounts,packages,reviewed.reviewSha256);
      expect(await activateCommunityAdmin(db,accounts,packages,reviewed.reviewSha256)).toBe(receipt);
      expect(await db.languagePackInstallation.findUniqueOrThrow({where:{id:sourcePack.id}})).toMatchObject({
        version:'0.1.1', manifestJson:{version:'0.1.1'}, catalogsJson:retainedTranslation, enabled:false
      });
      expect(await db.pluginInstance.findUniqueOrThrow({ where:{ pluginId_botProfileId:{pluginId:adminId,botProfileId: scopeId} } })).toMatchObject({
        enabled:true,configJson:{enabled:true,dryRun:false,requireConfirmForHighRisk:false,maxParticipants:15,suspension:{defaultDays:9}} });
      expect(await db.permissionOverride.findUniqueOrThrow({where:{id:denied.id},include:{permission:true}})).toMatchObject({effect:'DENY',permission:{action:'plugin.community-admin.moderate'}});
      expect(await db.rolePermission.findUniqueOrThrow({where:{id:granted.id},include:{permission:true}})).toMatchObject({permission:{action:'plugin.community-admin.moderate'}});
      expect((await db.roleAssignment.findUniqueOrThrow({where:{id:assigned.id}})).roleId).toBe(role.id);
      expect((await db.pluginDataRecord.findUniqueOrThrow({where:{id:draft.id}})).pluginId).toBe(adminId);
      expect(await db.pluginInstallation.count({where:{pluginId:{in:predecessors},status:'INSTALLED'}})).toBe(0);
      await db.$executeRawUnsafe(`ALTER TABLE "PluginInstallation" ADD CONSTRAINT ${RETIRED_CHECK} ${RETIRED_CHECK_SQL}`);
      await db.$executeRawUnsafe(`ALTER TABLE "PluginInstallation" DROP CONSTRAINT ${RETIRED_CHECK}`);
      expect((await stat(path.join(currentDir,'moderation.sqlite'))).ino).toBe(inode);
      const switched = new DatabaseSync(path.join(currentDir,'moderation.sqlite'));
      switched.exec("INSERT INTO cases VALUES ('case-2')"); switched.close();
      await rollbackCommunityAdmin(db,receipt);
      await rollbackCommunityAdmin(db,receipt);
      expect(await db.languagePackInstallation.findUniqueOrThrow({where:{id:sourcePack.id}})).toMatchObject({
        version:'0.1.0', manifestJson:sourcePack.manifestJson, catalogsJson:retainedTranslation, enabled:false
      });
      const restored = new DatabaseSync(path.join(previousDir,'moderation.sqlite'),{readOnly:true});
      expect(restored.prepare('SELECT count(*) AS n FROM cases').get()?.n).toBe(2); restored.close();
      expect(await db.pluginInstance.count({where:{pluginId:{in:predecessors}}})).toBe(3);
      expect((await db.permissionOverride.findUniqueOrThrow({where:{id:denied.id}})).permissionId).toBe(oldPerm.id);
      expect(await db.flowPrompt.findUniqueOrThrow({ where: { id: lockedPrompt.id } })).toEqual(lockedPrompt);
      expect((await db.flowSession.findUniqueOrThrow({where:{id:flow.id}})).flowType).toBe(flow.flowType);
    } finally {
      // The database was empty: every installation and the account are this test's. Later suites in the same database
      // read installed manifests (language pack revisions), and these fixture manifests have no message namespace.
      if (owned) {
        await db.pluginInstallation.deleteMany({}).catch(() => undefined);
        await db.whatsAppAccount.delete({ where: { id: accountId } }).catch(() => undefined);
      }
      await db.$executeRawUnsafe(`ALTER TABLE "PluginInstallation" ADD CONSTRAINT ${RETIRED_CHECK} ${RETIRED_CHECK_SQL} NOT VALID`).catch(() => undefined);
      await db.$disconnect(); await rm(dir,{ recursive:true,force:true });
    }
  },60_000);
});
