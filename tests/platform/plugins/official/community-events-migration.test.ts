import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../src/plugins/official/community-events/manifest';
import {
  eventsDatabase,
  getEvent,
  insertEvent,
  type EventGroupLifecycleStatus,
  type EventStatus,
  type StoredEventRecord
} from '../../../../src/plugins/official/community-events/store';

describe('official.community-events event-record migrations', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('migrates pre-010 event state combinations to the canonical model', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-migration-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('src/plugins/official/community-events')
    };
    await migratePluginDatabases(migrationOptions);

    const registry = createPluginDatabaseRegistry(migrationOptions);
    const db = eventsDatabase(registry);
    insertMigrationFixture(db, 'cleaned', 'active', 'cleaned', 'stale cleanup error');
    insertMigrationFixture(db, 'open', 'active', 'poll_open');
    insertMigrationFixture(db, 'cleanup-failed', 'active', 'cleanup_failed', 'retry me');
    insertMigrationFixture(db, 'cancelled', 'cancelled', 'poll_closed');
    insertMigrationFixture(db, 'failed', 'failed', 'none', 'unrecoverable');
    db.run(
      `UPDATE event_records
          SET event_status = 'scheduled'
        WHERE id IN ('cleaned', 'open', 'cleanup-failed')`
    );
    db.run(
      `DELETE FROM _plugin_database_migrations
        WHERE name = '010_canonical_event_status.sql'`
    );
    registry.closeAll();

    await migratePluginDatabases(migrationOptions);

    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);
    expect(getEvent(migratedDb, 'cleaned')).toMatchObject({
      eventStatus: 'completed',
      groupLifecycleStatus: 'cleaned'
    });
    expect(getEvent(migratedDb, 'cleaned')?.error).toBeUndefined();
    expect(getEvent(migratedDb, 'open')).toMatchObject({
      eventStatus: 'active',
      groupLifecycleStatus: 'poll_open'
    });
    expect(getEvent(migratedDb, 'cleanup-failed')).toMatchObject({
      eventStatus: 'active',
      groupLifecycleStatus: 'cleanup_failed',
      error: 'retry me'
    });
    expect(getEvent(migratedDb, 'cancelled')).toMatchObject({
      eventStatus: 'cancelled',
      groupLifecycleStatus: 'poll_closed'
    });
    expect(getEvent(migratedDb, 'failed')).toMatchObject({
      eventStatus: 'failed',
      groupLifecycleStatus: 'none',
      error: 'unrecoverable'
    });
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '010_canonical_event_status.sql'
    )).toBeDefined();
    migratedRegistry.closeAll();
  });

  it('adds and backfills the provisioning recovery cursor on a pre-014 database', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-cursor-migration-'));
    const preCursorPackageDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pre-cursor-'));
    roots.push(rootDir, preCursorPackageDir);
    const sourceMigrationDir = path.resolve(
      'src/plugins/official/community-events/migrations/events'
    );
    const preCursorMigrationDir = path.join(preCursorPackageDir, 'migrations', 'events');
    await mkdir(preCursorMigrationDir, { recursive: true });
    const preCursorMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '014_');
    await Promise.all(preCursorMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preCursorMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: preCursorPackageDir
    });
    const preCursorRegistry = createPluginDatabaseRegistry(migrationOptions);
    const preCursorDb = eventsDatabase(preCursorRegistry);
    preCursorDb.run(
      `INSERT INTO event_records (
        id, scope_id, profile_id, profile_label, origin,
        event_status, group_lifecycle_status, calendar_status,
        actor_wid, actor_label, poll_wa_msg_id, response_classes_json,
        answers_json, starts_at, timezone, close_at, cleanup_at, group_title,
        calendar_duration_minutes, subgroup_chat_id, subgroup_title,
        created_at, updated_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'failed-with-exact-group',
      'scope-1',
      'climbing',
      'Climbing',
      'created',
      'failed',
      'none',
      'hidden',
      'creator@c.us',
      'Creator',
      'poll-failed',
      '[]',
      '{}',
      '2026-08-04T08:00:00.000Z',
      'Europe/Lisbon',
      '2026-08-03T23:00:00.000Z',
      '2026-08-05T08:00:00.000Z',
      'Bloco em Baía do Mexilhoeiro',
      180,
      '120363428626050741@g.us',
      'Bloco em Baía do Mexilhoeiro',
      '2026-08-03T22:59:00.000Z',
      '2026-08-03T23:00:25.570Z',
      'rate-overlimit'
    );
    preCursorDb.run(
      `CREATE TABLE event_provisioning_retries (
        event_id TEXT PRIMARY KEY,
        attempt INTEGER NOT NULL
      )`
    );
    preCursorRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('src/plugins/official/community-events')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);
    expect(getEvent(migratedDb, 'failed-with-exact-group')).toMatchObject({
      eventStatus: 'failed',
      groupLifecycleStatus: 'none',
      subgroupChatId: '120363428626050741@g.us',
      provisioningRecoveryGeneration: expect.stringMatching(/^migration-[a-f0-9]{32}$/),
      provisioningRecoveryAttempt: 1,
      provisioningRecoveryNextRunAt: '2026-08-03T23:00:25.570Z'
    });
    expect(migratedDb.all<{ name: string }>('PRAGMA table_info(event_records)'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'provisioning_recovery_generation' }),
        expect.objectContaining({ name: 'provisioning_recovery_attempt' }),
        expect.objectContaining({ name: 'provisioning_recovery_next_run_at' })
      ]));
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '014_event_provisioning_recovery_cursor.sql'
    )).toBeDefined();
    expect(migratedDb.get(
      'SELECT name FROM sqlite_master WHERE type = ? AND name = ?',
      'table',
      'event_provisioning_retries'
    )).toBeUndefined();
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '015_drop_legacy_provisioning_retries.sql'
    )).toBeDefined();
    migratedRegistry.closeAll();
  });
});

function insertMigrationFixture(
  db: ReturnType<typeof eventsDatabase>,
  id: string,
  eventStatus: EventStatus,
  groupLifecycleStatus: EventGroupLifecycleStatus,
  error?: string
): void {
  const now = '2026-07-10T10:00:00.000Z';
  const event: StoredEventRecord = {
    id,
    scopeId: 'scope-1',
    profileId: 'climbing',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus,
    groupLifecycleStatus,
    calendarStatus: eventStatus === 'cancelled' || eventStatus === 'failed' ? 'hidden' : 'included',
    actorWid: 'creator@c.us',
    actorLabel: 'Creator',
    pollOptions: [],
    responseClasses: [],
    answers: {},
    startsAt: '2026-07-11T09:00:00.000Z',
    startsAtUtc: '2026-07-11T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-07-10T23:30:00.000Z',
    cleanupAt: '2026-07-12T09:00:00.000Z',
    groupTitle: `Event ${id}`,
    calendarDurationMinutes: 180,
    createdAt: now,
    updatedAt: now,
    ...(groupLifecycleStatus === 'cleaned' ? { cleanedAt: now } : {}),
    ...(error ? { error } : {})
  };
  insertEvent(db, event);
}
