import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import path from 'node:path';
import { languagePackManifestSchema } from '../../i18n/schemas';
import { isDeepStrictEqual } from 'node:util';
import { adminId, predecessors, eventsId, backupKeyPrefix, grouped, combinedConfig, applyMergedState, databaseMoves,
  finishDatabaseMoves, stateRows, validateState, digest, restoreChangedRows, type DatabaseAccount, type DatabaseMove, type Rows, type Tx } from './communityAdminMigration';
import { requireStopped, packageData } from './workspaceSplitRelease';
import type { PreparedPluginPackage } from './pluginPackageSource';
import type { BotPlugin } from '../types';
import { PluginRuntimeLoader } from './pluginRuntimeLoader';
import { normalizePluginDependency } from './pluginPackageManifest';
import { satisfiesSemverRange } from '../semver';

const action = 'plugin.community-admin.activate';
const ids = [...predecessors, adminId, eventsId];
const asJson = (v: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(v));
type Review = Awaited<ReturnType<typeof review>>;
const active = (db: Tx) => db.pluginInstallation.findMany({ where: { pluginId: { in: ids }, status: { in: ['INSTALLED','REMOVING'] } },
  orderBy: { id: 'asc' }, select: { id: true, pluginId: true, version: true, status: true, checksumSha256: true, dataVersion: true } });

const bundledPortuguese = {
  source: path.resolve('language-packs/pt-PT'), packId: 'community.pt-pt', locale: 'pt-PT'
};
const oldPackVersion = '0.1.0';
const newPackVersion = '0.1.1';

async function reviewedLanguagePacks(tx: Tx) {
  const rows = await tx.languagePackInstallation.findMany({
    where: bundledPortuguese, orderBy: { id: 'asc' },
    select: { id: true, version: true, whatsAppAccountId: true, scopeKind: true, scopeId: true, manifestJson: true }
  });
  const slots = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify([row.whatsAppAccountId, row.scopeKind, row.scopeId]);
    const manifest = languagePackManifestSchema.parse(row.manifestJson);
    if (slots.has(key) || ![oldPackVersion, newPackVersion].includes(row.version) ||
        manifest.packId !== bundledPortuguese.packId || manifest.locale !== bundledPortuguese.locale || manifest.version !== row.version) {
      throw new Error('Reconcile the source-backed Portuguese pack before upgrading it.');
    }
    slots.add(key);
  }
  return rows.filter(r => r.version === oldPackVersion).map(r => r.id);
}

async function moveLanguagePacks(tx: Tx, ids: string[], from: string, to: string) {
  for (const id of ids) {
    const row = await tx.languagePackInstallation.findUniqueOrThrow({ where: { id } });
    const manifest = languagePackManifestSchema.parse(row.manifestJson);
    if (manifest.version !== from || manifest.packId !== bundledPortuguese.packId || manifest.locale !== bundledPortuguese.locale) {
      throw new Error('The reviewed Portuguese pack changed during activation.');
    }
    // The regular source refresh merges the next catalogs with operator edits.
    // Move only the version on this exact installation, in the package transaction.
    await tx.languagePackInstallation.update({
      where: { id, ...bundledPortuguese, version: from, updatedAt: row.updatedAt },
      data: { version: to, manifestJson: { ...asJsonObject(row.manifestJson), version: to } }
    });
  }
}

function asJsonObject(value: Prisma.JsonValue): Prisma.InputJsonObject {
  return z.record(z.unknown()).parse(value) as Prisma.InputJsonObject;
}

async function review(tx: Tx, accounts: DatabaseAccount[]) {
  const known = (await tx.whatsAppAccount.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map(a => a.id);
  if (!isDeepStrictEqual(accounts.map(a => a.accountId).sort(), known)) throw new Error('Review every account database root before cutover.');
  const before = await stateRows(tx);
  validateState(before);
  const installations = await active(tx);
  if (!installations.some(i => predecessors.includes(i.pluginId)) || installations.some(i => i.status !== 'INSTALLED' || i.pluginId === adminId) ||
    new Set(installations.map(i => i.pluginId)).size !== installations.length) throw new Error('Expected active predecessor installations and a single installation per plugin.');
  const others = await tx.pluginInstallation.findMany({ where: { status: 'INSTALLED', pluginId: { notIn: ids } },
    select: { pluginId: true, packageManifestJson: true } });
  for (const row of others) {
    const manifest = z.object({ dependencies: z.array(z.union([z.string(),z.object({ pluginId: z.string(), versionRange: z.string().optional(), optional: z.boolean().optional() })])).optional() }).parse(row.packageManifestJson);
    if (manifest.dependencies?.some(d => typeof d === 'string' ? predecessors.includes(d) : !d.optional && predecessors.includes(d.pluginId))) {
      throw new Error('Update the dependent plugin before retirement: ' + row.pluginId);
    }
  }
  const moves = await databaseMoves(accounts);
  const flows = await tx.flowSession.findMany({ where: { status: 'ACTIVE', flowType: { startsWith: 'official.community-subgroups.' } },
    select: { id: true, flowType: true, updatedAt: true, prompts: { orderBy: { id: 'asc' }, select: { id: true, status: true, lockedByIdentityId: true } } }, orderBy: { id: 'asc' } });
  const languagePacks = await reviewedLanguagePacks(tx);
  const fingerprint = digest({ before, installations, accounts, moves, flows, languagePacks });
  return { fingerprint, before, moves, installations, flows, languagePacks };
}

export function reviewSummary(r: Review) {
  return { reviewSha256: r.fingerprint, installations: r.installations.map(i => ({ pluginId: i.pluginId, version: i.version })),
    scopes: grouped(r.before.PluginInstance, ['scopeId']).map(rows => ({ scopeId: rows[0]!.scopeId,
      previous: rows.map(r => r.pluginId), enabled: combinedConfig(rows, true).enabled })),
    counts: Object.fromEntries(Object.entries(r.before).map(([table, rows]) => [table,rows.length])),
    activeStandings: r.before.MemberStanding.filter(s => s.active === true).length, activeSubgroupFlows: r.flows.length,
    lockedPrompts: r.flows.reduce((n,f) => n + f.prompts.filter(p => p.lockedByIdentityId).length,0),
    sourceBackedPortuguesePacks: r.languagePacks.length, databaseDirectories: r.moves.length };
}

export async function reviewCommunityAdmin(db: PrismaClient, accounts: DatabaseAccount[]) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return reviewSummary(await review(tx, accounts));
  }, { isolationLevel: 'RepeatableRead', timeout: 60_000 });
}

interface Backup { before: Rows; after: Rows; moves: DatabaseMove[]; prior: string[]; staged: string[]; scopeIds: string[]; languagePacks?: string[] }
async function savedBackup(tx: Tx, id: string) {
  const receipt = await tx.auditLog.findUniqueOrThrow({ where: { id } });
  if (receipt.action !== action) throw new Error('Expected a community administration activation receipt.');
  const { key, hash } = z.object({ key: z.string().startsWith(backupKeyPrefix), hash: z.string() }).parse(receipt.metadataJson);
  const data = await tx.pluginDataRecord.findFirstOrThrow({ where: { pluginId: adminId, scopeId: null, key } });
  if (digest(data.valueJson) !== hash) throw new Error('Recovery record differs from the activation receipt.');
  return data.valueJson as unknown as Backup;
}
const transaction = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000 };
async function lock(tx: Tx) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(6114027, 1)`;
  await requireStopped(tx);
}

export async function activateCommunityAdmin(db: PrismaClient, accounts: DatabaseAccount[], packages: PreparedPluginPackage[], reviewSha: string) {
  const loader = new PluginRuntimeLoader({ db, policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const ready: Array<{ p: PreparedPluginPackage; manifest: BotPlugin['manifest'] }> = [];
  for (const p of packages) {
    if (p.sourceKind !== 'ARCHIVE' || !['VERIFIED','OFFICIAL'].includes(p.trustLevel)) throw new Error('A checksum-verified published archive is required.');
    const loaded = await loader.loadInstallation({ ...packageData(p), packageManifestJson: asJson(p.packageManifest) as Prisma.JsonValue, status: 'INSTALLED' });
    if (!loaded) throw new Error('Incompatible community administration release.');
    ready.push({ p, manifest: loaded.plugin.manifest });
  }
  const admin = ready.find(r => r.manifest.pluginId === adminId);
  if (!admin || admin.manifest.version !== '1.0.0') throw new Error('Expected Community Administration Assistant 1.0.0.');
  const receiptId = await db.$transaction(async tx => {
    await lock(tx);
    const current = await active(tx);
    const expected = [adminId,...(current.some(i => i.pluginId === eventsId) ? [eventsId] : [])];
    if (!isDeepStrictEqual(ready.map(r => r.manifest.pluginId).sort(),expected.sort())) throw new Error('Supply exactly the replacement archives for the installed packages.');
    if (current.some(r => r.pluginId === adminId)) {
      const receipt = await tx.auditLog.findFirstOrThrow({ where: { action, metadataJson: { path: ['reviewSha'], equals: reviewSha } }, orderBy: { createdAt: 'desc' } });
      const saved = await savedBackup(tx, receipt.id);
      if (!isDeepStrictEqual(saved.staged.slice().sort(), current.map(i => i.id).sort()) ||
        ready.some(({p}) => !current.some(i => i.pluginId === p.packageManifest.pluginId && i.checksumSha256 === p.checksumSha256))) throw new Error('Current packages differ from the receipt.');
      return receipt.id;
    }
    const reviewed = await review(tx, accounts);
    if (reviewSha !== reviewed.fingerprint) throw new Error('Release input changed since the dry run. Review the current state.');
    const event = ready.find(r => r.manifest.pluginId === eventsId);
    if (event) {
      const old = await tx.pluginInstallation.findUniqueOrThrow({ where: { id: current.find(r => r.pluginId === eventsId)!.id } });
      const dependency = event.p.packageManifest.dependencies.map(normalizePluginDependency).find(d => d.pluginId === adminId && !d.optional);
      const previous = z.object({ databases: z.array(z.unknown()).default([]) }).parse(old.packageManifestJson);
      if (!dependency || !satisfiesSemverRange(admin.manifest.version,dependency.versionRange) || old.dataVersion !== event.p.packageManifest.dataVersion ||
        !isDeepStrictEqual(previous.databases,event.p.packageManifest.databases)) throw new Error('Community Events needs a compatible subgroup provider and unchanged database layout.');
    }
    await moveLanguagePacks(tx, reviewed.languagePacks, oldPackVersion, newPackVersion);
    await applyMergedState(tx, reviewed.before, config => admin.manifest.configSchema.parse(config));
    const prior = current.map(r => r.id), staged: string[] = [];
    await tx.pluginInstallation.updateMany({ where: { id: { in: prior } }, data: { status: 'REMOVED', removedAt: new Date() } });
    for (const { p, manifest } of ready) staged.push((await tx.pluginInstallation.create({ data: packageData(p, manifest.defaultMessages) })).id);
    const scopeIds = [...new Set(reviewed.before.PluginInstance.map(r => String(r.scopeId)))];
    const backup: Backup = { before: reviewed.before, after: await stateRows(tx), moves: reviewed.moves, prior, staged, scopeIds, languagePacks: reviewed.languagePacks };
    const hash = digest(backup), key = backupKeyPrefix + hash;
    await tx.pluginDataRecord.create({ data: { pluginId: adminId, scopeId: null, key, valueJson: asJson(backup) } });
    const receipt = await tx.auditLog.create({ data: { action, metadataJson: { key, hash, reviewSha } } });
    for (const scopeId of scopeIds) await tx.auditLog.create({ data: { action: 'plugin.community-admin.scope-migrated', scopeId, metadataJson: { receiptId: receipt.id } } });
    return receipt.id;
  }, transaction);
  await db.$transaction(async tx => {
    await lock(tx);
    const saved = await savedBackup(tx, receiptId);
    if (!isDeepStrictEqual((await active(tx)).map(r => r.id).sort(),saved.staged.slice().sort())) throw new Error('The active release changed.');
    await finishDatabaseMoves(saved.moves);
  },transaction);
  return receiptId;
}

export async function rollbackCommunityAdmin(db: PrismaClient, receiptId: string) {
  await db.$transaction(async tx => {
    await lock(tx);
    const saved = await savedBackup(tx,receiptId);
    const installed = (await active(tx)).map(r => r.id).sort();
    if (isDeepStrictEqual(installed,saved.prior.slice().sort())) {
      await tx.auditLog.findFirstOrThrow({ where: { action: 'plugin.community-admin.rollback', metadataJson: { path: ['receiptId'], equals: receiptId } } });
      await finishDatabaseMoves(saved.moves,true);
      return;
    }
    if (!isDeepStrictEqual(installed,saved.staged.slice().sort())) throw new Error('Active packages changed after cutover.');
    await moveLanguagePacks(tx, saved.languagePacks ?? [], newPackVersion, oldPackVersion);
    await restoreChangedRows(tx,saved.before,saved.after);
    await tx.pluginInstallation.updateMany({ where: { id: { in: saved.staged } }, data: { status: 'REMOVED',removedAt: new Date() } });
    await tx.pluginInstallation.updateMany({ where: { id: { in: saved.prior } }, data: { status: 'INSTALLED',removedAt: null } });
    await tx.auditLog.create({ data: { action: 'plugin.community-admin.rollback', metadataJson: { receiptId } } });
    await finishDatabaseMoves(saved.moves,true);
  },transaction);
}

