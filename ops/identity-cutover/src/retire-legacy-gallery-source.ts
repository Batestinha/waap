import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Prisma, type PrismaClient } from '@prisma/client';
import { canonicalJson } from '@topomare/contracts';
import { z } from 'zod';

const GALLERY_PLUGIN_ID = 'official.piwigo-gallery';
const GALLERY_DATABASE_NAME = 'gallery.sqlite';
const LOCK_NAME = 'official.piwigo-gallery.legacy-source-retirement.v1';
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/u;
const TERMINAL_BATCH_STATUSES = new Set(['completed', 'cancelled', 'expired', 'failed']);
const EXPECTED_SCHEMA_010_MIGRATIONS = [
  '001_init.sql',
  '002_delivery_durability.sql',
  '003_upload_idempotency.sql',
  '004_announcement_recovery.sql',
  '005_collection_inbox.sql',
  '006_album_sources.sql',
  '007_file_failures.sql',
  '008_canonical_active_batch_identity.sql',
  '009_canonical_link_request_identity.sql',
  '010_announcement_file_sha256.sql'
] as const;

const legacyBatchFileSchema = z.object({
  mediaId: z.string().min(1),
  messageId: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  status: z.enum(['staged', 'uploaded']),
  acceptedAt: z.string().min(1).optional(),
  imageId: z.number().int().optional(),
  url: z.string().optional(),
  uploadedAt: z.string().min(1).optional()
}).passthrough();

const legacyBatchSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['collecting', 'uploading', 'finalizing', 'completed', 'cancelled', 'expired', 'failed']),
  scopeId: z.string().min(1),
  groupId: z.string().min(1).optional(),
  groupWid: z.string().min(1).optional(),
  chatId: z.string().min(1),
  actorWid: z.string().min(1),
  actorAliases: z.array(z.string()).optional(),
  actorIdentityId: z.string().min(1).optional(),
  piwigoLinkedWid: z.string().min(1).optional(),
  actorLabel: z.string(),
  onde: z.string(),
  quando: z.string(),
  withUserIds: z.array(z.number().int()),
  acceptedExtensions: z.array(z.string()),
  maxFileBytes: z.number().int().positive(),
  autoFinalizeMinutes: z.number().int().positive(),
  files: z.array(legacyBatchFileSchema),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  autoFinalizeAt: z.string().min(1),
  lastAcceptedAt: z.string().min(1).optional(),
  deadlineGeneration: z.number().int().positive().optional(),
  version: z.number().int().positive().optional(),
  finalizationClaimId: z.string().min(1).optional(),
  finalizationClaimedAt: z.string().min(1).optional(),
  finalizationClaimExpiresAt: z.string().min(1).optional(),
  albumLabel: z.string().optional(),
  error: z.string().optional()
}).passthrough();

interface LegacyPluginDataRow {
  id: string;
  pluginId: string;
  scopeId: string | null;
  key: string;
  valueJson: unknown;
}

interface GalleryStore {
  accountId: string;
  path: string;
}

interface InspectedLegacySource {
  recordId: string;
  recordSetSha256: string;
  importReceiptSetSha256: string;
  terminalProjectionSha256: string;
  galleryStoreSetSha256: string;
}

export interface LegacyGallerySourceRetirementReport {
  schemaVersion: 1;
  operation: 'WABP_GALLERY_LEGACY_SOURCE_RETIREMENT';
  mode: 'dry-run' | 'apply';
  outcome: 'planned' | 'applied';
  recordCount: 1;
  recordSetSha256: string;
  importReceiptSetSha256: string;
  terminalProjectionSha256: string;
  galleryStoreSetSha256: string;
  planSha256: string;
  auditLogId?: string;
  reportSha256?: string;
}

export class LegacyGallerySourceRetirementError extends Error {
  override readonly name = 'LegacyGallerySourceRetirementError';
}

export async function retireLegacyGallerySource(input: {
  db: PrismaClient;
  galleryRoot: string;
  mode: 'dry-run' | 'apply';
  expectedPlanSha256?: string | undefined;
}): Promise<{ report: LegacyGallerySourceRetirementReport; canonicalPayload: string }> {
  if ((input.mode === 'apply') !== Boolean(input.expectedPlanSha256)) {
    throw new LegacyGallerySourceRetirementError(
      'Apply requires exactly one reviewed legacy-source retirement plan digest.'
    );
  }
  if (input.expectedPlanSha256 && !/^[a-f0-9]{64}$/u.test(input.expectedPlanSha256)) {
    throw new LegacyGallerySourceRetirementError(
      'The reviewed legacy-source retirement plan digest is invalid.'
    );
  }
  const stores = await discoverSchema010GalleryStores(input.galleryRoot);
  let auditLogId: string | undefined;
  const inspected = await input.db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_NAME}, 0))`;
    const records = await tx.$queryRaw<LegacyPluginDataRow[]>(Prisma.sql`
      SELECT id, "pluginId", "scopeId", key, "valueJson"
        FROM "PluginDataRecord"
       WHERE "pluginId" = ${GALLERY_PLUGIN_ID}
         AND (
           key LIKE 'upload-draft:%' OR key LIKE 'upload-batch:%'
           OR key LIKE 'active-upload:%' OR key LIKE 'link-request:%'
           OR key LIKE 'link-request-wid:%' OR key LIKE 'link-request-phone:%'
           OR key LIKE 'album-announcement:%'
           OR key LIKE 'album-announcement-dedupe:%'
           OR key LIKE 'registration-otp:%'
         )
       ORDER BY id
       FOR UPDATE
    `);
    const verifiedActorIdentityIds = await verifyActorIdentityEnrichments(tx, records);
    const state = inspectExactLegacySource(records, stores, verifiedActorIdentityIds);
    const planSha256 = planDigest(state);
    if (input.mode === 'dry-run') return state;
    if (planSha256 !== input.expectedPlanSha256) {
      throw new LegacyGallerySourceRetirementError(
        'The legacy Gallery source changed after the reviewed dry run.'
      );
    }
    const deleted = await tx.pluginDataRecord.deleteMany({
      where: {
        id: state.recordId,
        pluginId: GALLERY_PLUGIN_ID,
        key: { startsWith: 'upload-batch:' }
      }
    });
    if (deleted.count !== 1) {
      throw new LegacyGallerySourceRetirementError(
        'The exact legacy Gallery source row was not retired.'
      );
    }
    const audit = await tx.auditLog.create({
      data: {
        action: 'piwigo-gallery.legacy-source.retired',
        targetJson: {
          schemaVersion: 1,
          pluginId: GALLERY_PLUGIN_ID,
          recordSetSha256: state.recordSetSha256
        },
        metadataJson: {
          schemaVersion: 1,
          planSha256,
          recordCount: 1,
          importReceiptSetSha256: state.importReceiptSetSha256,
          terminalProjectionSha256: state.terminalProjectionSha256,
          galleryStoreSetSha256: state.galleryStoreSetSha256
        }
      },
      select: { id: true }
    });
    auditLogId = audit.id;
    return state;
  }, { isolationLevel: 'Serializable', maxWait: 10_000, timeout: 60_000 });

  const body: LegacyGallerySourceRetirementReport = {
    schemaVersion: 1,
    operation: 'WABP_GALLERY_LEGACY_SOURCE_RETIREMENT',
    mode: input.mode,
    outcome: input.mode === 'dry-run' ? 'planned' : 'applied',
    recordCount: 1,
    recordSetSha256: inspected.recordSetSha256,
    importReceiptSetSha256: inspected.importReceiptSetSha256,
    terminalProjectionSha256: inspected.terminalProjectionSha256,
    galleryStoreSetSha256: inspected.galleryStoreSetSha256,
    planSha256: planDigest(inspected),
    ...(auditLogId ? { auditLogId } : {})
  };
  const report = input.mode === 'apply'
    ? { ...body, reportSha256: sha256(canonicalJson(body)) }
    : body;
  return { report, canonicalPayload: canonicalJson(report) };
}

export function inspectExactLegacySource(
  records: readonly LegacyPluginDataRow[],
  stores: readonly GalleryStore[],
  verifiedActorIdentityIds: ReadonlyMap<string, string> = new Map()
): InspectedLegacySource {
  if (records.length !== 1 || !records[0]?.key.startsWith('upload-batch:')) {
    throw new LegacyGallerySourceRetirementError(
      'Cleanup requires exactly one legacy Gallery upload-batch source row and no other prefix.'
    );
  }
  const record = records[0];
  const batch = legacyBatchSchema.parse(record.valueJson);
  const actorIdentityId = batch.actorIdentityId ?? verifiedActorIdentityIds.get(record.id) ?? null;
  if (actorIdentityId === null) {
    throw new LegacyGallerySourceRetirementError(
      'The legacy Gallery actor identity enrichment is not independently verified.'
    );
  }
  if (!TERMINAL_BATCH_STATUSES.has(batch.status)) {
    throw new LegacyGallerySourceRetirementError(
      'The legacy Gallery upload batch is not terminal.'
    );
  }
  const receiptMatches: Array<{ accountId: string; receipt: unknown; projection: unknown }> = [];
  for (const store of stores) {
    const database = new DatabaseSync(store.path, { readOnly: true });
    try {
      database.exec('PRAGMA query_only = ON; BEGIN;');
      const receipt = database.prepare(
        `SELECT record_id, record_key, scope_id, imported_at
           FROM gallery_legacy_imports WHERE record_id = ?`
      ).get(record.id) as Record<string, unknown> | undefined;
      if (receipt) {
        if (receipt.record_key !== record.key || (receipt.scope_id ?? null) !== record.scopeId) {
          throw new LegacyGallerySourceRetirementError(
            'A legacy Gallery import receipt diverges from its source row.'
          );
        }
        const projection = readAndVerifyTerminalProjection(database, batch, actorIdentityId);
        receiptMatches.push({ accountId: store.accountId, receipt, projection });
      }
      database.exec('COMMIT;');
    } catch (error) {
      try { database.exec('ROLLBACK;'); } catch { /* read-only cleanup */ }
      throw error;
    } finally {
      database.close();
    }
  }
  if (receiptMatches.length !== 1) {
    throw new LegacyGallerySourceRetirementError(
      'The legacy Gallery source row must have one exact schema-010 import receipt.'
    );
  }
  const match = receiptMatches[0]!;
  const recordSetSha256 = sha256(canonicalJson([{
    idSha256: sha256(record.id),
    keySha256: sha256(record.key),
    scopeIdSha256: record.scopeId === null ? null : sha256(record.scopeId),
    valueSha256: sha256(canonicalJson(record.valueJson))
  }]));
  return {
    recordId: record.id,
    recordSetSha256,
    importReceiptSetSha256: sha256(canonicalJson([{
      accountIdSha256: sha256(match.accountId),
      receipt: match.receipt
    }])),
    terminalProjectionSha256: sha256(canonicalJson(match.projection)),
    galleryStoreSetSha256: sha256(canonicalJson(stores.map(({ accountId, path }) => ({
      accountIdSha256: sha256(accountId),
      pathSha256: sha256(path)
    }))))
  };
}

async function discoverSchema010GalleryStores(galleryRoot: string): Promise<GalleryStore[]> {
  if (!isAbsolute(galleryRoot) || resolve(galleryRoot) !== galleryRoot) {
    throw new LegacyGallerySourceRetirementError('The Gallery database root must be absolute.');
  }
  const rootStats = await lstat(galleryRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink() ||
      await realpath(galleryRoot) !== galleryRoot) {
    throw new LegacyGallerySourceRetirementError('The Gallery database root is unsafe.');
  }
  const stores: GalleryStore[] = [];
  for (const entry of (await readdir(galleryRoot, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue;
    if (!STABLE_ID.test(entry.name)) {
      throw new LegacyGallerySourceRetirementError(
        'A Gallery account directory has no stable identifier.'
      );
    }
    const path = join(galleryRoot, entry.name, GALLERY_PLUGIN_ID, GALLERY_DATABASE_NAME);
    try {
      const stats = await lstat(path);
      if (!stats.isFile() || stats.isSymbolicLink() || await realpath(path) !== path) {
        throw new LegacyGallerySourceRetirementError('A Gallery database path is unsafe.');
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT')) continue;
      throw error;
    }
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      const migrations = database.prepare(
        'SELECT name FROM _plugin_database_migrations ORDER BY name'
      ).all().map(({ name }) => String(name));
      if (canonicalJson(migrations) !== canonicalJson(EXPECTED_SCHEMA_010_MIGRATIONS)) {
        throw new LegacyGallerySourceRetirementError(
          'A Gallery store is not on the reviewed schema-010 epoch.'
        );
      }
    } finally {
      database.close();
    }
    stores.push({ accountId: entry.name, path });
  }
  if (stores.length === 0) {
    throw new LegacyGallerySourceRetirementError('No schema-010 Gallery stores were found.');
  }
  return stores;
}

function readAndVerifyTerminalProjection(
  database: DatabaseSync,
  batch: z.infer<typeof legacyBatchSchema>,
  actorIdentityId: string
): unknown {
  const row = database.prepare(
    'SELECT * FROM gallery_upload_batches WHERE id = ? AND scope_id = ?'
  ).get(batch.id, batch.scopeId) as Record<string, unknown> | undefined;
  if (!row || !TERMINAL_BATCH_STATUSES.has(String(row.status)) || row.status !== batch.status ||
      row.finalization_claim_id !== null || row.finalization_claimed_at !== null ||
      row.finalization_claim_expires_at !== null ||
      ['pending', 'dispatching'].includes(String(row.terminal_notification_status))) {
    throw new LegacyGallerySourceRetirementError(
      'The imported Gallery upload batch is absent, active, or divergent.'
    );
  }
  const expectedBatch = {
    id: batch.id,
    status: batch.status,
    scope_id: batch.scopeId,
    group_id: batch.groupId ?? null,
    group_wid: normalizeWid(batch.groupWid ?? batch.chatId),
    chat_id: normalizeWid(batch.groupWid ?? batch.chatId),
    collection_chat_id: normalizeWid(batch.groupWid ?? batch.chatId),
    actor_wid: normalizeWid(batch.actorWid),
    actor_identity_id: actorIdentityId,
    piwigo_linked_wid: batch.piwigoLinkedWid ? normalizeWid(batch.piwigoLinkedWid) : null,
    actor_label: batch.actorLabel,
    onde: batch.onde,
    quando: batch.quando,
    with_user_ids_json: JSON.stringify(uniqueNumbers(batch.withUserIds)),
    accepted_extensions_json: JSON.stringify(uniqueStrings(batch.acceptedExtensions)),
    max_file_bytes: batch.maxFileBytes,
    auto_finalize_minutes: batch.autoFinalizeMinutes,
    created_at: batch.createdAt,
    updated_at: batch.updatedAt,
    auto_finalize_at: batch.autoFinalizeAt,
    last_accepted_at: batch.lastAcceptedAt ?? null,
    deadline_generation: batch.deadlineGeneration ?? 1,
    version: batch.version ?? 1,
    finalization_claim_id: batch.finalizationClaimId ?? null,
    finalization_claimed_at: batch.finalizationClaimedAt ?? null,
    finalization_claim_expires_at: batch.finalizationClaimExpiresAt ?? null,
    album_label: batch.albumLabel ?? null,
    error: batch.error ?? null,
    source_kind: 'manual',
    source_ref: null,
    source_snapshot_json: null
  };
  const observedBatch = Object.fromEntries(Object.keys(expectedBatch).map((key) => [key, row[key]]));
  if (canonicalJson(observedBatch) !== canonicalJson(expectedBatch)) {
    throw new LegacyGallerySourceRetirementError(
      'The imported Gallery batch does not exactly project its legacy source.'
    );
  }
  const files = database.prepare(
    'SELECT * FROM gallery_upload_batch_files WHERE batch_id = ? ORDER BY message_id'
  ).all(batch.id) as Array<Record<string, unknown>>;
  const expectedFiles = batch.files.map((file) => {
    const acceptedAt = file.acceptedAt ?? batch.lastAcceptedAt ?? batch.createdAt;
    const uploadedAt = file.status === 'uploaded' ? (file.uploadedAt ?? acceptedAt) : null;
    return {
      batch_id: batch.id,
      media_id: file.mediaId,
      message_id: file.messageId,
      filename: file.filename,
      mime_type: file.mimeType,
      size_bytes: file.sizeBytes,
      status: file.status,
      image_id: file.imageId ?? null,
      url: file.url ?? null,
      accepted_at: acceptedAt,
      upload_attempt_id: file.status === 'uploaded'
        ? `legacy:${batch.id}:${file.messageId}` : null,
      upload_started_at: uploadedAt,
      uploaded_at: uploadedAt,
      upload_retry_count: 0,
      upload_next_retry_at: null,
      upload_last_error: null,
      failure_code: null,
      failed_at: null,
      cleanup_pending: 0,
      cleanup_completed_at: null
    };
  }).sort((left, right) => left.message_id.localeCompare(right.message_id));
  const observedFiles = files.map((file) => Object.fromEntries(
    Object.keys(expectedFiles[0] ?? {}).map((key) => [key, file[key]])
  ));
  if (canonicalJson(observedFiles) !== canonicalJson(expectedFiles)) {
    throw new LegacyGallerySourceRetirementError(
      'The imported Gallery files do not exactly project their legacy source.'
    );
  }
  const activeClaims = database.prepare(
    'SELECT COUNT(*) AS count FROM gallery_active_batch_identities WHERE batch_id = ?'
  ).get(batch.id) as { count?: number | bigint } | undefined;
  if (Number(activeClaims?.count ?? 0) !== 0) {
    throw new LegacyGallerySourceRetirementError(
      'The imported terminal Gallery batch still has an active identity claim.'
    );
  }
  return { batch: expectedBatch, files: expectedFiles };
}

async function verifyActorIdentityEnrichments(
  tx: Prisma.TransactionClient,
  records: readonly LegacyPluginDataRow[]
): Promise<ReadonlyMap<string, string>> {
  const verified = new Map<string, string>();
  for (const record of records) {
    const batch = legacyBatchSchema.parse(record.valueJson);
    if (batch.actorIdentityId) continue;
    const addresses = uniqueStrings([batch.actorWid, ...(batch.actorAliases ?? [])]);
    if (addresses.length === 0) {
      throw new LegacyGallerySourceRetirementError(
        'The legacy Gallery actor has no durable address evidence.'
      );
    }
    const candidates = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT DISTINCT identity.id
        FROM "WaIdentity" AS identity
        LEFT JOIN "WaIdentityAlias" AS alias ON alias."identityId" = identity.id
       WHERE lower(identity.wid) IN (${Prisma.join(addresses)})
          OR lower(alias.wid) IN (${Prisma.join(addresses)})
       ORDER BY identity.id
    `);
    if (candidates.length !== 1 || !STABLE_ID.test(candidates[0]!.id)) {
      throw new LegacyGallerySourceRetirementError(
        'The legacy Gallery actor address does not resolve to one stable WABP identity.'
      );
    }
    verified.set(record.id, candidates[0]!.id);
  }
  return verified;
}

function planDigest(state: InspectedLegacySource): string {
  return sha256(canonicalJson({
    schemaVersion: 1,
    operation: 'WABP_GALLERY_LEGACY_SOURCE_RETIREMENT',
    recordCount: 1,
    recordSetSha256: state.recordSetSha256,
    importReceiptSetSha256: state.importReceiptSetSha256,
    terminalProjectionSha256: state.terminalProjectionSha256,
    galleryStoreSetSha256: state.galleryStoreSetSha256
  }));
}

function normalizeWid(value: string): string {
  return value.trim().toLowerCase();
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

function uniqueNumbers(values: readonly number[]): number[] {
  return [...new Set(values.filter(Number.isInteger))];
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}
