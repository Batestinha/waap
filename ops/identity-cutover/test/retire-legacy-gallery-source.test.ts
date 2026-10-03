import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LegacyGallerySourceRetirementError,
  inspectExactLegacySource
} from '../src/retire-legacy-gallery-source.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

describe('legacy Gallery source retirement', () => {
  it('accepts one exact terminal SQLite projection and import receipt', async () => {
    const store = await galleryStoreFixture();

    expect(inspectExactLegacySource([legacyRecord()], [store])).toMatchObject({
      recordId: 'legacy-record-1',
      recordSetSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      importReceiptSetSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      terminalProjectionSha256: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
  });

  it('rejects a divergent imported projection', async () => {
    const store = await galleryStoreFixture();
    const database = new DatabaseSync(store.path);
    database.prepare(
      'UPDATE gallery_upload_batches SET album_label = ? WHERE id = ?'
    ).run('divergent', 'batch-1');
    database.close();

    expect(() => inspectExactLegacySource([legacyRecord()], [store]))
      .toThrow(/does not exactly project/u);
  });

  it('accepts an actor identity enrichment only after independent address resolution', async () => {
    const store = await galleryStoreFixture();
    const record = legacyRecord();
    const { actorIdentityId: _actorIdentityId, ...value } = record.valueJson;
    record.valueJson = value as ReturnType<typeof legacyBatch>;

    expect(() => inspectExactLegacySource([record], [store]))
      .toThrow(/identity enrichment is not independently verified/u);
    expect(inspectExactLegacySource(
      [record],
      [store],
      new Map([[record.id, 'identity-1']])
    )).toMatchObject({ recordId: record.id });
  });

  it('rejects nonterminal or ambiguous legacy prefixes', async () => {
    const store = await galleryStoreFixture();
    const nonterminal = legacyRecord();
    nonterminal.valueJson = { ...legacyBatch(), status: 'collecting' };
    expect(() => inspectExactLegacySource([nonterminal], [store]))
      .toThrow(/not terminal/u);
    expect(() => inspectExactLegacySource([
      legacyRecord(),
      { ...legacyRecord(), id: 'other', key: 'link-request:other' }
    ], [store])).toThrow(LegacyGallerySourceRetirementError);
  });
});

async function galleryStoreFixture(): Promise<{ accountId: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), 'legacy-gallery-source-'));
  temporaryDirectories.push(root);
  const path = join(root, 'gallery.sqlite');
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE gallery_legacy_imports (
      record_id TEXT PRIMARY KEY, record_key TEXT, scope_id TEXT, imported_at TEXT
    );
    INSERT INTO gallery_legacy_imports VALUES (
      'legacy-record-1', 'upload-batch:batch-1', 'scope-1', '2026-08-17T09:00:00.000Z'
    );
    CREATE TABLE gallery_upload_batches (
      id TEXT PRIMARY KEY, status TEXT, scope_id TEXT, group_id TEXT, group_wid TEXT,
      chat_id TEXT, collection_chat_id TEXT, actor_wid TEXT, actor_identity_id TEXT,
      piwigo_linked_wid TEXT, actor_label TEXT, onde TEXT, quando TEXT,
      with_user_ids_json TEXT, accepted_extensions_json TEXT, max_file_bytes INTEGER,
      auto_finalize_minutes INTEGER, created_at TEXT, updated_at TEXT, auto_finalize_at TEXT,
      last_accepted_at TEXT, deadline_generation INTEGER, version INTEGER,
      finalization_claim_id TEXT, finalization_claimed_at TEXT,
      finalization_claim_expires_at TEXT, album_label TEXT, error TEXT,
      source_kind TEXT, source_ref TEXT, source_snapshot_json TEXT,
      terminal_notification_status TEXT
    );
    INSERT INTO gallery_upload_batches VALUES (
      'batch-1', 'expired', 'scope-1', NULL, 'target@g.us', 'target@g.us',
      'target@g.us', 'actor@c.us', 'identity-1', 'actor@c.us', 'Actor', 'Sintra',
      '2026-08-17', '[4,19]', '["jpg"]', 1000000, 30,
      '2026-08-17T08:00:00.000Z', '2026-08-17T08:30:00.000Z',
      '2026-08-17T09:00:00.000Z', NULL, 1, 1, NULL, NULL, NULL, NULL, NULL,
      'manual', NULL, NULL, NULL
    );
    CREATE TABLE gallery_upload_batch_files (
      batch_id TEXT, media_id TEXT, message_id TEXT, filename TEXT, mime_type TEXT,
      size_bytes INTEGER, status TEXT, image_id INTEGER, url TEXT, accepted_at TEXT,
      upload_attempt_id TEXT, upload_started_at TEXT, uploaded_at TEXT,
      upload_retry_count INTEGER, upload_next_retry_at TEXT, upload_last_error TEXT,
      failure_code TEXT, failed_at TEXT, cleanup_pending INTEGER, cleanup_completed_at TEXT
    );
    CREATE TABLE gallery_active_batch_identities (batch_id TEXT);
  `);
  database.close();
  return { accountId: 'account-1', path };
}

function legacyRecord() {
  return {
    id: 'legacy-record-1',
    pluginId: 'official.piwigo-gallery',
    scopeId: 'scope-1',
    key: 'upload-batch:batch-1',
    valueJson: legacyBatch()
  };
}

function legacyBatch() {
  return {
    id: 'batch-1',
    status: 'expired',
    scopeId: 'scope-1',
    groupWid: 'target@g.us',
    chatId: 'target@g.us',
    actorWid: 'actor@c.us',
    actorIdentityId: 'identity-1',
    piwigoLinkedWid: 'actor@c.us',
    actorLabel: 'Actor',
    onde: 'Sintra',
    quando: '2026-08-17',
    withUserIds: [4, 19],
    acceptedExtensions: ['jpg'],
    maxFileBytes: 1000000,
    autoFinalizeMinutes: 30,
    files: [],
    createdAt: '2026-08-17T08:00:00.000Z',
    updatedAt: '2026-08-17T08:30:00.000Z',
    autoFinalizeAt: '2026-08-17T09:00:00.000Z'
  };
}
