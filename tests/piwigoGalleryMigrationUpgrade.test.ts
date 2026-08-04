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
  getActiveBatchForActorWidsAcrossScopes,
  getAlbumAnnouncement,
  getBatch,
  getDraft
} from '../src/plugins/official/piwigo-gallery/store';

describe('Piwigo gallery SQLite migration upgrade', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) registry.closeAll();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('upgrades live v1 upload and announcement rows without losing their state', async () => {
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, 1)`,
      'announcement-v1', 'event-v1:album-1', 'scope-1', 'album-1', 'Album',
      'gallery.example', 'Actor', '2026-08-03T10:00:00.000Z', '2026-08-03T11:00:00.000Z'
    );
    v1.run(
      `INSERT INTO gallery_album_announcement_files (
        announcement_id, position, image_id, file_id, download_token, filename, mime_type
      ) VALUES (?, 0, 42, NULL, NULL, ?, ?)`,
      'announcement-v1', 'uploaded.jpg', 'image/jpeg'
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
    expect(getBatch(upgraded, 'scope-1', 'batch-v1')).toMatchObject({
      status: 'finalizing',
      albumSource: { kind: 'manual' },
      groupWid: 'target@g.us',
      chatId: 'target@g.us',
      collectionChatId: 'target@g.us',
      files: [
        expect.objectContaining({ messageId: 'message-staged', status: 'staged' }),
        expect.objectContaining({
          messageId: 'message-uploaded',
          status: 'uploaded',
          uploadAttemptId: 'legacy:batch-v1:message-uploaded',
          uploadStartedAt: '2026-08-03T10:00:30.000Z',
          uploadedAt: '2026-08-03T10:00:30.000Z'
        })
      ]
    });
    expect(getDraft(upgraded, 'scope-1', 'flow-v1')).toMatchObject({
      groupWid: 'target@g.us',
      chatId: 'target@g.us',
      collectionChatId: 'target@g.us'
    });
    expect(getActiveBatchForActorWidsAcrossScopes(upgraded, 'target@g.us', ['actor@c.us']))
      .toMatchObject({ id: 'batch-v1', scopeId: 'scope-1' });
    expect(upgraded.all<{ name: string }>('PRAGMA table_info(gallery_active_batch_actors)'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'collection_chat_id' })
      ]));
    expect(upgraded.all<{ name: string }>('PRAGMA table_info(gallery_active_batch_actors)'))
      .not.toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'chat_id' })
      ]));
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).toMatchObject({
      status: 'pending',
      downloadRetryCount: 0,
      files: [{ position: 0, imageId: 42, deliveryStatus: 'pending' }]
    });
    expect(getAlbumAnnouncement(upgraded, 'scope-1', 'announcement-v1')).not.toHaveProperty(
      'announcementGroupWid'
    );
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
