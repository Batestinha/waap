import { deleteLegacyUnits } from '../units/legacyUnits';
import { cp, mkdir, readdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { JobsOptions, Queue } from 'bullmq';
import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * The second half of moving a community to another bot when the old bot is retired as a whole (an
 * account replacement): the target account adopts the source account's plugin data and the scope's
 * queued plugin jobs. The host rows move with scopeAccountTransfer.
 *
 * Plugin databases are plugin-owned files under <root>/<account>/<plugin>/. Adopting them copies the
 * source account's files to the target account, after setting the target's current files aside as a
 * backup, so nothing is lost and the source stays as it was. Both runtimes must be stopped.
 */

export interface PluginDataFile { plugin: string; file: string; bytes: number }

export interface PluginDataCensus {
  /** Rows per watched scope ID in tables that have a scope column (scope_id or scopeId). */
  scopeRows: Record<string, number>;
  files: PluginDataFile[];
}

export interface PluginDataAdoptionPlan {
  rootDir: string;
  fromAccountId: string;
  toAccountId: string;
  source: PluginDataCensus;
  target: PluginDataCensus;
  /** Latest applied data version per plugin in each account's ledger (PluginDataMigration). */
  dataVersions: Record<string, { source: string | null; target: string | null }>;
  /** Database migrations the target's files have and the adopted source files lack: the target's
   * startup applies them to the adopted copies. */
  pendingOnAdoptedFiles: Array<{ plugin: string; database: string; migrations: string[] }>;
  blockers: string[];
}

type RawSqlite = { prepare(sql: string): { all(...values: unknown[]): Array<Record<string, unknown>> }; close(): void };

function openReadOnly(file: string): RawSqlite {
  const { DatabaseSync } = createRequire(__filename)('node:sqlite') as { DatabaseSync: new (file: string, options: { readOnly: boolean }) => RawSqlite };
  return new DatabaseSync(file, { readOnly: true });
}

async function accountCensus(rootDir: string, accountId: string, scopeIds: readonly string[]): Promise<PluginDataCensus> {
  const census: PluginDataCensus = { scopeRows: Object.fromEntries(scopeIds.map((id) => [id, 0])), files: [] };
  const accountDir = path.join(rootDir, accountId);
  const plugins = await readdir(accountDir).catch(() => [] as string[]);
  for (const plugin of plugins.sort()) {
    const files = await readdir(path.join(accountDir, plugin)).catch(() => [] as string[]);
    for (const file of files.sort()) {
      const full = path.join(accountDir, plugin, file);
      census.files.push({ plugin, file, bytes: (await stat(full)).size });
      if (!file.endsWith('.sqlite') || !scopeIds.length) continue;
      let db: RawSqlite | undefined;
      try {
        db = openReadOnly(full);
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
        for (const table of tables) {
          const name = String(table.name);
          const columns = db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all().map((column) => String(column.name));
          const scopeColumn = columns.find((column) => column === 'scope_id' || column === 'scopeId');
          if (!scopeColumn) continue;
          for (const scopeId of scopeIds) {
            const [row] = db.prepare(`SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}" WHERE "${scopeColumn}" = ?`).all(scopeId);
            census.scopeRows[scopeId] = (census.scopeRows[scopeId] ?? 0) + Number(row?.n ?? 0);
          }
        }
      } catch {
        // An unreadable file is still copied; its census stays zero.
      } finally {
        db?.close();
      }
    }
  }
  return census;
}

async function stoppedBlockers(db: PrismaClient, accountIds: readonly string[]): Promise<string[]> {
  const bindings = await db.runtimeBinding.findMany({ where: { whatsAppAccountId: { in: [...accountIds] } }, select: { id: true, desiredRunning: true } });
  return bindings.filter((binding) => binding.desiredRunning).map((binding) => `Stop ${binding.id} first: plugin databases are copied while no runtime has them open.`);
}

function appliedMigrations(file: string): Set<string> | undefined {
  let db: RawSqlite | undefined;
  try {
    db = openReadOnly(file);
    return new Set(db.prepare('SELECT name FROM _plugin_database_migrations').all().map((row) => String(row.name)));
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

async function latestDataVersions(db: PrismaClient, accountId: string): Promise<Map<string, string>> {
  const rows = await db.pluginDataMigration.findMany({ where: { whatsAppAccountId: accountId, status: 'APPLIED' },
    orderBy: [{ appliedAt: 'desc' }], select: { pluginId: true, toDataVersion: true } });
  const latest = new Map<string, string>();
  for (const row of rows) if (!latest.has(row.pluginId)) latest.set(row.pluginId, row.toDataVersion);
  return latest;
}

export async function planPluginDataAdoption(db: PrismaClient, input: {
  rootDir: string; fromAccountId: string; toAccountId: string; watchScopeIds?: readonly string[] | undefined;
}): Promise<PluginDataAdoptionPlan> {
  const watch = input.watchScopeIds ?? [];
  const blockers = await stoppedBlockers(db, [input.fromAccountId, input.toAccountId]);
  // The data-migration ledger stays with each account, so both must stand at the same version.
  const [sourceVersions, targetVersions] = await Promise.all([latestDataVersions(db, input.fromAccountId), latestDataVersions(db, input.toAccountId)]);
  const dataVersions: PluginDataAdoptionPlan['dataVersions'] = {};
  for (const pluginId of [...new Set([...sourceVersions.keys(), ...targetVersions.keys()])].sort()) {
    const source = sourceVersions.get(pluginId) ?? null;
    const target = targetVersions.get(pluginId) ?? null;
    dataVersions[pluginId] = { source, target };
    if (source !== target) blockers.push(`${pluginId}: the source account's data is at version ${source ?? 'none'}, the target's at ${target ?? 'none'}; align them first.`);
  }
  // Operator migrations never run at startup: an adopted file must already have every one the installed
  // version declares.
  const installed = await db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, select: { pluginId: true, packageManifestJson: true } });
  const pendingOnAdoptedFiles: PluginDataAdoptionPlan['pendingOnAdoptedFiles'] = [];
  for (const row of installed) {
    const databases = ((row.packageManifestJson as { databases?: Array<{ name: string; operatorMigrations?: string[] }> } | null)?.databases) ?? [];
    for (const database of databases) {
      const file = (account: string) => path.join(input.rootDir, account, row.pluginId, `${database.name}.sqlite`);
      const source = appliedMigrations(file(input.fromAccountId));
      if (!source) continue;
      const missing = (database.operatorMigrations ?? []).filter((name) => !source.has(name));
      if (missing.length) blockers.push(`${row.pluginId}/${database.name}: the source file lacks operator migration(s) ${missing.join(', ')}.`);
      const target = appliedMigrations(file(input.toAccountId));
      const pending = target ? [...target].filter((name) => !source.has(name)).sort() : [];
      if (pending.length) pendingOnAdoptedFiles.push({ plugin: row.pluginId, database: database.name, migrations: pending });
    }
  }
  return {
    rootDir: input.rootDir, fromAccountId: input.fromAccountId, toAccountId: input.toAccountId,
    source: await accountCensus(input.rootDir, input.fromAccountId, watch),
    target: await accountCensus(input.rootDir, input.toAccountId, watch),
    dataVersions, pendingOnAdoptedFiles, blockers
  };
}

export interface PluginDataAdoptionReceipt { targetDir: string; backupDir: string; copied: number; at: string }

/** Sets the target account's plugin data aside under <root>/.adoption-backups/ and copies the source's in. */
export async function adoptPluginDatabases(db: PrismaClient, input: { rootDir: string; fromAccountId: string; toAccountId: string; label: string; now?: Date | undefined }): Promise<PluginDataAdoptionReceipt> {
  const { blockers } = await planPluginDataAdoption(db, input);
  if (blockers.length) throw new Error(blockers.join(' '));
  const at = (input.now ?? new Date()).toISOString();
  const sourceDir = path.join(input.rootDir, input.fromAccountId);
  const targetDir = path.join(input.rootDir, input.toAccountId);
  const backupDir = path.join(input.rootDir, '.adoption-backups', `${at.replaceAll(':', '-')}-${input.label.replace(/[^A-Za-z0-9._-]/gu, '_')}`, input.toAccountId);
  await mkdir(path.dirname(backupDir), { recursive: true, mode: 0o700 });
  await rename(targetDir, backupDir).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  await cp(sourceDir, targetDir, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
  const copied = (await accountCensus(input.rootDir, input.toAccountId, [])).files.length;
  return { targetDir, backupDir, copied, at };
}

/** Puts the target's own plugin data back; the adopted copy is kept beside the backup. */
export async function restorePluginDatabaseBackup(input: { receipt: PluginDataAdoptionReceipt }): Promise<void> {
  const aside = `${input.receipt.backupDir}.adopted`;
  await rename(input.receipt.targetDir, aside);
  await rename(input.receipt.backupDir, input.receipt.targetDir);
}

/** Jobs the queue still holds for a scope; active jobs can't move and block. */
export interface ScopeJobPlan { movable: number; active: number; byPlugin: Record<string, number>; byType: Record<string, number> }

type BotQueue = Pick<Queue, 'getJobs' | 'add'>;
type QueuedJob = { id?: string | undefined; name: string; data: { type?: string; payload?: Record<string, unknown> }; opts: JobsOptions; timestamp: number; delay: number; remove(): Promise<void> };
const MOVABLE_STATES = ['delayed', 'waiting', 'paused', 'prioritized'] as const;

/**
 * `pluginId:jobName`, the unit an operator can choose to drop instead of move. A plugin action waiting for the pace
 * (12-09) is `pluginId:deferred <action type>`.
 */
const jobType = (job: QueuedJob) => job.name === 'plugin.deferredAction'
  ? `${String(job.data.payload?.pluginId)}:deferred ${String((job.data.payload?.action as { type?: unknown } | undefined)?.type)}`
  : `${String(job.data.payload?.pluginId)}:${String(job.data.payload?.jobName)}`;

const forScope = (job: QueuedJob, scopeIds: ReadonlySet<string>) =>
  (job.name === 'plugin.job' || job.name === 'plugin.deferredAction')
  && typeof job.data?.payload?.scopeId === 'string' && scopeIds.has(job.data.payload.scopeId);

export async function planScopeJobs(source: BotQueue, scopeIds: readonly string[]): Promise<ScopeJobPlan> {
  const scopes = new Set(scopeIds);
  const movable = ((await source.getJobs([...MOVABLE_STATES])) as unknown as QueuedJob[]).filter((job) => forScope(job, scopes));
  const active = ((await source.getJobs(['active'])) as unknown as QueuedJob[]).filter((job) => forScope(job, scopes));
  const byPlugin: Record<string, number> = {};
  const byType: Record<string, number> = {};
  for (const job of movable) {
    byPlugin[String(job.data.payload?.pluginId)] = (byPlugin[String(job.data.payload?.pluginId)] ?? 0) + 1;
    byType[jobType(job)] = (byType[jobType(job)] ?? 0) + 1;
  }
  return { movable: movable.length, active: active.length, byPlugin, byType };
}

/**
 * Moves a scope's queued plugin jobs to the target bot's queue, one job at a time: added first under the
 * same job ID with its remaining delay and options, then removed from the source. Group ids are mapped
 * to the target's registry. A command conversation belongs to the source bot's chat and is dropped.
 */
export async function moveScopeJobs(input: {
  source: BotQueue; target: BotQueue; scopeIds: readonly string[]; groupMap: ReadonlyMap<string, string>;
  /** `pluginId:jobName` types removed from the source instead of moved (recorded in the result). */
  drop?: ReadonlySet<string> | undefined;
  now?: Date | undefined;
}): Promise<{ moved: number; skipped: number; dropped: Array<{ id: string | undefined; type: string }>; renumbered: Array<{ from: string; to: string | undefined }> }> {
  const plan = await planScopeJobs(input.source, input.scopeIds);
  if (plan.active) throw new Error(`${plan.active} jobs for this Bot Profile are running on the source; stop the source runtime first.`);
  const now = (input.now ?? new Date()).getTime();
  const scopes = new Set(input.scopeIds);
  let moved = 0;
  let skipped = 0;
  const dropped: Array<{ id: string | undefined; type: string }> = [];
  const renumbered: Array<{ from: string; to: string | undefined }> = [];
  for (const job of ((await input.source.getJobs([...MOVABLE_STATES])) as unknown as QueuedJob[]).filter((item) => forScope(item, scopes))) {
    if (input.drop?.has(jobType(job))) {
      await job.remove();
      dropped.push({ id: job.id, type: jobType(job) });
      continue;
    }
    const { commandConversation: _conversation, ...payload } = job.data.payload ?? {};
    if (typeof payload.groupId === 'string') payload.groupId = input.groupMap.get(payload.groupId) ?? payload.groupId;
    const { delay: _delay, repeat, jobId: _jobId, ...opts } = job.opts;
    if (repeat) { skipped += 1; continue; }
    // BullMQ refuses integer custom ids; such a job (one the queue numbered itself) gets a new number.
    const keepId = job.id && !/^\d+$/u.test(job.id) ? job.id : undefined;
    const added = await input.target.add(job.name, { ...job.data, payload } as never, {
      ...opts,
      ...(keepId ? { jobId: keepId } : {}),
      delay: Math.max(0, job.timestamp + (job.delay ?? 0) - now)
    });
    if (job.id && !keepId) renumbered.push({ from: job.id, to: (added as { id?: string } | undefined)?.id });
    await job.remove();
    moved += 1;
  }
  return { moved, skipped, dropped, renumbered };
}

/** What a copy of a scope (made before transfers existed) was used for, before it is removed. */
export async function scopeCopyActivity(db: PrismaClient, scopeId: string, since: Date) {
  const where = { scopeId };
  const [flows, workflows, restrictions, threads, pluginRecords, audits] = await Promise.all([
    db.flowSession.count({ where: { ...where, createdAt: { gte: since } } }),
    db.workflowRun.count({ where: { ...where, createdAt: { gte: since } } }),
    db.accessRestriction.count({ where }),
    db.assistantThread.count({ where }),
    db.pluginDataRecord.count({ where }),
    db.auditLog.groupBy({ by: ['action'], where: { ...where, createdAt: { gte: since } }, _count: true })
  ]);
  return { flows, workflows, restrictions, threads, pluginRecords, audits: audits.map((row) => ({ action: row.action, count: row._count })) };
}

/** Removes a copy of a scope once its groups belong to the real scope (archive triggers close its links). */
export async function removeScopeCopy(db: PrismaClient, input: { copyScopeId: string; intoScopeId: string; actor: string; reason: string }): Promise<void> {
  const [copy, into] = await Promise.all([
    db.botProfile.findUniqueOrThrow({ where: { id: input.copyScopeId }, select: { id: true, whatsAppAccountId: true } }),
    db.botProfile.findUniqueOrThrow({ where: { id: input.intoScopeId }, select: { id: true, whatsAppAccountId: true } })
  ]);
  if (copy.whatsAppAccountId !== into.whatsAppAccountId) throw new Error('Move the original Bot Profile to the copy\'s account first.');
  const copyGroups = await db.chatProfile.findMany({ where: { botProfileId: copy.id }, select: { groupId: true } });
  const covered = await db.chatProfile.count({ where: { botProfileId: into.id, groupId: { in: copyGroups.map((row) => row.groupId) } } });
  if (covered < copyGroups.length) throw new Error(`${copyGroups.length - covered} groups in the copy are missing from the original Bot Profile; attach them first.`);
  await db.$transaction(async (tx) => {
    await tx.localePreference.deleteMany({ where: { subjectKind: 'SCOPE', subjectId: copy.id } });
    await tx.languagePackInstallation.deleteMany({ where: { scopeKind: 'SCOPE', scopeId: copy.id } });
    await tx.chatProfile.deleteMany({ where: { botProfileId: copy.id } });
    await tx.botProfile.delete({ where: { id: copy.id } });
    await deleteLegacyUnits(tx, [copy.id]);
    await tx.auditLog.create({ data: { action: 'scope.copy_removed', targetJson: { copyScopeId: copy.id, intoScopeId: into.id } as Prisma.InputJsonValue,
      metadataJson: { actor: input.actor, reason: input.reason } } });
  });
}
