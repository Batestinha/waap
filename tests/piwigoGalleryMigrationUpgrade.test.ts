import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  PIWIGO_GALLERY_DATABASE,
  PIWIGO_GALLERY_PLUGIN_ID,
  piwigoGalleryDatabases
} from '../src/plugins/official/piwigo-gallery/manifest';
import {
  getAlbumAnnouncement,
  getBatch,
  getDraft,
  getLinkRequest,
  getRegistrationOtp
} from '../src/plugins/official/piwigo-gallery/store';

describe('Piwigo gallery SQLite migration upgrade', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) registry.closeAll();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('fails legacy active uploads closed while preserving unrelated announcement state', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-migration-upgrade-'));
    const v1PackageDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-v1-package-'));
    roots.push(rootDir, v1PackageDir);
    const v1MigrationDir = path.join(v1PackageDir, 'migrations', 'gallery');
    await mkdir(v1MigrationDir, { recursive: true });
    await copyFile(
      path.resolve('src/plugins/official/piwigo-gallery/migrations/gallery/001_init.sql'),
      path.join(v1MigrationDir, '001_init.sql')
    );
    const options = {
      rootDir,
      whatsAppAccountId: 'account-upgrade',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases
    };
    await migratePluginDatabases({ ...options, packageDir: v1PackageDir });
    const v1Registry = createPluginDatabaseRegistry(options);
    const v1 = v1Registry.open(PIWIGO_GALLERY_DATABASE);
    v1.run(
      `INSERT INTO gallery_upload_batches (
        id, status, scope_id, group_id, group_wid, chat_id, actor_wid,
        actor_aliases_json, actor_identity_id, piwigo_linked_wid, actor_label,
        onde, quando, with_user_ids_json, accepted_extensions_json,
        max_file_bytes, auto_finalize_minutes, created_at, updated_at,
        auto_finalize_at, last_accepted_at, deadline_generation, version,
        finalization_claim_id, finalization_claimed_at, finalization_claim_expires_at,
        album_label, error
      ) VALUES (?, 'finalizing', ?, NULL, ?, ?, ?, '[]', NULL, NULL, ?, ?, ?, '[]', '["jpg"]',
        1000000, 30, ?, ?, ?, NULL, 1, 1, ?, ?, ?, ?, NULL)`,
      'batch-v1',
      'scope-1',
      'target@g.us',
      'target@g.us',
      'actor@c.us',
      'Actor',
      'Sintra',
      '2026-08-03',
      '2026-08-03T10:00:00.000Z',
      '2026-08-03T10:01:00.000Z',
      '2026-08-03T10:30:00.000Z',
      'worker-v1',
      '2026-08-03T10:01:00.000Z',
      '2026-08-03T11:01:00.000Z',
      'Album'
    );
    v1.run(
      `INSERT INTO gallery_upload_drafts (
        flow_session_id, flow_type, scope_id, group_id, group_wid, chat_id,
        actor_wid, actor_aliases_json, actor_identity_id, piwigo_linked_wid,
        actor_label, accepted_extensions_json, max_file_bytes,
        auto_finalize_minutes, created_at, updated_at, version
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, '[]', NULL, NULL, ?, '["jpg"]',
        1000000, 30, ?, ?, 1)`,
      'flow-v1',
      'official.piwigo-gallery.upload.v1',
      'scope-1',
      'target@g.us',
      'target@g.us',
      'actor@c.us',
      'Actor',
      '2026-08-03T10:00:00.000Z',
      '2026-08-03T10:00:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_active_batch_actors (
        scope_id, chat_id, actor_wid, batch_id, created_at
      ) VALUES (?, ?, ?, ?, ?)`,
      'scope-1',
      'target@g.us',
      'actor@c.us',
      'batch-v1',
      '2026-08-03T10:00:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_upload_batch_files (
        batch_id, media_id, message_id, filename, mime_type, size_bytes, status,
        image_id, url, accepted_at, uploaded_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'staged', NULL, NULL, ?, NULL)`,
      'batch-v1', 'media-staged', 'message-staged', 'staged.jpg', 'image/jpeg', 100,
      '2026-08-03T10:00:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_upload_batch_files (
        batch_id, media_id, message_id, filename, mime_type, size_bytes, status,
        image_id, url, accepted_at, uploaded_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'uploaded', ?, ?, ?, NULL)`,
      'batch-v1', 'media-uploaded', 'message-uploaded', 'uploaded.jpg', 'image/jpeg', 200,
      42, 'https://gallery.example/42', '2026-08-03T10:00:30.000Z'
    );
    v1.run(
      `INSERT INTO gallery_album_announcements (
        id, dedupe_key, scope_id, album_id, album_name, site_label,
        user_display_name, observed_at, announce_at, status, error,
        announced_at, claim_id, claim_expires_at, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, 1)`,
      'announcement-v1', 'event-v1:album-1', 'scope-1', 'album-1', 'Album',
      'gallery.example', 'Actor', '2026-08-03T10:00:00.000Z', '2026-08-03T11:00:00.000Z',
      'announcement-worker-v1', '2026-08-03T12:00:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_album_announcement_files (
        announcement_id, position, image_id, file_id, download_token, filename, mime_type
      ) VALUES (?, 0, 42, NULL, NULL, ?, ?)`,
      'announcement-v1', 'uploaded.jpg', 'image/jpeg'
    );
    v1.run(
      `INSERT INTO gallery_album_announcements (
        id, dedupe_key, scope_id, album_id, album_name, site_label,
        user_display_name, observed_at, announce_at, status, error,
        announced_at, claim_id, claim_expires_at, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'announced', NULL, ?, NULL, NULL, 1)`,
      'announcement-terminal-v1', 'event-v1:album-terminal', 'scope-1', 'album-terminal',
      'Terminal album', 'gallery.example', 'Actor', '2026-08-02T10:00:00.000Z',
      '2026-08-02T11:00:00.000Z', '2026-08-02T11:01:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_album_announcement_files (
        announcement_id, position, image_id, file_id, download_token, filename, mime_type
      ) VALUES (?, 0, 41, NULL, NULL, ?, ?)`,
      'announcement-terminal-v1', 'terminal.jpg', 'image/jpeg'
    );
    v1.run(
      `INSERT INTO gallery_link_requests (
        token_key, request_token, request_id, phone, phone_digits, whatsapp_jid,
        site_label, link_choice_count, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      'LEGACYTOKEN',
      'LEGACYTOKEN',
      'legacy-request',
      '+351 910 000 000',
      '351910000000',
      '351910000000@c.us',
      'gallery.example',
      '2026-08-03T10:00:00.000Z',
      '2026-08-03T10:10:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_link_request_aliases (wid, token_key) VALUES (?, ?)`,
      '118000000000000@lid',
      'LEGACYTOKEN'
    );
    v1.run(
      `INSERT INTO gallery_registration_otps (
        request_id, wid, display_name, otp_hash, expires_at, attempts, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?)`,
      'legacy-otp',
      '351910000000@c.us',
      'Actor',
      'legacy-hash',
      '2026-08-03T10:10:00.000Z',
      '2026-08-03T10:00:00.000Z'
    );
    v1Registry.closeAll();

    await migratePluginDatabases({
      ...options,
      packageDir: path.resolve('src/plugins/official/piwigo-gallery')
    });
    const upgradedRegistry = createPluginDatabaseRegistry(options);
    registries.push(upgradedRegistry);
    const upgraded = upgradedRegistry.open(PIWIGO_GALLERY_DATABASE);

    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '002_delivery_durability.sql'
    )).toEqual({ name: '002_delivery_durability.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '003_upload_idempotency.sql'
    )).toEqual({ name: '003_upload_idempotency.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '004_announcement_recovery.sql'
    )).toEqual({ name: '004_announcement_recovery.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '005_collection_inbox.sql'
    )).toEqual({ name: '005_collection_inbox.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '006_album_sources.sql'
    )).toEqual({ name: '006_album_sources.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '007_file_failures.sql'
    )).toEqual({ name: '007_file_failures.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '008_canonical_active_batch_identity.sql'
    )).toEqual({ name: '008_canonical_active_batch_identity.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '009_canonical_link_request_identity.sql'
    )).toEqual({ name: '009_canonical_link_request_identity.sql' });
    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '010_announcement_file_sha256.sql'
    )).toEqual({ name: '010_announcement_file_sha256.sql' });
    expect(upgraded.get(
      `SELECT status, group_wid, chat_id, collection_chat_id, actor_identity_id,
              deadline_generation, version, error
         FROM gallery_upload_batches WHERE id = ?`,
      'batch-v1'
    )).toEqual({
      status: 'failed',
      group_wid: 'target@g.us',
      chat_id: 'target@g.us',
      collection_chat_id: 'target@g.us',
      actor_identity_id: null,
      deadline_generation: 2,
      version: 2,
      error: 'Upload batch invalidated while migrating active ownership to canonical identities; start a new upload.',
    });
    expect(() => getBatch(upgraded, 'scope-1', 'batch-v1'))
      .toThrow(/requires an authoritative actor identity ID/);
    expect(upgraded.get<{
      finalization_claim_id: string | null;
      finalization_claimed_at: string | null;
      finalization_claim_expires_at: string | null;
    }>(
      `SELECT finalization_claim_id, finalization_claimed_at, finalization_claim_expires_at
         FROM gallery_upload_batches
        WHERE id = ?`,
      'batch-v1'
    )).toEqual({
      finalization_claim_id: null,
      finalization_claimed_at: null,
      finalization_claim_expires_at: null
    });
    expect(getDraft(upgraded, 'scope-1', 'flow-v1')).toBeUndefined();
    expect(upgraded.all<{ name: string }>(
      'PRAGMA table_info(gallery_upload_drafts)'
    ).map((column) => column.name)).not.toContain('actor_aliases_json');
    expect(upgraded.all<{ name: string }>(
      'PRAGMA table_info(gallery_upload_batches)'
    ).map((column) => column.name)).not.toContain('actor_aliases_json');
    expect(upgraded.get(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'gallery_active_batch_actors'`
    )).toBeUndefined();
    expect(upgraded.all<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>('PRAGMA table_info(gallery_active_batch_identities)').map((column) => ({
      name: column.name,
      type: column.type,
      notnull: column.notnull,
      pk: column.pk
    }))).toEqual([
      { name: 'scope_id', type: 'TEXT', notnull: 1, pk: 1 },
      { name: 'collection_chat_id', type: 'TEXT', notnull: 1, pk: 2 },
      { name: 'actor_identity_id', type: 'TEXT', notnull: 1, pk: 3 },
      { name: 'batch_id', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'created_at', type: 'TEXT', notnull: 1, pk: 0 }
    ]);
    expect(upgraded.all<{ batch_id: string }>(
      'SELECT batch_id FROM gallery_active_batch_identities'
    )).toEqual([]);
    expect(getLinkRequest(upgraded, 'LEGACYTOKEN')).toBeUndefined();
    expect(upgraded.get(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'gallery_link_request_aliases'`
    )).toBeUndefined();
    expect(upgraded.all<{ name: string; notnull: number }>(
      'PRAGMA table_info(gallery_link_requests)'
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'identity_id', notnull: 1 }),
      expect.objectContaining({ name: 'whatsapp_jid', notnull: 1 })
    ]));
    expect(getRegistrationOtp(upgraded, 'legacy-otp')).toBeUndefined();
    expect(upgraded.all<{ name: string; notnull: number }>(
      'PRAGMA table_info(gallery_registration_otps)'
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'identity_id', notnull: 1 }),
      expect.objectContaining({ name: 'whatsapp_jid', notnull: 1 })
    ]));
    expect(upgraded.all<{ name: string }>(
      'PRAGMA table_info(gallery_registration_otps)'
    ).map((column) => column.name)).not.toContain('wid');
    expect(upgraded.all<{
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }>('PRAGMA foreign_key_list(gallery_active_batch_identities)')).toEqual([
      expect.objectContaining({
        table: 'gallery_upload_batches',
        from: 'batch_id',
        to: 'id',
        on_delete: 'CASCADE'
      })
    ]);
    expect(upgraded.all<{ name: string; unique: number }>(
      'PRAGMA index_list(gallery_active_batch_identities)'
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'gallery_active_batch_identities_batch_idx', unique: 0 }),
      expect.objectContaining({ name: 'gallery_active_private_batch_identity_idx', unique: 1 })
    ]));
    expect(upgraded.get<{ sql: string }>(
      `SELECT sql FROM sqlite_master
        WHERE type = 'index' AND name = 'gallery_active_private_batch_identity_idx'`
    )?.sql).toContain("WHERE collection_chat_id NOT LIKE '%@g.us'");
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).toMatchObject({
      status: 'failed',
      error: 'Album announcement media predates immutable SHA-256 capture.',
      downloadLastError: 'Album announcement media predates immutable SHA-256 capture.',
      downloadRetryCount: 0,
      files: [{ position: 0, imageId: 42, deliveryStatus: 'pending' }]
    });
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).not.toHaveProperty('claimId');
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).not.toHaveProperty('claimExpiresAt');
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).not.toHaveProperty('downloadNextRetryAt');
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).not.toHaveProperty(
      'announcementGroupWid'
    );
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-terminal-v1')).toMatchObject({
      status: 'announced',
      announcedAt: '2026-08-02T11:01:00.000Z',
      files: [{ position: 0, imageId: 41, deliveryStatus: 'pending' }]
    });
    expect(upgraded.all<{ name: string }>(
      'PRAGMA table_info(gallery_album_announcement_files)'
    ).map((column) => column.name)).toContain('sha256');
    expect(upgraded.all<{ announcement_id: string; sha256: string | null }>(
      'SELECT announcement_id, sha256 FROM gallery_album_announcement_files ORDER BY announcement_id'
    )).toEqual([
      { announcement_id: 'announcement-terminal-v1', sha256: null },
      { announcement_id: 'announcement-v1', sha256: null }
    ]);
    expect(upgraded.get<{
      upload_retry_count: number;
      upload_next_retry_at: string | null;
      upload_last_error: string | null;
      failure_code: string | null;
      failed_at: string | null;
    }>(
      `SELECT upload_retry_count, upload_next_retry_at, upload_last_error, failure_code, failed_at
         FROM gallery_upload_batch_files
        WHERE batch_id = ? AND message_id = ?`,
      'batch-v1',
      'message-staged'
    )).toEqual({
      upload_retry_count: 0,
      upload_next_retry_at: null,
      upload_last_error: null,
      failure_code: null,
      failed_at: null
    });
  });
});
