import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PrismaClient } from '@prisma/client';
import {
  CaptureEpochManifestV1Schema,
  WabpIdentitySourceSnapshotV1Schema,
  canonicalJson
} from '@topomare/contracts';
import {
  captureFrozenWabpSourceReceipts,
  computeFrozenWabpSourceReceipts,
  exportFrozenWabpSource
} from '../src/frozen-wabp-source-exporter.js';
import { createPiwigoJoinToken } from '../src/wabp-source-snapshot.js';
import {
  parseReceiptCliArguments,
  runReceiptCli
} from '../src/capture-frozen-wabp-receipts.js';
import {
  parseExportCliArguments,
  runExportCli
} from '../src/export-frozen-wabp-source.js';

const temporaryDirectories: string[] = [];
const accountId = 'account-alpha';
const identityId = 'identity-alpha';
const otherIdentityId = 'identity-beta';
const scopeId = 'scope-alpha';
const rawJid = '351000000001@c.us';
const legacyRawJid = '351000000001@s.whatsapp.net';
const rawLidJid = '987654321@lid';
const devicePhoneJid = '351000000001:7@c.us';
const deviceLegacyPhoneJid = '351000000001:8@s.whatsapp.net';
const deviceLidJid = '987654321:9@lid';
const reconciliationHmacKey = Buffer.alloc(32, 0x11);
const migrations = [
  '001_init.sql', '002_delivery_durability.sql', '003_upload_idempotency.sql',
  '004_announcement_recovery.sql', '005_collection_inbox.sql', '006_album_sources.sql',
  '007_file_failures.sql', '008_canonical_active_batch_identity.sql',
  '009_canonical_link_request_identity.sql', '010_announcement_file_sha256.sql'
];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

describe('concrete frozen WABP source exporter', () => {
  it('matches both logical receipts and emits stable-id-only central evidence', async () => {
    const galleryRoot = await galleryStore();
    const db = fakeDatabase([postgresRows(), postgresRows(), postgresRows()]);
    const receipts = await computeFrozenWabpSourceReceipts({ db, galleryRoot });
    const manifest = manifestFor(receipts);
    const manifestPayload = canonicalJson(manifest);
    const result = await exportFrozenWabpSource({
      db,
      galleryRoot,
      captureEpochManifestCanonicalPayload: manifestPayload,
      providerNamespace: 'wabp-production',
      reconciliationHmacKey
    });
    expect(result.postgresReceiptSha256).toBe(receipts.postgresReceiptSha256);
    expect(result.galleryReceiptSha256).toBe(receipts.galleryReceiptSha256);
    const evidence = JSON.parse(result.evidenceCanonicalPayload);
    expect(evidence.captureEpochSha256).toBe(sha256(manifestPayload));
    expect(evidence.identities).toEqual([{ identityId }]);
    expect(evidence.piwigoScopeAliases).toHaveLength(1);
    expect(result.evidenceCanonicalPayload).not.toContain(rawJid);
    expect(result.evidenceCanonicalPayload).not.toMatch(/displayName|phone|email/iu);
  });

  it('projects strict device evidence through exact bases and deduplicates aliases only inside one identity and scope', async () => {
    const galleryRoot = await galleryStore({
      actorWid: devicePhoneJid,
      linkedWid: rawJid
    });
    const rows = postgresRows();
    rows.identities[0]!.aliases = [
      { wid: legacyRawJid },
      { wid: rawLidJid },
      { wid: devicePhoneJid },
      { wid: deviceLegacyPhoneJid },
      { wid: deviceLidJid }
    ];
    const db = fakeDatabase([rows, rows, rows]);
    const receipts = await computeFrozenWabpSourceReceipts({ db, galleryRoot });
    const result = await exportFrozenWabpSource({
      db,
      galleryRoot,
      captureEpochManifestCanonicalPayload: canonicalJson(manifestFor(receipts)),
      providerNamespace: 'wabp-production',
      reconciliationHmacKey
    });
    const evidence = WabpIdentitySourceSnapshotV1Schema.parse(
      JSON.parse(result.evidenceCanonicalPayload)
    );
    expect(evidence.piwigoScopeAliases.map((alias) => alias.piwigoJoinToken)).toEqual([
      createPiwigoJoinToken(reconciliationHmacKey, {
        scopeId,
        wabpCanonicalJid: rawJid
      }),
      createPiwigoJoinToken(reconciliationHmacKey, {
        scopeId,
        wabpCanonicalJid: rawLidJid
      })
    ].sort());
    expect(result.evidenceCanonicalPayload).not.toContain(rawJid);
    expect(result.evidenceCanonicalPayload).not.toContain(rawLidJid);
    expect(result.evidenceCanonicalPayload).not.toContain(devicePhoneJid);

    const exactOnlyRows = postgresRows();
    exactOnlyRows.identities[0]!.aliases = [
      { wid: legacyRawJid },
      { wid: rawLidJid }
    ];
    const exactOnlyReceipts = await computeFrozenWabpSourceReceipts({
      db: fakeDatabase([exactOnlyRows]),
      galleryRoot
    });
    expect(receipts.postgresReceiptSha256).not.toBe(exactOnlyReceipts.postgresReceiptSha256);

    const changedGalleryRoot = await galleryStore({
      actorWid: '351000000001:77@c.us',
      linkedWid: rawJid
    });
    const changedGalleryReceipts = await computeFrozenWabpSourceReceipts({
      db: fakeDatabase([rows]),
      galleryRoot: changedGalleryRoot
    });
    expect(receipts.galleryReceiptSha256).not.toBe(changedGalleryReceipts.galleryReceiptSha256);
  });

  it('rejects device evidence without its exact same-server identity base and all non-v1 aliases', async () => {
    const galleryRoot = await galleryStore();
    for (const unsupportedAlias of [
      deviceLidJid,
      deviceLegacyPhoneJid,
      '351000000001:device@c.us',
      ` ${rawJid}`
    ]) {
      const rows = postgresRows();
      rows.identities[0]!.aliases = [{ wid: unsupportedAlias }];
      const receipts = await computeFrozenWabpSourceReceipts({
        db: fakeDatabase([rows]),
        galleryRoot
      });
      await expect(exportFrozenWabpSource({
        db: fakeDatabase([rows, rows]),
        galleryRoot,
        captureEpochManifestCanonicalPayload: canonicalJson(manifestFor(receipts)),
        providerNamespace: 'wabp-production',
        reconciliationHmacKey
      })).rejects.toThrow(/exact same-identity base/u);
    }
  });

  it('retains the generic cross-identity canonical-alias ambiguity failure', async () => {
    const galleryRoot = await galleryStore();
    const rows = postgresRows();
    rows.identities.push({ id: otherIdentityId, wid: legacyRawJid, aliases: [] });
    rows.accessRecords.push({
      identityId: otherIdentityId,
      scopeId,
      plane: 'GROUP_MEMBER',
      sourceKind: 'MANAGED_GROUP_MEMBER'
    });
    const receipts = await computeFrozenWabpSourceReceipts({
      db: fakeDatabase([rows]),
      galleryRoot
    });
    await expect(exportFrozenWabpSource({
      db: fakeDatabase([rows, rows]),
      galleryRoot,
      captureEpochManifestCanonicalPayload: canonicalJson(manifestFor(receipts)),
      providerNamespace: 'wabp-production',
      reconciliationHmacKey
    })).rejects.toMatchObject({ code: 'ALIAS_AMBIGUITY' });
  });

  it('fails closed when PostgreSQL drifts between its two complete passes', async () => {
    const galleryRoot = await galleryStore();
    const base = postgresRows();
    const changed = postgresRows();
    changed.identities[0]!.wid = '351000000002@c.us';
    const db = fakeDatabase([base, base, changed]);
    const receipts = await computeFrozenWabpSourceReceipts({ db, galleryRoot });
    await expect(exportFrozenWabpSource({
      db,
      galleryRoot,
      captureEpochManifestCanonicalPayload: canonicalJson(manifestFor(receipts)),
      providerNamespace: 'wabp-production',
      reconciliationHmacKey
    })).rejects.toThrow(/drifted/u);
  });

  it('fails closed when actual logical receipts differ from the private manifest', async () => {
    const galleryRoot = await galleryStore();
    const db = fakeDatabase([postgresRows(), postgresRows()]);
    const manifest = CaptureEpochManifestV1Schema.parse({
      ...manifestFor({
        postgresReceiptSha256: '0'.repeat(64),
        galleryReceiptSha256: '0'.repeat(64)
      })
    });
    await expect(exportFrozenWabpSource({
      db,
      galleryRoot,
      captureEpochManifestCanonicalPayload: canonicalJson(manifest),
      providerNamespace: 'wabp-production',
      reconciliationHmacKey
    })).rejects.toThrow(/receipts/u);
  });

  it('fails closed when receipt capture drifts or a store can be reached through a symlink', async () => {
    const galleryRoot = await galleryStore();
    const base = postgresRows();
    const changed = postgresRows();
    changed.identities[0]!.wid = '351000000002@c.us';
    await expect(captureFrozenWabpSourceReceipts({
      db: fakeDatabase([base, changed]),
      galleryRoot
    })).rejects.toThrow(/drifted/u);

    const linkedRoot = await privateDirectory();
    await symlink(join(galleryRoot, accountId), join(linkedRoot, accountId));
    await expect(computeFrozenWabpSourceReceipts({
      db: fakeDatabase([postgresRows()]),
      galleryRoot: linkedRoot
    })).rejects.toThrow(/unsafe/u);
  });
});

describe('frozen exporter CLI boundary', () => {
  const argumentsFor = (directory: string) => [
    '--capture-epoch-manifest', join(directory, 'manifest.json'),
    '--database-url-file', join(directory, 'database-url'),
    '--gallery-root', join(directory, 'gallery'),
    '--provider-namespace', 'wabp-production',
    '--wabp-join-key-file', join(directory, 'hmac-key'),
    '--evidence-output', join(directory, 'evidence.json'),
    '--postgres-receipt-output', join(directory, 'postgres-receipt.json'),
    '--gallery-receipt-output', join(directory, 'gallery-receipt.json')
  ];

  it('requires the actual manifest and has no raw digest fallback', () => {
    const args = argumentsFor('/secure');
    expect(parseExportCliArguments(args).captureEpochManifestPath)
      .toBe('/secure/manifest.json');
    expect(() => parseExportCliArguments([
      ...args, '--capture-epoch-sha256', '9'.repeat(64)
    ])).toThrow();
    expect(() => parseExportCliArguments(args.slice(2))).toThrow();
  });

  it('rejects a noncanonical private manifest before creating a database client', async () => {
    const directory = await privateDirectory();
    const args = argumentsFor(directory);
    await mkdir(join(directory, 'gallery'));
    await writeFile(join(directory, 'manifest.json'), '{\n  "schemaVersion": 1\n}\n', {
      mode: 0o600
    });
    await writeFile(join(directory, 'database-url'), 'postgresql://test@127.0.0.1/test', {
      mode: 0o600
    });
    await writeFile(join(directory, 'hmac-key'), '1'.repeat(64), { mode: 0o600 });
    let databaseCreations = 0;
    await expect(runExportCli(args, {
      createDb: () => {
        databaseCreations += 1;
        throw new Error('database must not be created');
      },
      writeStdout: () => undefined
    })).rejects.toThrow(/manifest/iu);
    expect(databaseCreations).toBe(0);
    await expect(stat(join(directory, 'evidence.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('freeze-receipt CLI boundary', () => {
  const argumentsFor = (directory: string) => [
    '--database-url-file', join(directory, 'database-url'),
    '--gallery-root', join(directory, 'gallery'),
    '--postgres-receipt-output', join(directory, 'postgres-receipt.json'),
    '--gallery-receipt-output', join(directory, 'gallery-receipt.json')
  ];

  it('requires explicit distinct inputs and outputs', () => {
    expect(parseReceiptCliArguments(argumentsFor('/secure'))).toMatchObject({
      galleryRoot: '/secure/gallery',
      databaseUrlFile: '/secure/database-url'
    });
    expect(() => parseReceiptCliArguments(argumentsFor('/secure').slice(2))).toThrow();
    expect(() => parseReceiptCliArguments([
      ...argumentsFor('/secure'), '--capture-epoch-sha256', '9'.repeat(64)
    ])).toThrow();
  });

  it('rejects an existing output before creating a database client or reading sources', async () => {
    const directory = await privateDirectory();
    const args = argumentsFor(directory);
    await writeFile(join(directory, 'database-url'), 'postgresql://test@127.0.0.1/test', {
      mode: 0o600
    });
    await writeFile(join(directory, 'postgres-receipt.json'), '{}', { mode: 0o600 });
    let databaseCreations = 0;
    await expect(runReceiptCli(args, {
      createDb: () => {
        databaseCreations += 1;
        throw new Error('database must not be created');
      },
      writeStdout: () => undefined
    })).rejects.toThrow();
    expect(databaseCreations).toBe(0);
  });
});

function postgresRows() {
  return {
    identities: [{
      id: identityId,
      wid: rawJid,
      aliases: [] as Array<{ wid: string }>
    }],
    accounts: [{ id: accountId, identityId }],
    scopes: [{
      id: scopeId,
      whatsAppAccountId: accountId,
      parentScopeId: null,
      kind: 'GLOBAL'
    }],
    subowners: [],
    roleAssignments: [],
    permissionOverrides: [],
    accessRecords: [] as Array<{
      identityId: string;
      scopeId: string | null;
      plane: string;
      sourceKind: string;
    }>,
    pluginIdentityConfigs: []
  };
}

function fakeDatabase(snapshots: ReturnType<typeof postgresRows>[]): PrismaClient {
  let pass = 0;
  return {
    $transaction: vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => {
      const rows = snapshots[Math.min(pass, snapshots.length - 1)]!;
      pass += 1;
      const delegate = <T>(value: T) => ({ findMany: vi.fn(async () => value) });
      return await operation({
        waIdentity: delegate(rows.identities),
        whatsAppAccount: delegate(rows.accounts),
        scope: delegate(rows.scopes),
        subowner: delegate(rows.subowners),
        roleAssignment: delegate(rows.roleAssignments),
        permissionOverride: delegate(rows.permissionOverrides),
        identityAccessRecord: delegate(rows.accessRecords),
        pluginIdentityConfig: delegate(rows.pluginIdentityConfigs)
      });
    })
  } as unknown as PrismaClient;
}

function manifestFor(receipts: {
  postgresReceiptSha256: string;
  galleryReceiptSha256: string;
}) {
  return CaptureEpochManifestV1Schema.parse({
    schemaVersion: 1,
    manifestType: 'TOPOMARE_COORDINATED_FREEZE',
    captureEpochUuid: '0198b63a-c716-7ced-a969-7e11f03a9085',
    writesFrozenAt: '2026-08-17T14:15:16.123Z',
    sourceReceipts: {
      keycloakRealmSnapshotSha256: '1'.repeat(64),
      piwigoDatabaseSnapshotSha256: '2'.repeat(64),
      wabpPostgresSnapshotSha256: receipts.postgresReceiptSha256,
      wabpGalleryStoreSetSnapshotSha256: receipts.galleryReceiptSha256
    }
  });
}

async function galleryStore(input: {
  actorWid?: string;
  linkedWid?: string | null;
} = {}): Promise<string> {
  const root = await privateDirectory();
  const pluginDirectory = join(root, accountId, 'official.piwigo-gallery');
  await mkdir(pluginDirectory, { recursive: true });
  const db = new DatabaseSync(join(pluginDirectory, 'gallery.sqlite'));
  try {
    db.exec(`
      CREATE TABLE _plugin_database_migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL);
      CREATE TABLE gallery_upload_batches (
        id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, actor_identity_id TEXT,
        actor_wid TEXT NOT NULL, piwigo_linked_wid TEXT
      );
      CREATE TABLE gallery_upload_drafts (
        flow_session_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL,
        actor_identity_id TEXT, actor_wid TEXT NOT NULL, piwigo_linked_wid TEXT
      );
      CREATE TABLE receipt_exactness (
        exact_integer INTEGER PRIMARY KEY, exact_blob BLOB NOT NULL
      );
    `);
    const migrationInsert = db.prepare(
      'INSERT INTO _plugin_database_migrations (name, appliedAt) VALUES (?, ?)'
    );
    for (const migration of migrations) migrationInsert.run(migration, '2026-08-17T00:00:00.000Z');
    db.prepare(
      `INSERT INTO gallery_upload_batches
       (id, scope_id, actor_identity_id, actor_wid, piwigo_linked_wid)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      'batch-one',
      scopeId,
      identityId,
      input.actorWid ?? rawJid,
      input.linkedWid === undefined ? rawJid : input.linkedWid
    );
    db.prepare(
      'INSERT INTO receipt_exactness (exact_integer, exact_blob) VALUES (?, ?)'
    ).run(9_007_199_254_740_993n, Buffer.from([0x00, 0xff]));
  } finally {
    db.close();
  }
  return root;
}

async function privateDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'wabp-frozen-export-'));
  temporaryDirectories.push(path);
  await chmod(path, 0o700);
  return path;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
