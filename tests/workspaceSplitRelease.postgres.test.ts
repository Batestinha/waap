import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { PluginPackageSourceService } from '../src/platform/pluginRuntime/manager/pluginPackageSource';
import { activateWorkspaceSplit, rollbackWorkspaceSplit } from '../src/platform/pluginRuntime/manager/workspaceSplitRelease';
import { archiveId, calendarId, connectorId, managerId, piwigoId } from '../src/platform/pluginRuntime/manager/workspacePluginCutover';

const database = process.env.WORKSPACE_SPLIT_TEST_DATABASE_URL;
const archives = process.env.WORKSPACE_SPLIT_TEST_ARCHIVES;
describe.skipIf(!database || !archives)('Workspace cutover with immutable packages and disposable PostgreSQL', () => {
  it('keeps the same upload, locked prompt and both pre- and post-activation receipts through rollback', async () => {
    const db = new PrismaClient({ datasources: { db: { url: database! } } });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wabp-workspace-split-'));
    const accountId = randomUUID(), scopeId = randomUUID(), excludedScope = randomUUID();
    try {
      if (await db.whatsAppAccount.count() || await db.pluginInstallation.count()) throw new Error('Use an empty disposable test database.');
      const prepare = new PluginPackageSourceService({ installDir: path.join(dir, 'installations'),
        requireChecksum: true, policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
      const packages = [];
      for (const id of [managerId, calendarId, piwigoId, archiveId]) {
        const uri = path.join(archives!, id + '-1.0.0.tgz');
        packages.push(await prepare.prepare({ source: { kind: 'archive', uri,
          checksumSha256: createHash('sha256').update(await readFile(uri)).digest('hex') }, trustLevel: 'VERIFIED' }));
      }
      const eventsUri = path.join(archives!, 'official.community-events-0.23.0.tgz');
      const events = await prepare.prepare({ source: { kind: 'archive', uri: eventsUri,
        checksumSha256: createHash('sha256').update(await readFile(eventsUri)).digest('hex') }, trustLevel: 'VERIFIED' });
      packages.push(events);
      await db.pluginInstallation.create({ data: { pluginId: 'official.community-events', version: '0.22.3',
        sourceKind: 'ARCHIVE', trustLevel: 'VERIFIED', manifestJson: {}, packageManifestJson: { databases: JSON.parse(JSON.stringify(events.packageManifest.databases)) },
        dataVersion: events.packageManifest.dataVersion!, compatibilityJson: {}, dependencyJson: [] } });
      await db.whatsAppAccount.create({ data: { id: accountId } });
      const grants = ['gallery.media.upload.v1', 'calendar.feed.replace.v1', 'account.registration.v1'];
      for (const id of [scopeId, excludedScope]) {
        await db.botProfile.create({ data: { id, whatsAppAccountId: accountId, kind: 'SINGLE_GROUP', name: id } });
        await db.pluginInstance.create({ data: { botProfileId: id, pluginId: connectorId, enabled: true,
          configJson: { enabled: true, allowedCapabilities: grants } } });
      }
      const historical = await db.pluginInstance.create({ data: { botProfileId: scopeId, pluginId: piwigoId, enabled: false, configJson: { retained: true } } });
      const old = await db.pluginInstallation.create({ data: { pluginId: connectorId, version: '0.8.12',
        sourceKind: 'ARCHIVE', trustLevel: 'VERIFIED', manifestJson: {}, packageManifestJson: {}, compatibilityJson: {}, dependencyJson: [] } });
      const id = randomUUID(), prompt = { sessionId: 'remote-session', lockedChoice: 'album', operationId: 'reply-key' };
      const before = await db.pluginDataRecord.create({ data: { pluginId: connectorId, scopeId, key: 'prompt:locked', valueJson: prompt } });
      const accepted = await db.pluginDataRecord.create({ data: { pluginId: connectorId, scopeId, key: 'delivery:one', valueJson: { providerMessageId: 'one' } } });
      const stage = (owner: string) => path.join(dir, 'plugin-staging', owner);
      await mkdir(stage(connectorId), { recursive: true });
      await writeFile(path.join(stage(connectorId), id + '.bin'), 'photo');
      await writeFile(path.join(stage(connectorId), id + '.json'), JSON.stringify({ id, pluginId: connectorId, sizeBytes: 5 }));
      const inode = (await stat(path.join(stage(connectorId), id + '.bin'))).ino;
      const accounts = [{ accountId, archiveScopeIds: [scopeId], mediaRoot: dir, pluginDatabaseDir: dir }];
      const consumerKey = 'test-' + accountId;
      await db.pluginRuntimeActivation.create({ data: { consumerKey, consumerKind: 'STANDALONE_WORKER',
        processInstanceId: 'fixture', targetRevision: 1, targetFingerprint: 'fixture', state: 'ACTIVE' } });
      await expect(activateWorkspaceSplit(db, accounts, packages)).rejects.toThrow('Drain the WABP plugin runtime');
      await db.pluginRuntimeActivation.update({ where: { consumerKey }, data: { state: 'STOPPED' } });
      const receipt = await activateWorkspaceSplit(db, accounts, packages);
      expect(await activateWorkspaceSplit(db, accounts, packages)).toBe(receipt);
      expect((await db.pluginInstallation.findMany({ where: { status: 'INSTALLED' } })).map(x => x.pluginId).sort())
        .toEqual([managerId, calendarId, piwigoId, archiveId, 'official.community-events'].sort());
      expect((await db.pluginDataRecord.findUniqueOrThrow({ where: { id: before.id } }))).toMatchObject({ pluginId: managerId, valueJson: prompt });
      expect((await db.pluginInstance.findUniqueOrThrow({ where: { id: historical.id } }))).toMatchObject({ enabled: true, configJson: { uploadsEnabled: true } });
      expect(await db.pluginInstance.count({ where: { botProfileId: excludedScope, pluginId: archiveId, enabled: true } })).toBe(0);
      expect((await stat(path.join(stage(managerId), id + '.bin'))).ino).toBe(inode);
      expect(await readdir(stage(connectorId))).toEqual([]);
      const post = await db.pluginDataRecord.create({ data: { pluginId: managerId, scopeId, key: 'delivery:two', valueJson: { providerMessageId: 'two' } } });
      await rollbackWorkspaceSplit(db, receipt);
      await rollbackWorkspaceSplit(db, receipt);
      expect(await db.pluginInstallation.count({ where: { id: old.id, status: 'INSTALLED' } })).toBe(1);
      expect(await db.pluginDataRecord.count({ where: { pluginId: connectorId, id: { in: [before.id, accepted.id, post.id] } } })).toBe(3);
      expect((await db.pluginDataRecord.findUniqueOrThrow({ where: { id: post.id } })).valueJson).toEqual({ providerMessageId: 'two' });
      expect(await db.pluginInstance.findUniqueOrThrow({ where: { id: historical.id } })).toMatchObject({ enabled: false, configJson: { retained: true } });
      expect((await stat(path.join(stage(connectorId), id + '.bin'))).ino).toBe(inode);
      expect(JSON.parse(await readFile(path.join(stage(connectorId), id + '.json'), 'utf8')).pluginId).toBe(connectorId);
    } finally { await db.$disconnect(); await rm(dir, { recursive: true, force: true }); }
  }, 45000);
});
