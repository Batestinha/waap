import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '@topomare/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GallerySubjectCutoverError,
  applyGallerySubjectCutover,
  assertNoGallerySubjectCutoverBlockers,
  inspectGallerySqliteBlockers,
  preflightGallerySubjectCutover,
  resolveReviewedGalleryStores,
  reviewedBotQueueNames,
  verifyGallerySubjectCutoverStores,
  type GallerySubjectCutoverArtifacts,
  type GallerySubjectCutoverDependencies,
  type GallerySubjectCutoverPostgresState
} from '../src/gallery-subject-cutover.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

describe('coordinated Gallery subject cutover', () => {
  it('checks current and orphaned WABP runtime queues discovered in Redis', () => {
    expect(reviewedBotQueueNames(
      ['binding-current', 'binding/current'],
      [
        'bull:bot-jobs.binding-orphaned:meta',
        'bull:unrelated:meta',
        'bull:bot-jobs.binding-current:completed'
      ]
    )).toEqual([
      'bot-jobs.binding-current',
      'bot-jobs.binding-orphaned',
      'bot-jobs.binding.current'
    ]);
  });

  it('requires exact reviewed schema-010 receipts and double-checks every store before planning', async () => {
    const artifacts = cutoverArtifacts();
    const dependencies = stableDependencies(artifacts);

    const result = await preflightGallerySubjectCutover({
      artifacts,
      migrationSql: 'SELECT 1;',
      dependencies
    });

    expect(result.report).toMatchObject({
      mode: 'dry-run',
      status: 'ready',
      plan: {
        operation: 'WABP_GALLERY_SUBJECT_CUTOVER_011',
        storeCount: 0,
        runtimeBindingCount: 1
      },
      planSha256: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    expect(dependencies.readCurrentReceipts).toHaveBeenCalledTimes(2);
    expect(dependencies.readPostgresState).toHaveBeenCalledTimes(2);
    expect(dependencies.countBlockingRedisJobs).toHaveBeenNthCalledWith(1, ['binding-1']);
    expect(dependencies.inspectSqliteBlockers).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['active Gallery FlowSession', { activeGalleryFlowSessions: 1 }],
    ['active Gallery FlowPrompt', { activeGalleryFlowPrompts: 1 }],
    ['legacy Gallery PluginData', { legacyGalleryPluginDataRecords: 1 }],
    ['replayable Gallery Redis job', { blockingRedisJobs: 1 }],
    ['nonquiescent Gallery SQLite row', { sqliteCount: 1 }]
  ])('fails closed for an independent %s blocker', async (_label, patch) => {
    const postgres = postgresState({
      activeGalleryFlowSessions: 'activeGalleryFlowSessions' in patch
        ? patch.activeGalleryFlowSessions
        : 0,
      activeGalleryFlowPrompts: 'activeGalleryFlowPrompts' in patch
        ? patch.activeGalleryFlowPrompts
        : 0,
      legacyGalleryPluginDataRecords: 'legacyGalleryPluginDataRecords' in patch
        ? patch.legacyGalleryPluginDataRecords
        : 0
    });

    expect(() => assertNoGallerySubjectCutoverBlockers({
      postgres,
      blockingRedisJobs: 'blockingRedisJobs' in patch ? patch.blockingRedisJobs : 0,
      sqlite: [{
        accountId: 'account-1',
        category: 'test',
        count: 'sqliteCount' in patch ? patch.sqliteCount : 0
      }]
    })).toThrow(GallerySubjectCutoverError);
  });

  it('rehearses, rechecks the reviewed plan, and only then applies schema 011', async () => {
    const artifacts = cutoverArtifacts();
    const dependencies = stableDependencies(artifacts);
    const dryRun = await preflightGallerySubjectCutover({
      artifacts,
      migrationSql: 'SELECT 1;',
      dependencies
    });
    vi.mocked(dependencies.readCurrentReceipts).mockClear();

    const applied = await applyGallerySubjectCutover({
      artifacts,
      migrationSql: 'SELECT 1;',
      expectedPlanSha256: dryRun.report.planSha256,
      appliedAt: '2026-08-17T16:00:00.000Z',
      dependencies
    });

    expect(dependencies.rehearseMigration).toHaveBeenCalledWith('2026-08-17T16:00:00.000Z');
    expect(dependencies.applyMigration).toHaveBeenCalledWith('2026-08-17T16:00:00.000Z');
    expect(dependencies.readCurrentReceipts).toHaveBeenCalledTimes(4);
    expect(applied.report).toMatchObject({ mode: 'apply', status: 'applied' });
    expect(applied.report.planSha256).toBe(dryRun.report.planSha256);
  });

  it('does not rehearse or apply when the reviewed plan digest differs', async () => {
    const artifacts = cutoverArtifacts();
    const dependencies = stableDependencies(artifacts);

    await expect(applyGallerySubjectCutover({
      artifacts,
      migrationSql: 'SELECT 1;',
      expectedPlanSha256: '0'.repeat(64),
      appliedAt: '2026-08-17T16:00:00.000Z',
      dependencies
    })).rejects.toThrow(/plan digest changed/u);
    expect(dependencies.rehearseMigration).not.toHaveBeenCalled();
    expect(dependencies.applyMigration).not.toHaveBeenCalled();
  });
});

describe('Gallery schema-010 SQLite blocker inspection', () => {
  it.each([
    ['upload-drafts', "INSERT INTO gallery_upload_drafts DEFAULT VALUES"],
    ['active-upload-batches', "INSERT INTO gallery_upload_batches VALUES ('collecting', NULL, NULL, NULL, NULL)"],
    ['active-batch-identities', 'INSERT INTO gallery_active_batch_identities DEFAULT VALUES'],
    ['pending-upload-files', "INSERT INTO gallery_upload_batch_files VALUES ('staged', 0)"],
    ['link-requests', 'INSERT INTO gallery_link_requests DEFAULT VALUES'],
    ['registration-otps', 'INSERT INTO gallery_registration_otps DEFAULT VALUES'],
    ['pending-album-announcements',
      "INSERT INTO gallery_album_announcements VALUES ('announcement-1', 'pending', NULL, NULL)"],
    ['active-album-announcement-files',
      "INSERT INTO gallery_album_announcements VALUES ('announcement-1', 'announced', NULL, NULL); " +
      "INSERT INTO gallery_album_announcement_files VALUES ('announcement-1', 'dispatching')"]
  ])('detects the %s guard category independently', async (category, insertSql) => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-cutover-blocker-'));
    temporaryDirectories.push(root);
    const databasePath = join(root, 'gallery.sqlite');
    const db = new DatabaseSync(databasePath);
    db.exec(`
      CREATE TABLE gallery_upload_drafts (id TEXT);
      CREATE TABLE gallery_upload_batches (
        status TEXT, finalization_claim_id TEXT, finalization_claimed_at TEXT,
        finalization_claim_expires_at TEXT, terminal_notification_status TEXT
      );
      CREATE TABLE gallery_active_batch_identities (id TEXT);
      CREATE TABLE gallery_upload_batch_files (status TEXT, cleanup_pending INTEGER);
      CREATE TABLE gallery_link_requests (id TEXT);
      CREATE TABLE gallery_registration_otps (id TEXT);
      CREATE TABLE gallery_album_announcements (
        id TEXT PRIMARY KEY, status TEXT, claim_id TEXT, claim_expires_at TEXT
      );
      CREATE TABLE gallery_album_announcement_files (
        announcement_id TEXT, delivery_status TEXT
      );
      ${insertSql};
    `);
    db.close();

    const blockers = await inspectGallerySqliteBlockers([{ accountId: 'account-1', path: databasePath }]);

    expect(blockers.filter((entry) => entry.count > 0)).toEqual([{
      accountId: 'account-1',
      category,
      count: 1
    }]);
  });

  it('blocks pending files only while their parent announcement is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-cutover-announcement-'));
    temporaryDirectories.push(root);
    const databasePath = join(root, 'gallery.sqlite');
    const db = new DatabaseSync(databasePath);
    db.exec(`
      CREATE TABLE gallery_upload_drafts (id TEXT);
      CREATE TABLE gallery_upload_batches (
        status TEXT, finalization_claim_id TEXT, finalization_claimed_at TEXT,
        finalization_claim_expires_at TEXT, terminal_notification_status TEXT
      );
      CREATE TABLE gallery_active_batch_identities (id TEXT);
      CREATE TABLE gallery_upload_batch_files (status TEXT, cleanup_pending INTEGER);
      CREATE TABLE gallery_link_requests (id TEXT);
      CREATE TABLE gallery_registration_otps (id TEXT);
      CREATE TABLE gallery_album_announcements (
        id TEXT PRIMARY KEY, status TEXT, claim_id TEXT, claim_expires_at TEXT
      );
      CREATE TABLE gallery_album_announcement_files (
        announcement_id TEXT, delivery_status TEXT
      );
      INSERT INTO gallery_album_announcements VALUES ('terminal', 'announced', NULL, NULL);
      INSERT INTO gallery_album_announcements VALUES ('active', 'pending', NULL, NULL);
      INSERT INTO gallery_album_announcement_files VALUES ('terminal', 'pending');
      INSERT INTO gallery_album_announcement_files VALUES ('active', 'pending');
    `);
    db.close();

    const blockers = await inspectGallerySqliteBlockers([
      { accountId: 'account-1', path: databasePath }
    ]);

    expect(blockers.find(({ category }) => category === 'active-album-announcement-files'))
      .toMatchObject({ count: 1 });
  });

  it('permits unselected pending files after a terminal announcement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-cutover-announcement-'));
    temporaryDirectories.push(root);
    const databasePath = join(root, 'gallery.sqlite');
    const db = new DatabaseSync(databasePath);
    db.exec(`
      CREATE TABLE gallery_upload_drafts (id TEXT);
      CREATE TABLE gallery_upload_batches (
        status TEXT, finalization_claim_id TEXT, finalization_claimed_at TEXT,
        finalization_claim_expires_at TEXT, terminal_notification_status TEXT
      );
      CREATE TABLE gallery_active_batch_identities (id TEXT);
      CREATE TABLE gallery_upload_batch_files (status TEXT, cleanup_pending INTEGER);
      CREATE TABLE gallery_link_requests (id TEXT);
      CREATE TABLE gallery_registration_otps (id TEXT);
      CREATE TABLE gallery_album_announcements (
        id TEXT PRIMARY KEY, status TEXT, claim_id TEXT, claim_expires_at TEXT
      );
      CREATE TABLE gallery_album_announcement_files (
        announcement_id TEXT, delivery_status TEXT
      );
      INSERT INTO gallery_album_announcements VALUES ('terminal', 'announced', NULL, NULL);
      INSERT INTO gallery_album_announcement_files VALUES ('terminal', 'pending');
    `);
    db.close();

    const blockers = await inspectGallerySqliteBlockers([
      { accountId: 'account-1', path: databasePath }
    ]);

    expect(blockers.every(({ count }) => count === 0)).toBe(true);
  });
});

describe('reviewed Gallery store path confinement', () => {
  it('rejects an intermediate symbolic-link escape even when the final path is a regular file', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'gallery-cutover-path-'));
    temporaryDirectories.push(parent);
    const root = join(parent, 'root');
    const outside = join(parent, 'outside');
    await mkdir(root);
    await mkdir(join(outside, 'official.piwigo-gallery'), { recursive: true });
    await writeFile(join(outside, 'official.piwigo-gallery', 'gallery.sqlite'), 'not-a-database');
    await symlink(outside, join(root, 'account-1'));

    await expect(resolveReviewedGalleryStores(root, [{
      accountId: 'account-1',
      relativePath: 'account-1/official.piwigo-gallery/gallery.sqlite'
    }])).rejects.toThrow(/must not traverse symbolic links/u);
  });

  it('accepts one canonical regular store beneath the canonical root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-cutover-path-'));
    temporaryDirectories.push(root);
    const directory = join(root, 'account-1', 'official.piwigo-gallery');
    const databasePath = join(directory, 'gallery.sqlite');
    await mkdir(directory, { recursive: true });
    await writeFile(databasePath, 'not-a-database');

    await expect(resolveReviewedGalleryStores(root, [{
      accountId: 'account-1',
      relativePath: 'account-1/official.piwigo-gallery/gallery.sqlite'
    }])).resolves.toEqual([{ accountId: 'account-1', path: databasePath }]);
  });
});

describe('Gallery schema-011 post-apply verification', () => {
  it('accepts the complete subject projection and integrity-trigger set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-cutover-verify-'));
    temporaryDirectories.push(root);
    const databasePath = join(root, 'gallery.sqlite');
    createVerifiedSubjectCutoverStore(databasePath);

    expect(() => verifyGallerySubjectCutoverStores([
      { accountId: 'account-1', path: databasePath }
    ])).not.toThrow();
  });

  it('fails closed when a committed store is missing one integrity trigger', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-cutover-verify-'));
    temporaryDirectories.push(root);
    const databasePath = join(root, 'gallery.sqlite');
    createVerifiedSubjectCutoverStore(databasePath);
    const db = new DatabaseSync(databasePath);
    db.exec('DROP TRIGGER gallery_upload_batch_files_immutable_attempt;');
    db.close();

    expect(() => verifyGallerySubjectCutoverStores([
      { accountId: 'account-1', path: databasePath }
    ])).toThrow(/missing a schema-011 integrity trigger/u);
  });
});

function cutoverArtifacts(): GallerySubjectCutoverArtifacts {
  const postgresReceiptCanonicalPayload = canonicalJson({
    schemaVersion: 1,
    receiptType: 'WABP_POSTGRES_LOGICAL_SNAPSHOT',
    tables: []
  });
  const galleryReceiptCanonicalPayload = canonicalJson({
    schemaVersion: 1,
    receiptType: 'WABP_GALLERY_STORE_SET_LOGICAL_SNAPSHOT',
    stores: []
  });
  const captureEpochManifestCanonicalPayload = canonicalJson({
    captureEpochUuid: '0198b63a-c716-7ced-a969-7e11f03a9085',
    manifestType: 'TOPOMARE_COORDINATED_FREEZE',
    schemaVersion: 1,
    sourceReceipts: {
      keycloakRealmSnapshotSha256: '1'.repeat(64),
      piwigoDatabaseSnapshotSha256: '2'.repeat(64),
      wabpPostgresSnapshotSha256: sha256(postgresReceiptCanonicalPayload),
      wabpGalleryStoreSetSnapshotSha256: sha256(galleryReceiptCanonicalPayload)
    },
    writesFrozenAt: '2026-08-17T14:15:16.123Z'
  });
  return {
    captureEpochManifestCanonicalPayload,
    postgresReceiptCanonicalPayload,
    galleryReceiptCanonicalPayload
  };
}

function stableDependencies(
  artifacts: GallerySubjectCutoverArtifacts
): GallerySubjectCutoverDependencies {
  return {
    readCurrentReceipts: vi.fn(async () => ({
      postgresReceiptCanonicalPayload: artifacts.postgresReceiptCanonicalPayload,
      galleryReceiptCanonicalPayload: artifacts.galleryReceiptCanonicalPayload
    })),
    readPostgresState: vi.fn(async () => postgresState()),
    countBlockingRedisJobs: vi.fn(async () => 0),
    inspectSqliteBlockers: vi.fn(async () => []),
    rehearseMigration: vi.fn(async () => undefined),
    applyMigration: vi.fn(async () => undefined)
  };
}

function postgresState(
  patch: Partial<GallerySubjectCutoverPostgresState> = {}
): GallerySubjectCutoverPostgresState {
  return {
    activeGalleryFlowSessions: 0,
    activeGalleryFlowPrompts: 0,
    legacyGalleryPluginDataRecords: 0,
    runtimeBindingIds: ['binding-1'],
    ...patch
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function createVerifiedSubjectCutoverStore(databasePath: string): void {
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE _plugin_database_migrations (name TEXT NOT NULL, appliedAt TEXT NOT NULL);
    INSERT INTO _plugin_database_migrations VALUES (
      '011_topomare_subject_cutover.sql',
      '2026-08-17T16:00:00.000Z'
    );
    CREATE TABLE gallery_upload_drafts (
      id TEXT,
      topomare_user_id TEXT,
      piwigo_user_id INTEGER
    );
    CREATE TABLE gallery_upload_batches (
      id TEXT,
      topomare_user_id TEXT,
      piwigo_user_id INTEGER
    );
    CREATE TRIGGER gallery_upload_drafts_require_subject_insert
      BEFORE INSERT ON gallery_upload_drafts BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_drafts_immutable_subject
      BEFORE UPDATE ON gallery_upload_drafts BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_batches_require_subject_insert
      BEFORE INSERT ON gallery_upload_batches BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_batches_immutable_subject
      BEFORE UPDATE ON gallery_upload_batches BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_batches_no_terminal_revival
      BEFORE UPDATE ON gallery_upload_batches BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_active_batch_identities_require_live_subject
      BEFORE DELETE ON gallery_upload_batches BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_batch_files_require_v4_attempt_insert
      AFTER INSERT ON gallery_upload_drafts BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_batch_files_require_v4_attempt_update
      AFTER UPDATE ON gallery_upload_drafts BEGIN SELECT 1; END;
    CREATE TRIGGER gallery_upload_batch_files_immutable_attempt
      AFTER DELETE ON gallery_upload_drafts BEGIN SELECT 1; END;
  `);
  db.close();
}
