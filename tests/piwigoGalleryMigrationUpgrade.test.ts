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
  PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL,
  piwigoGalleryDatabases
} from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';

const MIGRATIONS_001_TO_010 = [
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
const SCHEMA_010_DATABASES = piwigoGalleryDatabases.map((declaration) => ({
  name: declaration.name,
  engine: declaration.engine,
  scope: declaration.scope,
  migrations: declaration.migrations
}));

describe('Piwigo Gallery schema-011 subject cutover', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) registry.closeAll();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('refuses schema 011 while any removed link/OTP runtime state remains', async () => {
    const fixture = await schema010Fixture();
    fixture.database.run(
      `INSERT INTO gallery_link_requests (
        token_key, request_token, request_id, identity_id, whatsapp_jid,
        site_label, link_choice_count, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      'TOKEN', 'TOKEN', 'request-1', 'identity-1', '351910000000@c.us',
      'gallery.example', '2026-08-17T10:00:00.000Z', '2026-08-17T10:10:00.000Z'
    );
    fixture.registry.closeAll();

    await expect(migratePluginDatabases({
      ...fixture.options,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    })).rejects.toThrow(/active_or_legacy_runtime_rows/);

    const inspected = createPluginDatabaseRegistry(fixture.options);
    registries.push(inspected);
    const database = inspected.open(PIWIGO_GALLERY_DATABASE);
    expect(database.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '011_topomare_subject_cutover.sql'
    )).toBeUndefined();
    expect(database.get(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'gallery_link_requests'"
    )).toEqual({ name: 'gallery_link_requests' });
  });

  it('never applies schema 011 from normal runtime migration startup', async () => {
    const fixture = await schema010Fixture();
    fixture.registry.closeAll();

    await expect(migratePluginDatabases({
      ...fixture.options,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src')
    })).rejects.toThrow(/requires coordinated operator migration 011_topomare_subject_cutover\.sql/);

    const inspected = createPluginDatabaseRegistry(fixture.options);
    registries.push(inspected);
    expect(inspected.open(PIWIGO_GALLERY_DATABASE).get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '011_topomare_subject_cutover.sql'
    )).toBeUndefined();
  });

  it('upgrades only a quiescent schema-010 store and prevents terminal null-subject revival', async () => {
    const fixture = await schema010Fixture();
    insertTerminalSchema010Batch(fixture.database);
    fixture.registry.closeAll();

    await migratePluginDatabases({
      ...fixture.options,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    });
    const upgradedRegistry = createPluginDatabaseRegistry(fixture.options);
    registries.push(upgradedRegistry);
    const upgraded = upgradedRegistry.open(PIWIGO_GALLERY_DATABASE);

    expect(upgraded.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '011_topomare_subject_cutover.sql'
    )).toEqual({ name: '011_topomare_subject_cutover.sql' });
    expect(upgraded.all<{ name: string }>(
      `SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name IN (
          'gallery_link_requests',
          'gallery_link_request_scopes',
          'gallery_registration_otps',
          'gallery_legacy_imports'
        )`
    )).toEqual([]);
    expect(upgraded.all<{ name: string }>('PRAGMA table_info(gallery_upload_batches)')
      .map((column) => column.name)).toEqual(expect.arrayContaining([
      'topomare_user_id',
      'piwigo_user_id'
    ]));
    expect(() => upgraded.run(
      "UPDATE gallery_upload_batches SET status = 'collecting' WHERE id = ?",
      'terminal-schema-010'
    )).toThrow(/terminal gallery upload batches cannot be revived/);
  });

  it('preserves unselected pending files from a terminal announcement', async () => {
    const fixture = await schema010Fixture();
    fixture.database.run(
      `INSERT INTO gallery_album_announcements (
        id, dedupe_key, scope_id, album_name, site_label, user_display_name,
        observed_at, announce_at, status, announced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'announced', ?)`,
      'terminal-announcement', 'terminal-dedupe', 'scope-1', 'Album', 'gallery.example',
      'Gallery user', '2026-08-17T10:00:00.000Z', '2026-08-17T10:01:00.000Z',
      '2026-08-17T10:02:00.000Z'
    );
    fixture.database.run(
      `INSERT INTO gallery_album_announcement_files (
        announcement_id, position, image_id, filename, mime_type
      ) VALUES (?, 6, 112, 'unselected.jpg', 'image/jpeg')`,
      'terminal-announcement'
    );
    fixture.registry.closeAll();

    await expect(migratePluginDatabases({
      ...fixture.options,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    })).resolves.toBeUndefined();

    const upgradedRegistry = createPluginDatabaseRegistry(fixture.options);
    registries.push(upgradedRegistry);
    expect(upgradedRegistry.open(PIWIGO_GALLERY_DATABASE).get(
      `SELECT delivery_status FROM gallery_album_announcement_files
        WHERE announcement_id = ? AND position = 6`,
      'terminal-announcement'
    )).toEqual({ delivery_status: 'pending' });
  });

  it('enforces canonical lowercase UUID and positive Piwigo subject bindings in SQLite', async () => {
    const fixture = await schema010Fixture();
    fixture.registry.closeAll();
    await migratePluginDatabases({
      ...fixture.options,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    });
    const upgradedRegistry = createPluginDatabaseRegistry(fixture.options);
    registries.push(upgradedRegistry);
    const upgraded = upgradedRegistry.open(PIWIGO_GALLERY_DATABASE);

    expect(() => insertSubjectDraft(upgraded, '0198B63A-C716-7CED-A969-7E11F03A9085', 17))
      .toThrow(/canonical Topomare\/Piwigo subject binding/);
    expect(() => insertSubjectDraft(upgraded, '0198b63a-c716-7ced-a969-7e11f03a9085', 0))
      .toThrow(/canonical Topomare\/Piwigo subject binding/);
    expect(() => insertSubjectDraft(upgraded, '0198b63a-c716-7ced-a969-7e11f03a9085', 17))
      .not.toThrow();
  });

  async function schema010Fixture() {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-schema-010-'));
    const packageDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-package-010-'));
    roots.push(rootDir, packageDir);
    const migrationDir = path.join(packageDir, 'migrations', 'gallery');
    await mkdir(migrationDir, { recursive: true });
    for (const migration of MIGRATIONS_001_TO_010) {
      await copyFile(
        path.resolve('.cache/official-plugin-tests/piwigo-gallery/migrations/gallery', migration),
        path.join(migrationDir, migration)
      );
    }
    const options = {
      rootDir,
      whatsAppAccountId: 'account-upgrade',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: SCHEMA_010_DATABASES
    };
    await migratePluginDatabases({ ...options, packageDir });
    const registry = createPluginDatabaseRegistry(options);
    const database = registry.open(PIWIGO_GALLERY_DATABASE);
    return { options, registry, database };
  }
});

function insertTerminalSchema010Batch(database: ReturnType<PluginDatabaseRegistry['open']>): void {
  database.run(
    `INSERT INTO gallery_upload_batches (
      id, status, scope_id, group_id, group_wid, chat_id, collection_chat_id,
      actor_wid, actor_identity_id, piwigo_linked_wid, actor_label,
      onde, quando, with_user_ids_json, accepted_extensions_json,
      max_file_bytes, auto_finalize_minutes, created_at, updated_at,
      auto_finalize_at, last_accepted_at, deadline_generation, version,
      finalization_claim_id, finalization_claimed_at, finalization_claim_expires_at,
      album_label, error, source_kind, source_ref, source_snapshot_json,
      terminal_notification_text, terminal_notification_delivery_key,
      terminal_notification_status, terminal_notification_attempt_id,
      terminal_notification_started_at, terminal_notification_delivered_at
    ) VALUES (
      ?, 'failed', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '["jpg"]',
      1000000, 30, ?, ?, ?, NULL, 1, 1, NULL, NULL, NULL, NULL, ?,
      'manual', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    )`,
    'terminal-schema-010',
    'scope-1',
    'target@g.us',
    'target@g.us',
    'target@g.us',
    'actor@c.us',
    'identity-1',
    'actor@c.us',
    'Actor',
    'Sintra',
    '17-08-2026',
    '2026-08-17T10:00:00.000Z',
    '2026-08-17T10:00:00.000Z',
    '2026-08-17T10:30:00.000Z',
    'terminal before subject cutover'
  );
}

function insertSubjectDraft(
  database: ReturnType<PluginDatabaseRegistry['open']>,
  topomareUserId: string,
  piwigoUserId: number
): void {
  database.run(
    `INSERT INTO gallery_upload_drafts (
      flow_session_id, flow_type, scope_id, group_id, group_wid, chat_id,
      collection_chat_id, actor_wid, actor_identity_id, topomare_user_id,
      piwigo_user_id, actor_label, accepted_extensions_json, max_file_bytes,
      auto_finalize_minutes, created_at, updated_at, version
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, '["jpg"]', 1000000, 30, ?, ?, 1)`,
    `flow-${piwigoUserId}-${topomareUserId}`,
    'official.piwigo-gallery.upload.v1',
    'scope-1',
    'target@g.us',
    'target@g.us',
    'target@g.us',
    'actor@c.us',
    'identity-1',
    topomareUserId,
    piwigoUserId,
    'Actor',
    '2026-08-17T10:00:00.000Z',
    '2026-08-17T10:00:00.000Z'
  );
}
