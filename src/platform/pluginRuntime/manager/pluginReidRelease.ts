import { Prisma, type PrismaClient } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { digest, type DatabaseAccount, type DatabaseMove, type Tx } from './communityAdminMigration';
import {
  PLUGIN_REIDS, backward, finishDatabaseMoves, forward, occupiedTargets, reidDatabaseMoves, renameStoredIds
} from './pluginReidMigration';
import { packageData, requireStopped } from './workspaceSplitRelease';
import type { PreparedPluginPackage } from './pluginPackageSource';
import { PluginRuntimeLoader } from './pluginRuntimeLoader';

const action = 'plugin.reid.activate';
const rollbackAction = 'plugin.reid.rollback';
const oldIds = Object.keys(PLUGIN_REIDS);
const newIds = Object.values(PLUGIN_REIDS);
const asJson = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const transaction = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000 };
const receiptSchema = z.object({
  reviewSha: z.string(), prior: z.array(z.string()), staged: z.array(z.string()),
  moves: z.array(z.object({ old: z.string(), current: z.string(), identity: z.string() })), changed: z.record(z.number())
});

async function lock(tx: Tx) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(6114027, 1)`;
  await requireStopped(tx);
}

const installed = (tx: Tx, ids: readonly string[]) => tx.pluginInstallation.findMany({
  where: { pluginId: { in: [...ids] }, status: { in: ['INSTALLED', 'REMOVING'] } }, orderBy: { id: 'asc' },
  select: { id: true, pluginId: true, version: true, status: true, checksumSha256: true, dataVersion: true, packageManifestJson: true }
});

/** The packages to replace: the five former IDs and every installed plugin that the release updates alongside them. */
async function review(tx: Tx, accounts: readonly DatabaseAccount[], updates: readonly string[]) {
  const known = (await tx.whatsAppAccount.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map((row) => row.id);
  if (!isDeepStrictEqual(accounts.map((row) => row.accountId).sort(), known)) throw new Error('Review every account database root before cutover.');
  const occupied = await occupiedTargets(tx, forward);
  if (occupied.length) throw new Error(`State already exists under a new plugin ID: ${occupied.join(', ')}`);
  const current = await installed(tx, [...oldIds, ...newIds, ...updates]);
  if (current.some((row) => row.status !== 'INSTALLED' || newIds.includes(row.pluginId))
    || new Set(current.map((row) => row.pluginId)).size !== current.length) {
    throw new Error('Expected one active installation per plugin and none under a new ID.');
  }
  const flows = await tx.flowSession.count({ where: { status: 'ACTIVE', OR: oldIds.map((id) => ({ flowType: { startsWith: `${id}.` } })) } });
  if (flows) throw new Error(`Finish or cancel ${flows} active plugin conversation(s) before cutover.`);
  const moves = await reidDatabaseMoves(accounts);
  const installations = current.map(({ packageManifestJson: _manifest, ...row }) => row);
  return { current, moves, fingerprint: digest({ installations, moves, accounts }) };
}

const updatesOf = (pluginIds: readonly string[]) => pluginIds.filter((id) => !newIds.includes(id));

export async function reviewPluginReid(db: PrismaClient, accounts: readonly DatabaseAccount[], pluginIds: readonly string[]) {
  return db.$transaction(async (tx) => {
    const result = await review(tx, accounts, updatesOf(pluginIds));
    // Count what would change without keeping it: the dry run always rolls back.
    let changed: Record<string, number> = {};
    await tx.$executeRaw`SAVEPOINT reid_dry_run`;
    changed = await renameStoredIds(tx, forward);
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT reid_dry_run`;
    return { reviewSha256: result.fingerprint, changed, databaseDirectories: result.moves.length,
      installations: result.current.map((row) => ({ pluginId: row.pluginId, version: row.version })) };
  }, transaction);
}

export async function activatePluginReid(db: PrismaClient, accounts: readonly DatabaseAccount[], packages: readonly PreparedPluginPackage[], reviewSha: string) {
  const loader = new PluginRuntimeLoader({ db, policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const ready: Array<{ p: PreparedPluginPackage; messages: Record<string, string> }> = [];
  for (const p of packages) {
    if (p.sourceKind !== 'ARCHIVE' || !['VERIFIED', 'OFFICIAL'].includes(p.trustLevel)) throw new Error('A checksum-verified archive is required.');
    const loaded = await loader.loadInstallation({ ...packageData(p), packageManifestJson: asJson(p.packageManifest) as Prisma.JsonValue, status: 'INSTALLED' });
    if (!loaded) throw new Error(`Incompatible package ${p.packageManifest.pluginId}.`);
    ready.push({ p, messages: loaded.plugin.manifest.defaultMessages });
  }
  const pluginIds = packages.map((p) => p.packageManifest.pluginId);
  if (new Set(pluginIds).size !== pluginIds.length || newIds.some((id) => !pluginIds.includes(id))) {
    throw new Error('Supply one archive for each renamed plugin, plus the plugins updated with them.');
  }
  const receiptId = await db.$transaction(async (tx) => {
    await lock(tx);
    const reviewed = await review(tx, accounts, updatesOf(pluginIds));
    if (reviewed.fingerprint !== reviewSha) throw new Error('The installed release changed since the dry run. Review it again.');
    const expected = reviewed.current.map((row) => PLUGIN_REIDS[row.pluginId] ?? row.pluginId).sort();
    if (!isDeepStrictEqual([...pluginIds].sort(), expected)) throw new Error('The archives must match the installed packages one to one.');
    for (const row of reviewed.current) {
      const next = ready.find(({ p }) => p.packageManifest.pluginId === (PLUGIN_REIDS[row.pluginId] ?? row.pluginId))!.p.packageManifest;
      const previous = z.object({ databases: z.array(z.unknown()).nullish() }).parse(row.packageManifestJson);
      if ((next.dataVersion ?? null) !== row.dataVersion || !isDeepStrictEqual(previous.databases ?? [], asJson(next.databases ?? []))) {
        throw new Error(`${row.pluginId} must keep its data version and database layout through the rename.`);
      }
    }
    const changed = await renameStoredIds(tx, forward);
    const prior = reviewed.current.map((row) => row.id), staged: string[] = [];
    await tx.pluginInstallation.updateMany({ where: { id: { in: prior } }, data: { status: 'REMOVED', removedAt: new Date() } });
    for (const { p, messages } of ready) staged.push((await tx.pluginInstallation.create({ data: packageData(p, messages) })).id);
    return (await tx.auditLog.create({ data: { action, metadataJson: asJson({ reviewSha, prior, staged, moves: reviewed.moves, changed }) } })).id;
  }, transaction);
  await db.$transaction(async (tx) => { await lock(tx); await finishDatabaseMoves((await readReceipt(tx, receiptId)).moves); }, transaction);
  return receiptId;
}

async function readReceipt(tx: Tx, id: string): Promise<z.infer<typeof receiptSchema> & { moves: DatabaseMove[] }> {
  const row = await tx.auditLog.findUniqueOrThrow({ where: { id } });
  if (row.action !== action) throw new Error('Expected a plugin rename receipt.');
  return receiptSchema.parse(row.metadataJson);
}

/** Moves current state back, including rows written after the cutover, then restores the former packages. */
export async function rollbackPluginReid(db: PrismaClient, receiptId: string) {
  await db.$transaction(async (tx) => {
    await lock(tx);
    const saved = await readReceipt(tx, receiptId);
    const active = (await tx.pluginInstallation.findMany({ where: { id: { in: [...saved.prior, ...saved.staged] }, status: 'INSTALLED' }, select: { id: true } })).map((row) => row.id).sort();
    if (!isDeepStrictEqual(active, [...saved.prior].sort())) {
      if (!isDeepStrictEqual(active, [...saved.staged].sort())) throw new Error('The active packages changed after cutover.');
      const occupied = await occupiedTargets(tx, backward);
      if (occupied.length) throw new Error(`State already exists under a former plugin ID: ${occupied.join(', ')}`);
      await renameStoredIds(tx, backward);
      await tx.pluginInstallation.updateMany({ where: { id: { in: saved.staged } }, data: { status: 'REMOVED', removedAt: new Date() } });
      await tx.pluginInstallation.updateMany({ where: { id: { in: saved.prior } }, data: { status: 'INSTALLED', removedAt: null } });
      await tx.auditLog.create({ data: { action: rollbackAction, metadataJson: { receiptId } } });
    }
    await finishDatabaseMoves(saved.moves, true);
  }, transaction);
}
