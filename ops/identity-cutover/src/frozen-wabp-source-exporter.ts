import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Prisma,
  type PrismaClient
} from '@prisma/client';
import {
  CaptureEpochManifestV1Schema,
  WabpIdentitySourceSnapshotV1Schema,
  canonicalJson
} from '@topomare/contracts';
import {
  canonicalizeWabpPrivateUserJidV1
} from './wabp-private-user-jid-canonicalizer.js';
import {
  exportWabpIdentitySourceSnapshot,
  type WabpIdentitySourceRows,
  type WabpPiwigoScopeBindingProvenance
} from './wabp-source-snapshot.js';

const GALLERY_PLUGIN_ID = 'official.piwigo-gallery';
const GALLERY_DATABASE_NAME = 'gallery.sqlite';
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/u;
const DEVICE_PHONE_JID = /^([0-9]{7,15}):[0-9]+@(c\.us|s\.whatsapp\.net)$/u;
const DEVICE_LID_JID = /^([0-9]{1,30}):[0-9]+@lid$/u;
const EXPECTED_GALLERY_MIGRATIONS = [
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

interface PostgresSnapshot {
  identities: Array<{ id: string; wid: string; aliases: Array<{ wid: string }> }>;
  accounts: Array<{ id: string; identityId: string | null }>;
  scopes: Array<{
    id: string;
    whatsAppAccountId: string;
    parentScopeId: string | null;
    kind: string;
  }>;
  subowners: Array<{ whatsAppAccountId: string; identityId: string; status: string }>;
  roleAssignments: Array<{
    identityId: string;
    scopeId: string;
    expiresAt: Date | null;
    revokedAt: Date | null;
    role: { name: string };
  }>;
  permissionOverrides: Array<{
    identityId: string;
    scopeId: string;
    effect: string;
    expiresAt: Date | null;
    permission: { action: string };
  }>;
  accessRecords: Array<{
    identityId: string;
    scopeId: string | null;
    plane: string;
    sourceKind: string;
  }>;
  pluginIdentityConfigs: Array<{
    whatsAppAccountId: string;
    identityId: string;
    scopeId: string | null;
    configJson: unknown;
  }>;
}

interface GalleryIdentityRow {
  accountId: string;
  sourceKey: string;
  scopeId: string;
  identityId: string;
  jidAliases: string[];
}

export interface WabpPostgresLogicalReceiptV1 {
  schemaVersion: 1;
  receiptType: 'WABP_POSTGRES_LOGICAL_SNAPSHOT';
  tables: Array<{ table: string; rowCount: number; rowsSha256: string }>;
}

export interface WabpGalleryStoreSetReceiptV1 {
  schemaVersion: 1;
  receiptType: 'WABP_GALLERY_STORE_SET_LOGICAL_SNAPSHOT';
  stores: Array<{
    accountId: string;
    relativePath: string;
    logicalStoreSha256: string;
  }>;
}

export interface FrozenWabpSourceExportResult {
  evidenceCanonicalPayload: string;
  evidenceSha256: string;
  postgresReceiptCanonicalPayload: string;
  postgresReceiptSha256: string;
  galleryReceiptCanonicalPayload: string;
  galleryReceiptSha256: string;
}

export class FrozenWabpSourceExportError extends Error {
  override readonly name = 'FrozenWabpSourceExportError';
}

export async function computeFrozenWabpSourceReceipts(input: {
  db: PrismaClient;
  galleryRoot: string;
}): Promise<{
  postgresReceiptCanonicalPayload: string;
  postgresReceiptSha256: string;
  galleryReceiptCanonicalPayload: string;
  galleryReceiptSha256: string;
}> {
  const postgres = postgresReceipt(await readPostgresSnapshot(input.db));
  const gallery = await readGalleryStoreSet(input.galleryRoot);
  return {
    postgresReceiptCanonicalPayload: postgres.payload,
    postgresReceiptSha256: postgres.sha256,
    galleryReceiptCanonicalPayload: gallery.receiptPayload,
    galleryReceiptSha256: gallery.receiptSha256
  };
}

export async function captureFrozenWabpSourceReceipts(input: {
  db: PrismaClient;
  galleryRoot: string;
}): Promise<{
  postgresReceiptCanonicalPayload: string;
  postgresReceiptSha256: string;
  galleryReceiptCanonicalPayload: string;
  galleryReceiptSha256: string;
}> {
  const first = await computeFrozenWabpSourceReceipts(input);
  const second = await computeFrozenWabpSourceReceipts(input);
  if (
    first.postgresReceiptSha256 !== second.postgresReceiptSha256 ||
    first.galleryReceiptSha256 !== second.galleryReceiptSha256
  ) {
    throw new FrozenWabpSourceExportError(
      'WABP source state drifted while its freeze receipts were captured.'
    );
  }
  return first;
}

export async function exportFrozenWabpSource(input: {
  db: PrismaClient;
  galleryRoot: string;
  captureEpochManifestCanonicalPayload: string;
  providerNamespace: string;
  reconciliationHmacKey: Uint8Array;
}): Promise<FrozenWabpSourceExportResult> {
  let manifestInput: unknown;
  try {
    manifestInput = JSON.parse(input.captureEpochManifestCanonicalPayload) as unknown;
  } catch {
    throw new FrozenWabpSourceExportError('The capture-epoch manifest is invalid.');
  }
  const manifest = CaptureEpochManifestV1Schema.parse(manifestInput);
  if (canonicalJson(manifest) !== input.captureEpochManifestCanonicalPayload) {
    throw new FrozenWabpSourceExportError('The capture-epoch manifest is not canonical.');
  }
  const captureEpochManifestSha256 = sha256(input.captureEpochManifestCanonicalPayload);
  const firstPostgres = await readPostgresSnapshot(input.db);
  const firstPostgresReceipt = postgresReceipt(firstPostgres);
  const firstGallery = await readGalleryStoreSet(input.galleryRoot);
  const secondPostgres = await readPostgresSnapshot(input.db);
  const secondPostgresReceipt = postgresReceipt(secondPostgres);
  const secondGallery = await readGalleryStoreSet(input.galleryRoot);

  if (
    firstPostgresReceipt.sha256 !== secondPostgresReceipt.sha256 ||
    firstGallery.receiptSha256 !== secondGallery.receiptSha256
  ) {
    throw new FrozenWabpSourceExportError(
      'WABP source state drifted during the coordinated-freeze export.'
    );
  }
  if (
    firstPostgresReceipt.sha256 !==
      manifest.sourceReceipts.wabpPostgresSnapshotSha256 ||
    firstGallery.receiptSha256 !==
      manifest.sourceReceipts.wabpGalleryStoreSetSnapshotSha256
  ) {
    throw new FrozenWabpSourceExportError(
      'WABP source receipts do not match the supplied capture-epoch manifest.'
    );
  }

  validateCrossStoreRelations(
    firstPostgres,
    firstGallery.receiptPayload,
    firstGallery.identityRows
  );
  const sourceRows = sourceRowsFromFrozenState(firstPostgres, firstGallery.identityRows);
  const evidence = await exportWabpIdentitySourceSnapshot({
    reader: { readFrozenIdentitySourceRows: async () => sourceRows },
    canonicalizeJid: canonicalizeWabpPrivateUserJidV1,
    reconciliationHmacKey: input.reconciliationHmacKey,
    captureEpochSha256: captureEpochManifestSha256,
    providerNamespace: input.providerNamespace
  });
  const parsedEvidence = WabpIdentitySourceSnapshotV1Schema.parse(evidence.snapshot);
  if (canonicalJson(parsedEvidence) !== evidence.canonicalPayload) {
    throw new FrozenWabpSourceExportError('WABP evidence is not canonical.');
  }
  return {
    evidenceCanonicalPayload: evidence.canonicalPayload,
    evidenceSha256: evidence.sourceDigestSha256,
    postgresReceiptCanonicalPayload: firstPostgresReceipt.payload,
    postgresReceiptSha256: firstPostgresReceipt.sha256,
    galleryReceiptCanonicalPayload: firstGallery.receiptPayload,
    galleryReceiptSha256: firstGallery.receiptSha256
  };
}

async function readPostgresSnapshot(db: PrismaClient): Promise<PostgresSnapshot> {
  return await db.$transaction(async (tx) => {
    const [
      identities,
      accounts,
      scopes,
      subowners,
      roleAssignments,
      permissionOverrides,
      accessRecords,
      pluginIdentityConfigs
    ] = await Promise.all([
      tx.waIdentity.findMany({
        select: { id: true, wid: true, aliases: { select: { wid: true }, orderBy: { wid: 'asc' } } },
        orderBy: { id: 'asc' }
      }),
      tx.whatsAppAccount.findMany({
        select: { id: true, identityId: true },
        orderBy: { id: 'asc' }
      }),
      tx.botProfile.findMany({
        select: { id: true, whatsAppAccountId: true, parentScopeId: true, kind: true },
        orderBy: { id: 'asc' }
      }),
      tx.subowner.findMany({
        select: { whatsAppAccountId: true, identityId: true, status: true },
        orderBy: [{ whatsAppAccountId: 'asc' }, { identityId: 'asc' }]
      }),
      tx.roleAssignment.findMany({
        select: {
          identityId: true,
          scopeId: true,
          expiresAt: true,
          revokedAt: true,
          role: { select: { name: true } }
        },
        orderBy: [{ identityId: 'asc' }, { scopeId: 'asc' }, { roleId: 'asc' }]
      }),
      tx.permissionOverride.findMany({
        select: {
          identityId: true,
          scopeId: true,
          effect: true,
          expiresAt: true,
          permission: { select: { action: true } }
        },
        orderBy: [{ identityId: 'asc' }, { scopeId: 'asc' }, { permissionId: 'asc' }]
      }),
      tx.identityAccessRecord.findMany({
        where: { active: true },
        select: { identityId: true, scopeId: true, plane: true, sourceKind: true },
        orderBy: [{ identityId: 'asc' }, { scopeId: 'asc' }, { id: 'asc' }]
      }),
      tx.pluginIdentityConfig.findMany({
        where: { pluginId: GALLERY_PLUGIN_ID },
        select: {
          whatsAppAccountId: true,
          identityId: true,
          botProfileId: true,
          configJson: true
        },
        orderBy: [{ whatsAppAccountId: 'asc' }, { identityId: 'asc' }, { id: 'asc' }]
      }).then((rows) => rows.map(({ botProfileId, ...row }) => ({ ...row, scopeId: botProfileId })))
    ]);
    return {
      identities,
      accounts,
      scopes,
      subowners,
      roleAssignments,
      permissionOverrides,
      accessRecords,
      pluginIdentityConfigs
    };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    maxWait: 10_000,
    timeout: 60_000
  });
}

function postgresReceipt(snapshot: PostgresSnapshot): {
  payload: string;
  sha256: string;
} {
  const tableEntries = Object.entries(snapshot).map(([table, rows]) => ({
    table,
    rowCount: rows.length,
    rowsSha256: sha256(canonicalJson(rows))
  })).sort((left, right) => left.table.localeCompare(right.table));
  const receipt: WabpPostgresLogicalReceiptV1 = {
    schemaVersion: 1,
    receiptType: 'WABP_POSTGRES_LOGICAL_SNAPSHOT',
    tables: tableEntries
  };
  const payload = canonicalJson(receipt);
  return { payload, sha256: sha256(payload) };
}

async function readGalleryStoreSet(galleryRoot: string): Promise<{
  receiptPayload: string;
  receiptSha256: string;
  identityRows: GalleryIdentityRow[];
}> {
  if (!isAbsolute(galleryRoot) || resolve(galleryRoot) !== galleryRoot) {
    throw new FrozenWabpSourceExportError('The gallery database root must be absolute.');
  }
  const rootStats = await lstat(galleryRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new FrozenWabpSourceExportError('The gallery database root is invalid.');
  }
  const accountEntries = (await readdir(galleryRoot, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const stores: WabpGalleryStoreSetReceiptV1['stores'] = [];
  const identityRows: GalleryIdentityRow[] = [];
  for (const entry of accountEntries) {
    const accountDirectory = join(galleryRoot, entry.name);
    const accountStats = await lstat(accountDirectory);
    if (accountStats.isSymbolicLink()) {
      throw new FrozenWabpSourceExportError('A gallery account directory is unsafe.');
    }
    if (!accountStats.isDirectory()) continue;
    if (!STABLE_ID.test(entry.name)) {
      throw new FrozenWabpSourceExportError('A gallery account directory has no stable id.');
    }
    const pluginDirectory = join(galleryRoot, entry.name, GALLERY_PLUGIN_ID);
    const databasePath = join(pluginDirectory, GALLERY_DATABASE_NAME);
    let stats;
    try {
      const pluginStats = await lstat(pluginDirectory);
      stats = await lstat(databasePath);
      if (!pluginStats.isDirectory() || pluginStats.isSymbolicLink()) {
        throw new FrozenWabpSourceExportError('A gallery plugin directory is unsafe.');
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT')) continue;
      throw error;
    }
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new FrozenWabpSourceExportError('A gallery database path is unsafe.');
    }
    const store = readGalleryStore(entry.name, databasePath);
    stores.push({
      accountId: entry.name,
      relativePath: relative(galleryRoot, databasePath).split(sep).join('/'),
      logicalStoreSha256: store.logicalStoreSha256
    });
    identityRows.push(...store.identityRows);
  }
  const receipt: WabpGalleryStoreSetReceiptV1 = {
    schemaVersion: 1,
    receiptType: 'WABP_GALLERY_STORE_SET_LOGICAL_SNAPSHOT',
    stores
  };
  const receiptPayload = canonicalJson(receipt);
  return {
    receiptPayload,
    receiptSha256: sha256(receiptPayload),
    identityRows: identityRows.sort((left, right) =>
      left.accountId.localeCompare(right.accountId) ||
      left.sourceKey.localeCompare(right.sourceKey)
    )
  };
}

function readGalleryStore(accountId: string, databasePath: string): {
  logicalStoreSha256: string;
  identityRows: GalleryIdentityRow[];
} {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; BEGIN;');
    const migrations = db.prepare(
      'SELECT name FROM _plugin_database_migrations ORDER BY name ASC'
    ).all().map((row) => String(row.name));
    if (canonicalJson(migrations) !== canonicalJson(EXPECTED_GALLERY_MIGRATIONS)) {
      throw new FrozenWabpSourceExportError('A gallery store has an unexpected schema epoch.');
    }
    const tableNames = db.prepare(
      `SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
        ORDER BY name ASC`
    ).all().map((row) => String(row.name));
    const tables = tableNames.map((table) => logicalTableReceipt(db, table));
    const identityRows = galleryIdentityRows(db, accountId);
    db.exec('COMMIT;');
    return { logicalStoreSha256: sha256(canonicalJson({ tables })), identityRows };
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* read-only cleanup */ }
    throw error;
  } finally {
    db.close();
  }
}

function logicalTableReceipt(
  db: DatabaseSync,
  table: string
): { table: string; columns: string[]; rowCount: number; rowsSha256: string } {
  const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all()
    .map((row) => String(row.name));
  if (columns.length === 0) {
    throw new FrozenWabpSourceExportError('A gallery store contains an invalid table.');
  }
  const projection = columns.map(quoteIdentifier).join(', ');
  const rowStatement = db.prepare(
    `SELECT ${projection} FROM ${quoteIdentifier(table)} ORDER BY ${projection}`
  );
  rowStatement.setReadBigInts(true);
  const rows = rowStatement.all().map(normalizeSqliteRow);
  return { table, columns, rowCount: rows.length, rowsSha256: sha256(canonicalJson(rows)) };
}

function galleryIdentityRows(db: DatabaseSync, accountId: string): GalleryIdentityRow[] {
  const rows = [
    ...db.prepare(
      `SELECT 'batch:' || id AS source_key, scope_id, actor_identity_id AS identity_id,
              actor_wid, piwigo_linked_wid
         FROM gallery_upload_batches
        WHERE actor_identity_id IS NOT NULL
        ORDER BY id ASC`
    ).all(),
    ...db.prepare(
      `SELECT 'draft:' || flow_session_id AS source_key, scope_id,
              actor_identity_id AS identity_id, actor_wid, piwigo_linked_wid
         FROM gallery_upload_drafts
        WHERE actor_identity_id IS NOT NULL
        ORDER BY flow_session_id ASC`
    ).all()
  ];
  return rows.map((row) => ({
    accountId,
    sourceKey: String(row.source_key),
    scopeId: String(row.scope_id),
    identityId: String(row.identity_id),
    jidAliases: [...new Set([row.actor_wid, row.piwigo_linked_wid]
      .filter((value): value is string => typeof value === 'string' && value.length > 0))]
      .sort((left, right) => left.localeCompare(right))
  }));
}

function sourceRowsFromFrozenState(
  postgres: PostgresSnapshot,
  galleryRows: readonly GalleryIdentityRow[]
): WabpIdentitySourceRows {
  const identityAliases = new Map(postgres.identities.map((identity) => [
    identity.id,
    [...new Set([identity.wid, ...identity.aliases.map((alias) => alias.wid)])]
      .sort((left, right) => left.localeCompare(right))
  ]));
  const scopesByAccount = new Map<string, string[]>();
  for (const scope of postgres.scopes) {
    const values = scopesByAccount.get(scope.whatsAppAccountId) ?? [];
    values.push(scope.id);
    scopesByAccount.set(scope.whatsAppAccountId, values);
  }
  const bindings = new Map<string, {
    identityId: string;
    scopeId: string;
    jidAliases: Set<string>;
    provenance: Map<string, WabpPiwigoScopeBindingProvenance>;
  }>();
  const addBinding = (
    identityId: string,
    scopeId: string,
    aliases: readonly string[],
    provenance: WabpPiwigoScopeBindingProvenance
  ): void => {
    const key = `${identityId}\u0000${scopeId}`;
    const binding = bindings.get(key) ?? {
      identityId,
      scopeId,
      jidAliases: new Set<string>(),
      provenance: new Map<string, WabpPiwigoScopeBindingProvenance>()
    };
    for (const alias of aliases) binding.jidAliases.add(alias);
    binding.provenance.set(canonicalJson(provenance), provenance);
    bindings.set(key, binding);
  };
  for (const account of postgres.accounts) {
    if (!account.identityId) continue;
    for (const scopeId of scopesByAccount.get(account.id) ?? []) {
      addBinding(account.identityId, scopeId, identityAliases.get(account.identityId) ?? [], {
        kind: 'ACTIVE_IDENTITY_ACCESS_RECORD', plane: 'BOT_ADMIN', sourceKind: 'OWNER'
      });
    }
  }
  for (const subowner of postgres.subowners) {
    if (subowner.status !== 'ACTIVE') continue;
    for (const scopeId of scopesByAccount.get(subowner.whatsAppAccountId) ?? []) {
      addBinding(subowner.identityId, scopeId, identityAliases.get(subowner.identityId) ?? [], {
        kind: 'ACTIVE_IDENTITY_ACCESS_RECORD', plane: 'BOT_ADMIN', sourceKind: 'SUBOWNER'
      });
    }
  }
  for (const access of postgres.accessRecords) {
    if (!access.scopeId) continue;
    addBinding(access.identityId, access.scopeId, identityAliases.get(access.identityId) ?? [], {
      kind: 'ACTIVE_IDENTITY_ACCESS_RECORD',
      plane: access.plane as 'BOT_ADMIN' | 'GROUP_ADMIN' | 'GROUP_MEMBER',
      sourceKind: access.sourceKind as WabpPiwigoScopeBindingProvenance & string
    } as WabpPiwigoScopeBindingProvenance);
  }
  for (const config of postgres.pluginIdentityConfigs) {
    const scopeIds = config.scopeId === null
      ? scopesByAccount.get(config.whatsAppAccountId) ?? []
      : [config.scopeId];
    for (const scopeId of scopeIds) {
      addBinding(config.identityId, scopeId, identityAliases.get(config.identityId) ?? [], {
        kind: 'PIWIGO_GALLERY_IDENTITY_CONFIG'
      });
    }
  }
  for (const gallery of galleryRows) {
    addBinding(gallery.identityId, gallery.scopeId, gallery.jidAliases, {
      kind: 'PIWIGO_GALLERY_UPLOAD'
    });
  }
  return {
    identities: postgres.identities.map((identity) => ({ identityId: identity.id })),
    scopes: postgres.scopes.map((scope) => ({
      scopeId: scope.id,
      parentScopeId: scope.parentScopeId,
      kind: scope.kind as WabpIdentitySourceRows['scopes'][number]['kind'],
      accountId: scope.whatsAppAccountId
    })),
    accountOwners: postgres.accounts
      .filter((account): account is { id: string; identityId: string } => account.identityId !== null)
      .map((account) => ({ accountId: account.id, identityId: account.identityId })),
    subowners: postgres.subowners.map((row) => ({
      accountId: row.whatsAppAccountId,
      identityId: row.identityId,
      status: row.status as 'ACTIVE' | 'REVOKED'
    })),
    roleAssignments: postgres.roleAssignments.map((row) => ({
      identityId: row.identityId,
      scopeId: row.scopeId,
      roleKey: row.role.name,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt
    })),
    permissionOverrides: postgres.permissionOverrides.map((row) => ({
      identityId: row.identityId,
      scopeId: row.scopeId,
      permissionKey: row.permission.action,
      effect: row.effect as 'ALLOW' | 'DENY',
      expiresAt: row.expiresAt
    })),
    piwigoScopeBindings: [...bindings.values()].map((binding) => ({
      identityId: binding.identityId,
      scopeId: binding.scopeId,
      jidAliases: canonicalMigrationAliases(
        binding.jidAliases,
        identityAliases.get(binding.identityId) ?? []
      ),
      provenance: [...binding.provenance.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([, value]) => value)
    }))
  };
}

/**
 * Convert one already-correlated identity/scope binding into the exact v1 join
 * aliases. Raw PostgreSQL aliases and raw Gallery rows remain committed by the
 * two logical source receipts; this projection only controls which values may
 * enter the cross-service HMAC join.
 *
 * Multi-device transport addresses are not v1 join identities. They are
 * accepted as redundant source evidence only when their exact, same-server
 * base address is independently persisted on the same WaIdentity. Exact v1
 * aliases that collapse (notably c.us and s.whatsapp.net) are deduplicated only
 * inside this one stable identity/scope pair. The generic snapshot builder
 * still detects ambiguity between different identities.
 */
function canonicalMigrationAliases(
  bindingAliases: ReadonlySet<string>,
  persistedIdentityAliases: readonly string[]
): string[] {
  const persisted = new Set(persistedIdentityAliases);
  const canonicalAliases = new Set<string>();

  for (const rawAlias of [...bindingAliases].sort((left, right) => left.localeCompare(right))) {
    let joinAlias = rawAlias;
    try {
      joinAlias = canonicalizeWabpPrivateUserJidV1(rawAlias);
    } catch {
      const baseAlias = strictDeviceBaseAlias(rawAlias);
      if (baseAlias === null || !persisted.has(baseAlias)) {
        throw new FrozenWabpSourceExportError(
          'A Piwigo-relevant WABP alias is not canonical v1 evidence or a strict device alias with an exact same-identity base.'
        );
      }
      joinAlias = baseAlias;
    }
    canonicalAliases.add(canonicalizeWabpPrivateUserJidV1(joinAlias));
  }

  return [...canonicalAliases].sort((left, right) => left.localeCompare(right));
}

function strictDeviceBaseAlias(value: string): string | null {
  const phone = DEVICE_PHONE_JID.exec(value);
  if (phone !== null) return `${phone[1]}@${phone[2]}`;
  const lid = DEVICE_LID_JID.exec(value);
  return lid === null ? null : `${lid[1]}@lid`;
}

function validateCrossStoreRelations(
  postgres: PostgresSnapshot,
  galleryReceiptPayload: string,
  galleryRows: readonly GalleryIdentityRow[]
): void {
  const accountIds = new Set(postgres.accounts.map((account) => account.id));
  const scopeAccounts = new Map(postgres.scopes.map((scope) => [
    scope.id,
    scope.whatsAppAccountId
  ]));
  const receipt = JSON.parse(galleryReceiptPayload) as WabpGalleryStoreSetReceiptV1;
  for (const store of receipt.stores) {
    if (!accountIds.has(store.accountId)) {
      throw new FrozenWabpSourceExportError(
        'A gallery store does not belong to the frozen WABP account set.'
      );
    }
  }
  for (const row of galleryRows) {
    if (scopeAccounts.get(row.scopeId) !== row.accountId) {
      throw new FrozenWabpSourceExportError(
        'A gallery identity row crosses its frozen WABP account boundary.'
      );
    }
  }
}

function normalizeSqliteRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key,
    typeof value === 'bigint'
      ? { type: 'INTEGER', value: value.toString() }
      : value instanceof Uint8Array
        ? { type: 'BLOB', sha256: createHash('sha256').update(value).digest('hex') }
        : value
  ]));
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error as { code?: unknown }).code === code;
}
