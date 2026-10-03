import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import {
  CaptureEpochManifestV1Schema,
  canonicalJson
} from '@topomare/contracts';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import {
  createRedisConnection,
  getBotQueueName
} from '../../../src/platform/jobs/queue.js';
import {
  computeFrozenWabpSourceReceipts
} from './frozen-wabp-source-exporter.js';

const GALLERY_PLUGIN_ID = 'official.piwigo-gallery';
const GALLERY_FLOW_TYPE = 'official.piwigo-gallery.upload.v1';
export const GALLERY_SUBJECT_CUTOVER_MIGRATION = '011_topomare_subject_cutover.sql';

const LEGACY_GALLERY_PLUGIN_DATA_PREFIXES = [
  'upload-draft:',
  'upload-batch:',
  'active-upload:',
  'link-request:',
  'link-request-wid:',
  'link-request-phone:',
  'album-announcement:',
  'album-announcement-dedupe:',
  'registration-otp:'
] as const;

const LEGACY_GALLERY_TABLES = [
  'gallery_link_request_scopes',
  'gallery_link_requests',
  'gallery_registration_otps',
  'gallery_legacy_imports'
] as const;

const SUBJECT_CUTOVER_TRIGGERS = [
  'gallery_upload_drafts_require_subject_insert',
  'gallery_upload_drafts_immutable_subject',
  'gallery_upload_batches_require_subject_insert',
  'gallery_upload_batches_immutable_subject',
  'gallery_upload_batches_no_terminal_revival',
  'gallery_active_batch_identities_require_live_subject',
  'gallery_upload_batch_files_require_v4_attempt_insert',
  'gallery_upload_batch_files_require_v4_attempt_update',
  'gallery_upload_batch_files_immutable_attempt'
] as const;

const postgresReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  receiptType: z.literal('WABP_POSTGRES_LOGICAL_SNAPSHOT'),
  tables: z.array(z.object({
    table: z.string().min(1),
    rowCount: z.number().int().nonnegative(),
    rowsSha256: z.string().regex(/^[a-f0-9]{64}$/u)
  }).strict())
}).strict();

const galleryReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  receiptType: z.literal('WABP_GALLERY_STORE_SET_LOGICAL_SNAPSHOT'),
  stores: z.array(z.object({
    accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/u),
    relativePath: z.string().min(1),
    logicalStoreSha256: z.string().regex(/^[a-f0-9]{64}$/u)
  }).strict())
}).strict();

const sqliteBlockerQueries = [
  ['upload-drafts', 'SELECT COUNT(*) AS count FROM gallery_upload_drafts'],
  [
    'active-upload-batches',
    `SELECT COUNT(*) AS count FROM gallery_upload_batches
      WHERE status IN ('collecting', 'finalizing')
         OR finalization_claim_id IS NOT NULL
         OR finalization_claimed_at IS NOT NULL
         OR finalization_claim_expires_at IS NOT NULL
         OR terminal_notification_status IN ('pending', 'dispatching')`
  ],
  ['active-batch-identities', 'SELECT COUNT(*) AS count FROM gallery_active_batch_identities'],
  [
    'pending-upload-files',
    `SELECT COUNT(*) AS count FROM gallery_upload_batch_files
      WHERE status IN ('staged', 'uploading') OR cleanup_pending = 1`
  ],
  ['link-requests', 'SELECT COUNT(*) AS count FROM gallery_link_requests'],
  ['registration-otps', 'SELECT COUNT(*) AS count FROM gallery_registration_otps'],
  [
    'pending-album-announcements',
    `SELECT COUNT(*) AS count FROM gallery_album_announcements
      WHERE status = 'pending' OR claim_id IS NOT NULL OR claim_expires_at IS NOT NULL`
  ],
  [
    'active-album-announcement-files',
    `SELECT COUNT(*) AS count FROM gallery_album_announcement_files
      AS file
      JOIN gallery_album_announcements AS announcement
        ON announcement.id = file.announcement_id
      WHERE file.delivery_status = 'dispatching'
         OR (file.delivery_status = 'pending' AND announcement.status = 'pending')`
  ]
] as const;

const redisJobStates = [
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
  'paused',
  'failed'
] as const;

export class GallerySubjectCutoverError extends Error {
  override readonly name = 'GallerySubjectCutoverError';
}

export interface GallerySubjectCutoverArtifacts {
  captureEpochManifestCanonicalPayload: string;
  postgresReceiptCanonicalPayload: string;
  galleryReceiptCanonicalPayload: string;
}

export interface GallerySubjectCutoverPostgresState {
  activeGalleryFlowSessions: number;
  activeGalleryFlowPrompts: number;
  legacyGalleryPluginDataRecords: number;
  runtimeBindingIds: string[];
}

export interface GallerySubjectCutoverSqliteBlocker {
  accountId: string;
  category: string;
  count: number;
}

export interface GallerySubjectCutoverPlan {
  schemaVersion: 1;
  operation: 'WABP_GALLERY_SUBJECT_CUTOVER_011';
  captureEpochManifestSha256: string;
  postgresReceiptSha256: string;
  galleryReceiptSha256: string;
  migrationSha256: string;
  storeCount: number;
  runtimeBindingCount: number;
}

export interface GallerySubjectCutoverReport {
  schemaVersion: 1;
  reportType: 'WABP_GALLERY_SUBJECT_CUTOVER_REPORT';
  mode: 'dry-run' | 'apply';
  status: 'ready' | 'applied';
  plan: GallerySubjectCutoverPlan;
  planSha256: string;
}

interface ParsedCutoverArtifacts {
  captureEpochManifestSha256: string;
  postgresReceiptSha256: string;
  galleryReceiptSha256: string;
  postgresReceiptCanonicalPayload: string;
  galleryReceiptCanonicalPayload: string;
  stores: Array<{ accountId: string; relativePath: string }>;
}

export interface GallerySubjectCutoverDependencies {
  readCurrentReceipts(): Promise<{
    postgresReceiptCanonicalPayload: string;
    galleryReceiptCanonicalPayload: string;
  }>;
  readPostgresState(): Promise<GallerySubjectCutoverPostgresState>;
  countBlockingRedisJobs(runtimeBindingIds: readonly string[]): Promise<number>;
  inspectSqliteBlockers(): Promise<GallerySubjectCutoverSqliteBlocker[]>;
  rehearseMigration(appliedAt: string): Promise<void>;
  applyMigration(appliedAt: string): Promise<void>;
}

export function parseGallerySubjectCutoverArtifacts(
  artifacts: GallerySubjectCutoverArtifacts
): ParsedCutoverArtifacts {
  const manifest = parseCanonical(
    artifacts.captureEpochManifestCanonicalPayload,
    CaptureEpochManifestV1Schema,
    'capture-epoch manifest'
  );
  const postgresReceipt = parseCanonical(
    artifacts.postgresReceiptCanonicalPayload,
    postgresReceiptSchema,
    'WABP PostgreSQL receipt'
  );
  const galleryReceipt = parseCanonical(
    artifacts.galleryReceiptCanonicalPayload,
    galleryReceiptSchema,
    'WABP Gallery receipt'
  );
  const postgresReceiptSha256 = sha256(artifacts.postgresReceiptCanonicalPayload);
  const galleryReceiptSha256 = sha256(artifacts.galleryReceiptCanonicalPayload);
  if (
    manifest.sourceReceipts.wabpPostgresSnapshotSha256 !== postgresReceiptSha256
    || manifest.sourceReceipts.wabpGalleryStoreSetSnapshotSha256 !== galleryReceiptSha256
  ) {
    throw new GallerySubjectCutoverError(
      'The reviewed schema-010 receipts do not match the capture-epoch manifest.'
    );
  }
  return {
    captureEpochManifestSha256: sha256(artifacts.captureEpochManifestCanonicalPayload),
    postgresReceiptSha256,
    galleryReceiptSha256,
    postgresReceiptCanonicalPayload: canonicalJson(postgresReceipt),
    galleryReceiptCanonicalPayload: canonicalJson(galleryReceipt),
    stores: galleryReceipt.stores.map(({ accountId, relativePath }) => ({ accountId, relativePath }))
  };
}

export async function preflightGallerySubjectCutover(input: {
  artifacts: GallerySubjectCutoverArtifacts;
  migrationSql: string;
  dependencies: GallerySubjectCutoverDependencies;
}): Promise<{ report: GallerySubjectCutoverReport; canonicalPayload: string }> {
  const parsed = parseGallerySubjectCutoverArtifacts(input.artifacts);
  const migrationSha256 = sha256(input.migrationSql);
  if (!input.migrationSql.trim()) {
    throw new GallerySubjectCutoverError('The Gallery subject-cutover migration is empty.');
  }
  const first = await inspectFrozenCutoverState(parsed, input.dependencies);
  const second = await inspectFrozenCutoverState(parsed, input.dependencies);
  if (canonicalJson(first) !== canonicalJson(second)) {
    throw new GallerySubjectCutoverError(
      'WABP Gallery cutover state drifted during the offline preflight.'
    );
  }
  assertNoGallerySubjectCutoverBlockers(second);
  const plan: GallerySubjectCutoverPlan = {
    schemaVersion: 1,
    operation: 'WABP_GALLERY_SUBJECT_CUTOVER_011',
    captureEpochManifestSha256: parsed.captureEpochManifestSha256,
    postgresReceiptSha256: parsed.postgresReceiptSha256,
    galleryReceiptSha256: parsed.galleryReceiptSha256,
    migrationSha256,
    storeCount: parsed.stores.length,
    runtimeBindingCount: second.postgres.runtimeBindingIds.length
  };
  return cutoverReport('dry-run', 'ready', plan);
}

export async function applyGallerySubjectCutover(input: {
  artifacts: GallerySubjectCutoverArtifacts;
  migrationSql: string;
  expectedPlanSha256: string;
  appliedAt: string;
  dependencies: GallerySubjectCutoverDependencies;
}): Promise<{ report: GallerySubjectCutoverReport; canonicalPayload: string }> {
  if (!/^[a-f0-9]{64}$/u.test(input.expectedPlanSha256)) {
    throw new GallerySubjectCutoverError('The reviewed Gallery cutover plan digest is invalid.');
  }
  if (!Number.isFinite(Date.parse(input.appliedAt)) || new Date(input.appliedAt).toISOString() !== input.appliedAt) {
    throw new GallerySubjectCutoverError('The Gallery cutover apply timestamp is not canonical.');
  }
  const initial = await preflightGallerySubjectCutover(input);
  if (initial.report.planSha256 !== input.expectedPlanSha256) {
    throw new GallerySubjectCutoverError('The reviewed Gallery cutover plan digest changed before apply.');
  }

  await input.dependencies.rehearseMigration(input.appliedAt);

  const locked = await preflightGallerySubjectCutover(input);
  if (locked.report.planSha256 !== input.expectedPlanSha256) {
    throw new GallerySubjectCutoverError('Gallery cutover state changed after migration rehearsal.');
  }
  await input.dependencies.applyMigration(input.appliedAt);
  return cutoverReport('apply', 'applied', locked.report.plan);
}

export function assertNoGallerySubjectCutoverBlockers(input: {
  postgres: GallerySubjectCutoverPostgresState;
  blockingRedisJobs: number;
  sqlite: GallerySubjectCutoverSqliteBlocker[];
}): void {
  const categories = [
    ['active Gallery flow sessions', input.postgres.activeGalleryFlowSessions],
    ['active Gallery flow prompts', input.postgres.activeGalleryFlowPrompts],
    ['legacy Gallery PluginData records', input.postgres.legacyGalleryPluginDataRecords],
    ['replayable Gallery Redis jobs', input.blockingRedisJobs],
    ['schema-010 Gallery SQLite rows', input.sqlite.reduce((sum, entry) => sum + entry.count, 0)]
  ] as const;
  const blocked = categories.filter(([, count]) => count > 0);
  if (blocked.length > 0) {
    throw new GallerySubjectCutoverError(
      `Gallery subject cutover is blocked by ${blocked.map(([category, count]) => `${category} (${count})`).join(', ')}.`
    );
  }
}

export async function createLiveGallerySubjectCutoverDependencies(input: {
  db: PrismaClient;
  redisUrl: string;
  galleryRoot: string;
  artifacts: GallerySubjectCutoverArtifacts;
  migrationSql: string;
}): Promise<GallerySubjectCutoverDependencies> {
  const parsed = parseGallerySubjectCutoverArtifacts(input.artifacts);
  const stores = await resolveReviewedGalleryStores(input.galleryRoot, parsed.stores);
  return {
    readCurrentReceipts: async () => {
      const receipts = await computeFrozenWabpSourceReceipts({
        db: input.db,
        galleryRoot: input.galleryRoot
      });
      return {
        postgresReceiptCanonicalPayload: receipts.postgresReceiptCanonicalPayload,
        galleryReceiptCanonicalPayload: receipts.galleryReceiptCanonicalPayload
      };
    },
    readPostgresState: () => readGallerySubjectCutoverPostgresState(input.db),
    countBlockingRedisJobs: (runtimeBindingIds) => countBlockingGalleryRedisJobs(
      input.redisUrl,
      runtimeBindingIds
    ),
    inspectSqliteBlockers: async () => inspectGallerySqliteBlockers(stores),
    rehearseMigration: async (appliedAt) => applyMigrationToStores({
      stores,
      migrationSql: input.migrationSql,
      appliedAt,
      commit: false
    }),
    applyMigration: async (appliedAt) => applyMigrationToStores({
      stores,
      migrationSql: input.migrationSql,
      appliedAt,
      commit: true
    })
  };
}

export async function readGallerySubjectCutoverPostgresState(
  db: PrismaClient
): Promise<GallerySubjectCutoverPostgresState> {
  return await db.$transaction(async (tx) => {
    const [activeGalleryFlowSessions, activeGalleryFlowPrompts, legacyGalleryPluginDataRecords, bindings] =
      await Promise.all([
        tx.flowSession.count({
          where: { flowType: GALLERY_FLOW_TYPE, status: 'ACTIVE' }
        }),
        tx.flowPrompt.count({
          where: {
            status: { in: ['PENDING_DELIVERY', 'OPEN', 'LOCKED'] },
            flowSession: { is: { flowType: GALLERY_FLOW_TYPE } }
          }
        }),
        tx.pluginDataRecord.count({
          where: {
            pluginId: GALLERY_PLUGIN_ID,
            OR: LEGACY_GALLERY_PLUGIN_DATA_PREFIXES.map((prefix) => ({
              key: { startsWith: prefix }
            }))
          }
        }),
        tx.runtimeBinding.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
      ]);
    return {
      activeGalleryFlowSessions,
      activeGalleryFlowPrompts,
      legacyGalleryPluginDataRecords,
      runtimeBindingIds: bindings.map(({ id }) => id)
    };
  }, { isolationLevel: 'Serializable', maxWait: 10_000, timeout: 60_000 });
}

export async function countBlockingGalleryRedisJobs(
  redisUrl: string,
  runtimeBindingIds: readonly string[]
): Promise<number> {
  const config = { REDIS_URL: redisUrl } as Parameters<typeof createRedisConnection>[0];
  const connection = createRedisConnection(config);
  const queueNames = await discoverBotQueueNames(redisUrl, runtimeBindingIds);
  let count = 0;
  for (const queueName of queueNames) {
    const queue = new Queue(queueName, { connection, skipMetasUpdate: true });
    try {
      const jobs = await queue.getJobs([...redisJobStates], 0, -1, true);
      count += jobs.filter((job) => {
        const data = objectValue(job.data);
        const payload = objectValue(data?.payload);
        return job.name === 'plugin.job'
          && data?.type === 'plugin.job'
          && payload?.pluginId === GALLERY_PLUGIN_ID;
      }).length;
    } finally {
      await queue.close();
    }
  }
  return count;
}

export function reviewedBotQueueNames(
  runtimeBindingIds: readonly string[],
  redisMetaKeys: readonly string[]
): string[] {
  const queueNames = new Set(runtimeBindingIds.map((runtimeBindingId) =>
    getBotQueueName({ RUNTIME_BINDING_ID: runtimeBindingId })
  ));
  for (const key of redisMetaKeys) {
    const match = /^bull:(bot-jobs\.[^:]+):meta$/u.exec(key);
    if (match?.[1]) {
      queueNames.add(match[1]);
    }
  }
  return [...queueNames].sort((left, right) => left.localeCompare(right));
}

async function discoverBotQueueNames(
  redisUrl: string,
  runtimeBindingIds: readonly string[]
): Promise<string[]> {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const metaKeys: string[] = [];
  let cursor = '0';
  try {
    do {
      const result = await redis.scan(
        cursor,
        'MATCH',
        'bull:bot-jobs.*:meta',
        'COUNT',
        1_000
      );
      cursor = result[0];
      metaKeys.push(...result[1]);
    } while (cursor !== '0');
  } finally {
    redis.disconnect();
  }
  return reviewedBotQueueNames(runtimeBindingIds, metaKeys);
}

async function inspectFrozenCutoverState(
  parsed: ParsedCutoverArtifacts,
  dependencies: GallerySubjectCutoverDependencies
): Promise<{
  postgres: GallerySubjectCutoverPostgresState;
  blockingRedisJobs: number;
  sqlite: GallerySubjectCutoverSqliteBlocker[];
}> {
  const receipts = await dependencies.readCurrentReceipts();
  if (
    receipts.postgresReceiptCanonicalPayload !== parsed.postgresReceiptCanonicalPayload
    || receipts.galleryReceiptCanonicalPayload !== parsed.galleryReceiptCanonicalPayload
  ) {
    throw new GallerySubjectCutoverError(
      'Current WABP state does not match the reviewed frozen schema-010 receipts.'
    );
  }
  const postgres = await dependencies.readPostgresState();
  const [blockingRedisJobs, sqlite] = await Promise.all([
    dependencies.countBlockingRedisJobs(postgres.runtimeBindingIds),
    dependencies.inspectSqliteBlockers()
  ]);
  return { postgres, blockingRedisJobs, sqlite };
}

export async function resolveReviewedGalleryStores(
  galleryRoot: string,
  stores: readonly { accountId: string; relativePath: string }[]
): Promise<Array<{ accountId: string; path: string }>> {
  if (!isAbsolute(galleryRoot) || resolve(galleryRoot) !== galleryRoot) {
    throw new GallerySubjectCutoverError('The Gallery database root must be absolute.');
  }
  const rootStats = await lstat(galleryRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new GallerySubjectCutoverError('The Gallery database root is unsafe.');
  }
  if (await realpath(galleryRoot) !== galleryRoot) {
    throw new GallerySubjectCutoverError(
      'The Gallery database root must not traverse symbolic links.'
    );
  }
  const resolvedStores: Array<{ accountId: string; path: string }> = [];
  for (const store of stores) {
    const expectedRelativePath = `${store.accountId}/${GALLERY_PLUGIN_ID}/gallery.sqlite`;
    if (store.relativePath !== expectedRelativePath) {
      throw new GallerySubjectCutoverError('A reviewed Gallery receipt contains an unsafe store path.');
    }
    const candidate = resolve(galleryRoot, store.relativePath);
    const relativeCandidate = relative(galleryRoot, candidate);
    if (
      relativeCandidate.startsWith(`..${sep}`)
      || relativeCandidate === '..'
      || isAbsolute(relativeCandidate)
    ) {
      throw new GallerySubjectCutoverError('A reviewed Gallery store escapes its root.');
    }
    const stats = await lstat(candidate);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new GallerySubjectCutoverError('A reviewed Gallery database path is unsafe.');
    }
    if (await realpath(candidate) !== candidate) {
      throw new GallerySubjectCutoverError(
        'A reviewed Gallery database path must not traverse symbolic links.'
      );
    }
    resolvedStores.push({ accountId: store.accountId, path: candidate });
  }
  return resolvedStores;
}

export async function inspectGallerySqliteBlockers(
  stores: readonly { accountId: string; path: string }[]
): Promise<GallerySubjectCutoverSqliteBlocker[]> {
  const blockers: GallerySubjectCutoverSqliteBlocker[] = [];
  for (const store of stores) {
    const db = new DatabaseSync(store.path, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON; BEGIN;');
      for (const [category, query] of sqliteBlockerQueries) {
        const row = db.prepare(query).get() as { count?: number | bigint } | undefined;
        const count = Number(row?.count ?? 0);
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new GallerySubjectCutoverError('A Gallery SQLite blocker count is invalid.');
        }
        blockers.push({ accountId: store.accountId, category, count });
      }
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* read-only cleanup */ }
      throw error;
    } finally {
      db.close();
    }
  }
  return blockers;
}

async function applyMigrationToStores(input: {
  stores: readonly { accountId: string; path: string }[];
  migrationSql: string;
  appliedAt: string;
  commit: boolean;
}): Promise<void> {
  for (const store of input.stores) {
    const db = new DatabaseSync(store.path);
    let transactionOpen = false;
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
      transactionOpen = true;
      const existing = db.prepare(
        'SELECT name FROM _plugin_database_migrations WHERE name = ?'
      ).get(GALLERY_SUBJECT_CUTOVER_MIGRATION);
      if (existing) {
        throw new GallerySubjectCutoverError('A Gallery store is no longer on schema 010.');
      }
      db.exec(input.migrationSql);
      db.prepare(
        'INSERT INTO _plugin_database_migrations (name, appliedAt) VALUES (?, ?)'
      ).run(GALLERY_SUBJECT_CUTOVER_MIGRATION, input.appliedAt);
      db.exec(input.commit ? 'COMMIT;' : 'ROLLBACK;');
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) {
        try { db.exec('ROLLBACK;'); } catch { /* transaction cleanup */ }
      }
      throw error;
    } finally {
      db.close();
    }
  }
  if (input.commit) {
    verifyGallerySubjectCutoverStores(input.stores);
  }
}

export function verifyGallerySubjectCutoverStores(
  stores: readonly { accountId: string; path: string }[]
): void {
  for (const store of stores) {
    const db = new DatabaseSync(store.path, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON; BEGIN;');
      const receipt = db.prepare(
        'SELECT COUNT(*) AS count FROM _plugin_database_migrations WHERE name = ?'
      ).get(GALLERY_SUBJECT_CUTOVER_MIGRATION) as { count?: number | bigint } | undefined;
      if (Number(receipt?.count ?? 0) !== 1) {
        throw new GallerySubjectCutoverError(
          `Gallery store ${store.accountId} has no unique schema-011 migration receipt.`
        );
      }

      for (const table of ['gallery_upload_drafts', 'gallery_upload_batches'] as const) {
        const columns = new Set(
          (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>)
            .map((row) => row.name)
            .filter((name): name is string => typeof name === 'string')
        );
        if (
          !columns.has('topomare_user_id')
          || !columns.has('piwigo_user_id')
          || columns.has('piwigo_linked_wid')
        ) {
          throw new GallerySubjectCutoverError(
            `Gallery store ${store.accountId} has an invalid schema-011 subject projection.`
          );
        }
      }

      const forbiddenTables = db.prepare(`
        SELECT name
          FROM sqlite_schema
         WHERE type = 'table'
           AND name IN (${LEGACY_GALLERY_TABLES.map(() => '?').join(', ')})
         ORDER BY name
      `).all(...LEGACY_GALLERY_TABLES) as Array<{ name?: unknown }>;
      if (forbiddenTables.length !== 0) {
        throw new GallerySubjectCutoverError(
          `Gallery store ${store.accountId} still contains a removed legacy identity table.`
        );
      }

      const installedTriggers = new Set(
        (db.prepare(`
          SELECT name
            FROM sqlite_schema
           WHERE type = 'trigger'
             AND name IN (${SUBJECT_CUTOVER_TRIGGERS.map(() => '?').join(', ')})
        `).all(...SUBJECT_CUTOVER_TRIGGERS) as Array<{ name?: unknown }>)
          .map((row) => row.name)
          .filter((name): name is string => typeof name === 'string')
      );
      if (SUBJECT_CUTOVER_TRIGGERS.some((name) => !installedTriggers.has(name))) {
        throw new GallerySubjectCutoverError(
          `Gallery store ${store.accountId} is missing a schema-011 integrity trigger.`
        );
      }
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* read-only cleanup */ }
      throw error;
    } finally {
      db.close();
    }
  }
}

function cutoverReport(
  mode: GallerySubjectCutoverReport['mode'],
  status: GallerySubjectCutoverReport['status'],
  plan: GallerySubjectCutoverPlan
): { report: GallerySubjectCutoverReport; canonicalPayload: string } {
  const planSha256 = sha256(canonicalJson(plan));
  const report: GallerySubjectCutoverReport = {
    schemaVersion: 1,
    reportType: 'WABP_GALLERY_SUBJECT_CUTOVER_REPORT',
    mode,
    status,
    plan,
    planSha256
  };
  return { report, canonicalPayload: canonicalJson(report) };
}

function parseCanonical<T>(
  payload: string,
  schema: z.ZodType<T>,
  label: string
): T {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new GallerySubjectCutoverError(`The ${label} is invalid.`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success || canonicalJson(parsed.data) !== payload) {
    throw new GallerySubjectCutoverError(`The ${label} is not canonical.`);
  }
  return parsed.data;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function readGallerySubjectCutoverMigration(path: string): Promise<string> {
  const sql = await readFile(path, 'utf8');
  if (!sql.trim()) {
    throw new GallerySubjectCutoverError('The Gallery subject-cutover migration is empty.');
  }
  return sql;
}
