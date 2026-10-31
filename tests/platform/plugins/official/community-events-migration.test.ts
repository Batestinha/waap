import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { bindHostPluginJobs } from './testUtils';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPluginDatabaseRegistry as createDatabaseRegistry,
  migratePluginDatabases
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  eventsDatabases,
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  assignUnassignedEventCalendarOwnershipBatch,
  bindEventPollAssistantAttendanceLifecycle,
  eventsDatabase,
  getEventCalendarPublicationGeneration,
  getEvent,
  getUnplannedEventFinalization,
  insertEvent,
  listCreatedGroupParticipants,
  listRecoverableEventWeatherDeliveries,
  listVotes,
  persistEventPollAssistantAttendanceSnapshot,
  type EventGroupLifecycleStatus,
  type EventStatus,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  eventAttendanceLifecycleRequest,
  eventAttendanceSnapshotSha256
} from '../../../../.cache/official-plugin-tests/community-events/src/attendanceLifecycle';
import { recoverUnplannedEventFinalizationJobs } from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import { finalizeEventIdentityMigration } from '../../../../.cache/official-plugin-tests/community-events/src/identityMigration';
import { eventsPlugin } from '../../../../.cache/official-plugin-tests/community-events/src';

const openRegistries = new Set<ReturnType<typeof createDatabaseRegistry>>();
function createPluginDatabaseRegistry(options: Parameters<typeof createDatabaseRegistry>[0]) {
  const registry = createDatabaseRegistry(options);
  openRegistries.add(registry);
  return registry;
}

describe('official.community-events event-record migrations', () => {
  const roots: string[] = [];

  afterEach(async () => {
    for (const registry of openRegistries) registry.closeAll();
    openRegistries.clear();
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
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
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
      '.cache/official-plugin-tests/community-events/migrations/events'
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
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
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

  it('migrates legacy weather delivery outcomes without replaying uncertain queued sends', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-weather-migration-'));
    const preDurableWeatherPackageDir = await mkdtemp(path.join(
      os.tmpdir(),
      'community-events-pre-durable-weather-'
    ));
    roots.push(rootDir, preDurableWeatherPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preDurableWeatherMigrationDir = path.join(
      preDurableWeatherPackageDir,
      'migrations',
      'events'
    );
    await mkdir(preDurableWeatherMigrationDir, { recursive: true });
    const preDurableWeatherMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '027_');
    await Promise.all(preDurableWeatherMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preDurableWeatherMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: preDurableWeatherPackageDir
    });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const legacyDb = eventsDatabase(legacyRegistry);
    insertMigrationFixture(legacyDb, 'legacy-weather-queued', 'active', 'poll_closed');
    insertMigrationFixture(legacyDb, 'legacy-weather-failed', 'active', 'poll_closed');
    insertMigrationFixture(legacyDb, 'legacy-weather-skipped', 'active', 'poll_closed');
    legacyDb.run(
      `INSERT INTO event_weather_deliveries (
         event_id, kind, scheduled_at, status, queued_at, skipped_at,
         failed_at, error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'legacy-weather-queued',
      'forecast.poll-close',
      '2026-08-07T06:00:00.000Z',
      'queued',
      '2026-08-07T06:00:01.000Z',
      null,
      null,
      null,
      '2026-08-07T06:00:01.000Z'
    );
    legacyDb.run(
      `INSERT INTO event_weather_deliveries (
         event_id, kind, scheduled_at, status, queued_at, skipped_at,
         failed_at, error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'legacy-weather-failed',
      'forecast.daily.2026-08-07',
      '2026-08-07T07:00:00.000Z',
      'failed',
      null,
      null,
      '2026-08-07T07:00:02.000Z',
      'weather provider unavailable',
      '2026-08-07T07:00:02.000Z'
    );
    legacyDb.run(
      `INSERT INTO event_weather_deliveries (
         event_id, kind, scheduled_at, status, queued_at, skipped_at,
         failed_at, error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'legacy-weather-skipped',
      'forecast.poll-close',
      '2026-08-07T08:00:00.000Z',
      'skipped',
      null,
      '2026-08-07T08:00:03.000Z',
      null,
      'outside delivery window',
      '2026-08-07T08:00:03.000Z'
    );
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);

    expect(migratedDb.all<{
      event_id: string;
      event_updated_at: string;
      kind: string;
      schedule_kind: string;
      status: string;
      attempt: number;
      next_run_at: string | null;
      skipped_at: string | null;
      error: string | null;
    }>(
      `SELECT event_id, event_updated_at, kind, schedule_kind, status, attempt,
              next_run_at, skipped_at, error
         FROM event_weather_deliveries
        ORDER BY event_id ASC`
    )).toEqual([
      {
        event_id: 'legacy-weather-failed',
        event_updated_at: '2026-07-10T10:00:00.000Z',
        kind: 'forecast.daily.2026-08-07',
        schedule_kind: 'daily',
        status: 'pending',
        attempt: 0,
        next_run_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.]\d{3}Z$/),
        skipped_at: null,
        error: 'weather provider unavailable'
      },
      {
        event_id: 'legacy-weather-queued',
        event_updated_at: '2026-07-10T10:00:00.000Z',
        kind: 'forecast.poll-close',
        schedule_kind: 'poll-close',
        status: 'skipped',
        attempt: 0,
        next_run_at: null,
        skipped_at: '2026-08-07T06:00:01.000Z',
        error: 'Legacy queued delivery has an uncertain outcome and was not replayed automatically.'
      },
      {
        event_id: 'legacy-weather-skipped',
        event_updated_at: '2026-07-10T10:00:00.000Z',
        kind: 'forecast.poll-close',
        schedule_kind: 'poll-close',
        status: 'skipped',
        attempt: 0,
        next_run_at: null,
        skipped_at: '2026-08-07T08:00:03.000Z',
        error: 'outside delivery window'
      }
    ]);
    expect(listRecoverableEventWeatherDeliveries(migratedDb)).toEqual([
      expect.objectContaining({
        eventId: 'legacy-weather-failed',
        eventUpdatedAt: '2026-07-10T10:00:00.000Z',
        status: 'pending'
      })
    ]);
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '027_durable_weather_delivery.sql'
    )).toBeDefined();
    migratedRegistry.closeAll();
  });

  it('leaves pre-028 event calendar ownership unresolved instead of guessing from profiles', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-ownership-'));
    const preCalendarOwnershipPackageDir = await mkdtemp(path.join(
      os.tmpdir(),
      'community-events-pre-calendar-ownership-'
    ));
    roots.push(rootDir, preCalendarOwnershipPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preCalendarOwnershipMigrationDir = path.join(
      preCalendarOwnershipPackageDir,
      'migrations',
      'events'
    );
    await mkdir(preCalendarOwnershipMigrationDir, { recursive: true });
    const preCalendarOwnershipMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '028_');
    await Promise.all(preCalendarOwnershipMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preCalendarOwnershipMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: preCalendarOwnershipPackageDir
    });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const legacyDb = eventsDatabase(legacyRegistry);
    insertPreCalendarOwnershipEvent(legacyDb, {
      id: 'legacy-calendar-included',
      profileId: 'climbing',
      eventStatus: 'active',
      groupLifecycleStatus: 'poll_open',
      calendarStatus: 'included'
    });
    insertPreCalendarOwnershipEvent(legacyDb, {
      id: 'legacy-calendar-cancelled',
      profileId: 'removed-profile',
      eventStatus: 'cancelled',
      groupLifecycleStatus: 'poll_closed',
      calendarStatus: 'cancelled'
    });
    insertPreCalendarOwnershipEvent(legacyDb, {
      id: 'legacy-calendar-hidden',
      profileId: 'renamed-profile',
      eventStatus: 'failed',
      groupLifecycleStatus: 'none',
      calendarStatus: 'hidden'
    });
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);

    expect(migratedDb.all<{
      id: string;
      profile_id: string;
      calendar_id: string | null;
      calendar_ownership_status: string;
    }>(
      `SELECT id, profile_id, calendar_id, calendar_ownership_status
         FROM event_records
        ORDER BY id ASC`
    )).toEqual([
      {
        id: 'legacy-calendar-cancelled',
        profile_id: 'removed-profile',
        calendar_id: null,
        calendar_ownership_status: 'unresolved'
      },
      {
        id: 'legacy-calendar-hidden',
        profile_id: 'renamed-profile',
        calendar_id: null,
        calendar_ownership_status: 'unresolved'
      },
      {
        id: 'legacy-calendar-included',
        profile_id: 'climbing',
        calendar_id: null,
        calendar_ownership_status: 'unresolved'
      }
    ]);
    expect(migratedDb.all<{ name: string; notnull: number }>(
      'PRAGMA table_info(event_records)'
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'calendar_id', notnull: 0 })
    ]));
    expect(migratedDb.get(
      `SELECT name
         FROM _plugin_database_migrations
        WHERE name = ?`,
      '028_authoritative_event_calendar.sql'
    )).toBeDefined();

    expect(() => insertPreCalendarOwnershipEvent(migratedDb, {
      id: 'new-event-without-calendar',
      profileId: 'climbing',
      eventStatus: 'active',
      groupLifecycleStatus: 'poll_open',
      calendarStatus: 'included'
    })).toThrow('event_records calendar ownership must be resolved');
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET group_title = ?
        WHERE id = ?`,
      'Still unresolved but editable',
      'legacy-calendar-included'
    )).not.toThrow();
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET calendar_id = ?,
              calendar_ownership_status = 'assigned'
        WHERE id = ?`,
      ' events ',
      'legacy-calendar-included'
    )).toThrow('event_records calendar ownership is immutable once resolved');
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET calendar_id = ?,
              calendar_ownership_status = 'assigned'
        WHERE id = ?`,
      'events',
      'legacy-calendar-included'
    )).not.toThrow();
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET calendar_id = NULL,
              calendar_ownership_status = 'unresolved'
        WHERE id = ?`,
      'legacy-calendar-included'
    )).toThrow('event_records calendar ownership is immutable once resolved');
    const repairAssignments = [
      {
        eventId: 'legacy-calendar-cancelled',
        scopeId: 'scope-1',
        profileId: 'removed-profile',
        calendarId: 'events'
      },
      {
        eventId: 'legacy-calendar-hidden',
        scopeId: 'scope-1',
        profileId: 'renamed-profile',
        calendarId: 'events'
      }
    ];
    expect(() => assignUnassignedEventCalendarOwnershipBatch(migratedDb, {
      assignments: repairAssignments.map((assignment, index) => index === 1
        ? { ...assignment, profileId: 'wrong-profile' }
        : assignment),
      source: 'migration-test-explicit-map'
    })).toThrow('Event calendar ownership preflight failed for legacy-calendar-hidden.');
    expect(migratedDb.all<{ id: string; calendar_ownership_status: string }>(
      `SELECT id, calendar_ownership_status
         FROM event_records
        WHERE id IN ('legacy-calendar-cancelled', 'legacy-calendar-hidden')
        ORDER BY id ASC`
    )).toEqual([
      { id: 'legacy-calendar-cancelled', calendar_ownership_status: 'unresolved' },
      { id: 'legacy-calendar-hidden', calendar_ownership_status: 'unresolved' }
    ]);
    expect(getEventCalendarPublicationGeneration(migratedDb, 'scope-1', 'events'))
      .toMatchObject({ requestedGeneration: 1, completedGeneration: 0 });
    expect(assignUnassignedEventCalendarOwnershipBatch(migratedDb, {
      assignments: repairAssignments,
      source: 'migration-test-explicit-map'
    })).toEqual({
      assigned: ['legacy-calendar-cancelled', 'legacy-calendar-hidden'],
      alreadyAssigned: []
    });
    expect(getEventCalendarPublicationGeneration(migratedDb, 'scope-1', 'events')).toMatchObject({
      requestedGeneration: 2,
      localGeneration: 0,
      completedGeneration: 0
    });
    expect(assignUnassignedEventCalendarOwnershipBatch(migratedDb, {
      assignments: repairAssignments,
      source: 'migration-test-explicit-map'
    })).toEqual({
      assigned: [],
      alreadyAssigned: ['legacy-calendar-cancelled', 'legacy-calendar-hidden']
    });
    expect(getEventCalendarPublicationGeneration(migratedDb, 'scope-1', 'events'))
      .toMatchObject({ requestedGeneration: 2 });
    migratedRegistry.closeAll();
  });

  it('backfills and schedules durable finalization for pre-026 completed unplanned provisioning', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-finalization-migration-'));
    const preFinalizationPackageDir = await mkdtemp(path.join(
      os.tmpdir(),
      'community-events-pre-finalization-'
    ));
    roots.push(rootDir, preFinalizationPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preFinalizationMigrationDir = path.join(
      preFinalizationPackageDir,
      'migrations',
      'events'
    );
    await mkdir(preFinalizationMigrationDir, { recursive: true });
    const preFinalizationMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '026_');
    await Promise.all(preFinalizationMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preFinalizationMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: preFinalizationPackageDir
    });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const legacyDb = eventsDatabase(legacyRegistry);
    insertPreCalendarOwnershipEvent(legacyDb, {
      id: 'legacy-unplanned-finalization',
      profileId: 'climbing',
      eventStatus: 'active',
      groupLifecycleStatus: 'poll_closed',
      calendarStatus: 'included',
      origin: 'unplanned',
      announcementGroupWid: 'announcement@g.us',
      subgroupChatId: 'legacy-event-group@g.us',
      subgroupTitle: 'Legacy unplanned event'
    });
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);
    const finalization = getUnplannedEventFinalization(
      migratedDb,
      'legacy-unplanned-finalization'
    );
    expect(finalization).toMatchObject({
      eventId: 'legacy-unplanned-finalization',
      scopeId: 'scope-1',
      eventUpdatedAt: '2026-07-10T10:00:00.000Z',
      generation: expect.stringMatching(/^migration-[a-f0-9]{32}$/),
      attempt: 1,
      nextRunAt: '2026-07-10T10:00:00.000Z',
      status: 'pending',
      lastError: expect.stringContaining('Backfilled durable finalization')
    });

    const queueAdd = vi.fn().mockResolvedValue(undefined);
    await expect(recoverUnplannedEventFinalizationJobs(bindHostPluginJobs({
      pluginId: EVENTS_PLUGIN_ID,
      databases: migratedRegistry,
      queue: { add: queueAdd } as never
    }) as never)).resolves.toBe(1);
    expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
      type: 'plugin.job',
      payload: expect.objectContaining({
        pluginId: EVENTS_PLUGIN_ID,
        jobName: EVENTS_JOBS.unplannedFinalization,
        scopeId: 'scope-1',
        payload: {
          eventId: 'legacy-unplanned-finalization',
          generation: finalization?.generation,
          attempt: 1
        }
      })
    }, expect.any(Object));
    migratedRegistry.closeAll();
  });

  it('binds one stable creator identity and conservatively migrates legacy manual outcomes', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-creator-principal-'));
    const prePrincipalPackageDir = await mkdtemp(
      path.join(os.tmpdir(), 'community-events-pre-creator-principal-')
    );
    roots.push(rootDir, prePrincipalPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const prePrincipalMigrationDir = path.join(prePrincipalPackageDir, 'migrations', 'events');
    await mkdir(prePrincipalMigrationDir, { recursive: true });
    const prePrincipalMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '032_');
    await Promise.all(prePrincipalMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(prePrincipalMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({ ...migrationOptions, packageDir: prePrincipalPackageDir });
    const registry = createPluginDatabaseRegistry(migrationOptions);
    const db = eventsDatabase(registry);
    insertPrePollReplacementEvent(
      db,
      migrationEvent('legacy-creator-outcomes', 'failed', 'none', 'paused')
    );
    insertPrePollReplacementEvent(
      db,
      migrationEvent('legacy-actorless-outcome', 'failed', 'none', 'paused')
    );
    db.run('DROP TRIGGER event_records_actor_identity_update_guard');
    db.run(
      'UPDATE event_records SET actor_identity_id = NULL WHERE id = ?',
      'legacy-actorless-outcome'
    );
    db.run(
      `INSERT INTO event_group_participants (
         event_id, wid, status_code, message, is_group_creator, is_invite_v4_sent,
         required_creator_membership_status, created_at
       ) VALUES (?, ?, ?, ?, 0, 0, 'manual_join_pending', ?),
                (?, ?, ?, ?, 0, 0, 'manual_join_pending', ?)`,
      'legacy-creator-outcomes',
      '351900000001@c.us',
      403,
      'legacy unstructured outcome',
      '2026-08-11T09:00:00.000Z',
      'legacy-creator-outcomes',
      '987654321@lid',
      null,
      'later legacy unstructured outcome',
      '2026-08-11T09:01:00.000Z'
    );
    db.run(
      `INSERT INTO event_group_participants (
         event_id, wid, is_group_creator, is_invite_v4_sent,
         required_creator_membership_status, created_at
       ) VALUES (?, ?, 0, 0, 'manual_join_pending', ?)`,
      'legacy-actorless-outcome',
      '351900000002@c.us',
      '2026-08-11T09:02:00.000Z'
    );
    registry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);
    expect(listCreatedGroupParticipants(migratedDb, 'legacy-creator-outcomes')).toEqual([
      expect.objectContaining({
        wid: '351900000001@c.us'
      }),
      expect.objectContaining({
        wid: '987654321@lid',
        identityId: 'identity-creator',
        requiredCreatorMembershipStatus: 'outcome_ambiguous'
      })
    ]);
    expect(() => migratedDb.run(
      `INSERT INTO event_group_participants (
         event_id, wid, identity_id, is_group_creator, is_invite_v4_sent, created_at
       ) VALUES (?, ?, ?, 0, 0, ?)`,
      'legacy-creator-outcomes',
      'duplicate@lid',
      'identity-creator',
      '2026-08-11T09:02:00.000Z'
    )).toThrow(/unique constraint/i);
    expect(listCreatedGroupParticipants(migratedDb, 'legacy-actorless-outcome')).toEqual([
      expect.objectContaining({ wid: '351900000002@c.us' })
    ]);
    expect(listCreatedGroupParticipants(migratedDb, 'legacy-actorless-outcome')[0])
      .not.toHaveProperty('requiredCreatorMembershipStatus');
    expect(listCreatedGroupParticipants(migratedDb, 'legacy-actorless-outcome')[0])
      .not.toHaveProperty('identityId');
    migratedRegistry.closeAll();
  });

  it('backfills explicit event spans without moving legacy cleanup deadlines and enforces new span writes', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-span-migration-'));
    const preSpanPackageDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pre-span-'));
    roots.push(rootDir, preSpanPackageDir);
    const sourceMigrationDir = path.resolve('.cache/official-plugin-tests/community-events/migrations/events');
    const preSpanMigrationDir = path.join(preSpanPackageDir, 'migrations', 'events');
    await mkdir(preSpanMigrationDir, { recursive: true });
    const preSpanMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '035_');
    await Promise.all(preSpanMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preSpanMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({ ...migrationOptions, packageDir: preSpanPackageDir });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const legacyDb = eventsDatabase(legacyRegistry);
    insertPrePollReplacementEvent(legacyDb, migrationEvent('legacy-day-trip'));
    insertPrePollReplacementEvent(legacyDb, {
      ...migrationEvent('legacy-multi-day'),
      calendarDurationMinutes: 2 * 24 * 60,
      cleanupAt: '2026-07-20T09:00:00.000Z'
    });
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);
    expect(getEvent(migratedDb, 'legacy-day-trip')).toMatchObject({
      spanKind: 'day_trip',
      endsAt: '2026-07-11T12:00:00.000Z',
      cleanupAt: '2026-07-12T09:00:00.000Z'
    });
    expect(getEvent(migratedDb, 'legacy-multi-day')).toMatchObject({
      spanKind: 'multi_day',
      endsAt: '2026-07-13T09:00:00.000Z',
      cleanupAt: '2026-07-20T09:00:00.000Z'
    });
    expect(() => migratedDb.run(
      'UPDATE event_records SET ends_at = NULL WHERE id = ?',
      'legacy-day-trip'
    )).toThrow('event span is invalid');
    expect(() => migratedDb.run(
      "UPDATE event_records SET span_kind = 'day_trip' WHERE id = ?",
      'legacy-multi-day'
    )).toThrow('event span is invalid');
    expect(() => migratedDb.run(
      'UPDATE event_records SET calendar_duration_minutes = 60 WHERE id = ?',
      'legacy-day-trip'
    )).toThrow('event span is invalid');
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '035_event_spans.sql'
    )).toBeDefined();
    migratedRegistry.closeAll();
  });

  it('losslessly finalizes pre-migration actor and voter identities and fails closed before changing unresolved rows', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-actor-identity-'));
    const preIdentityPackageDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pre-identity-'));
    roots.push(rootDir, preIdentityPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preIdentityMigrationDir = path.join(preIdentityPackageDir, 'migrations', 'events');
    await mkdir(preIdentityMigrationDir, { recursive: true });
    const preIdentityMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '021_');
    await Promise.all(preIdentityMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preIdentityMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({ ...migrationOptions, packageDir: preIdentityPackageDir });
    const registry = createPluginDatabaseRegistry(migrationOptions);
    const db = eventsDatabase(registry);
    insertPreIdentityEvent(db, 'pre-identity-row');
    db.run(
      `INSERT INTO event_votes (
         event_id, voter_wid, selected_option_ids_json, selected_option_names_json,
         selected_option_numbers_json, interacted_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'pre-identity-row',
      '351900000001@c.us',
      '["yes"]',
      '["Yes"]',
      '[1]',
      '2026-07-10T10:01:00.000Z',
      '2026-07-10T10:01:01.000Z'
    );
    db.run(
      `INSERT INTO event_votes (
         event_id, voter_wid, selected_option_ids_json, selected_option_names_json,
         selected_option_numbers_json, interacted_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'pre-identity-row',
      '987654321@lid',
      '["no"]',
      '["No"]',
      '[2]',
      '2026-07-10T10:02:00.000Z',
      '2026-07-10T10:02:01.000Z'
    );
    registry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);

    expect(migratedDb.get(
      `SELECT id, actor_wid, actor_identity_id
         FROM event_records
        WHERE id = ?`,
      'pre-identity-row'
    )).toEqual({
      id: 'pre-identity-row',
      actor_wid: 'creator@c.us',
      actor_identity_id: null
    });
    expect(migratedDb.all(
      `SELECT event_id, voter_wid, voter_identity_id,
              selected_option_ids_json, selected_option_names_json,
              selected_option_numbers_json, interacted_at, updated_at
         FROM event_votes
        ORDER BY voter_wid ASC`
    )).toEqual([
      {
        event_id: 'pre-identity-row',
        voter_wid: '351900000001@c.us',
        voter_identity_id: null,
        selected_option_ids_json: '["yes"]',
        selected_option_names_json: '["Yes"]',
        selected_option_numbers_json: '[1]',
        interacted_at: '2026-07-10T10:01:00.000Z',
        updated_at: '2026-07-10T10:01:01.000Z'
      },
      {
        event_id: 'pre-identity-row',
        voter_wid: '987654321@lid',
        voter_identity_id: null,
        selected_option_ids_json: '["no"]',
        selected_option_names_json: '["No"]',
        selected_option_numbers_json: '[2]',
        interacted_at: '2026-07-10T10:02:00.000Z',
        updated_at: '2026-07-10T10:02:01.000Z'
      }
    ]);

    await expect(finalizeEventIdentityMigration(migratedDb, async (wid) => {
      if (wid === '987654321@lid') {
        throw new Error('authoritative identity unavailable');
      }
      return wid === 'creator@c.us' ? 'identity-creator' : 'identity-voter';
    })).rejects.toThrow('authoritative identity unavailable');
    expect(migratedDb.get<{ actor_identity_id: string | null }>(
      'SELECT actor_identity_id FROM event_records WHERE id = ?',
      'pre-identity-row'
    )?.actor_identity_id).toBeNull();
    expect(migratedDb.all<{ voter_identity_id: string | null }>(
      'SELECT voter_identity_id FROM event_votes ORDER BY voter_wid ASC'
    )).toEqual([
      { voter_identity_id: null },
      { voter_identity_id: null }
    ]);

    const migrationInfo = vi.fn();
    await expect(eventsPlugin.lifecycle?.migrateData?.({
      pluginId: EVENTS_PLUGIN_ID,
      migrateConfiguration: vi.fn(async () => ({ changed: 0, backupKey: 'fixture' })),
      whatsAppAccountId: 'account-a',
      fromVersion: '0.5.0',
      toVersion: eventsPlugin.manifest.version,
      fromDataVersion: '7',
      toDataVersion: '8',
      logger: { info: migrationInfo } as never,
      pluginDataStore: {} as never,
      databases: migratedRegistry,
      resolvePersistedIdentityId: async (wid) => (
        wid === 'creator@c.us' ? 'identity-creator' : 'identity-voter'
      )
    })).resolves.toBeUndefined();
    expect(migrationInfo).toHaveBeenCalledWith({
      actorRowsBackfilled: 1,
      voteRowsBefore: 2,
      voteRowsAfter: 1,
      voteTableRebuilt: true
    }, 'Finalized official.community-events authoritative identity data');
    expect(getEvent(migratedDb, 'pre-identity-row')).toMatchObject({
      id: 'pre-identity-row',
      actorIdentityId: 'identity-creator',
      actorWid: 'creator@c.us'
    });
    expect(listVotes(migratedDb, 'pre-identity-row')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-voter',
        voterWid: '987654321@lid',
        selectedOptionIds: ['no'],
        selectedOptionNames: ['No'],
        selectedOptionNumbers: [2]
      })
    ]);
    expect(migratedDb.all<{ name: string; notnull: number; pk: number }>(
      'PRAGMA table_info(event_votes)'
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'voter_identity_id', notnull: 1, pk: 2 })
    ]));
    expect(() => migratedDb.run(
      'UPDATE event_records SET updated_at = ? WHERE id = ?',
      '2026-07-10T10:03:00.000Z',
      'pre-identity-row'
    )).not.toThrow();
    expect(() => migratedDb.run(
      'UPDATE event_records SET actor_identity_id = NULL WHERE id = ?',
      'pre-identity-row'
    )).toThrow('event actor identity is required');
    expect(() => insertEvent(migratedDb, {
      ...migrationEvent('missing-stable-id'),
      actorIdentityId: ''
    })).toThrow('authoritative actor identity id');

    expect(() => insertPreIdentityEvent(migratedDb, 'missing-db-actor'))
      .toThrow('event actor identity is required');
    expect(() => migratedDb.run(
      `INSERT INTO event_votes (
         event_id, voter_wid, selected_option_ids_json, selected_option_names_json,
         selected_option_numbers_json, interacted_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'pre-identity-row',
      'missing-identity@lid',
      '["yes"]',
      '["Yes"]',
      '[1]',
      '2026-07-10T10:04:00.000Z',
      '2026-07-10T10:04:01.000Z'
    )).toThrow(/NOT NULL constraint failed: event_votes[.]voter_identity_id/);
    expect(() => migratedDb.run(
      `UPDATE event_votes
          SET voter_identity_id = NULL
        WHERE event_id = ? AND voter_identity_id = ?`,
      'pre-identity-row',
      'identity-voter'
    )).toThrow(/NOT NULL constraint failed: event_votes[.]voter_identity_id/);

    let insertedDuringResolution = false;
    await expect(finalizeEventIdentityMigration(migratedDb, async (wid) => {
      if (!insertedDuringResolution) {
        insertedDuringResolution = true;
        migratedDb.run(
          `INSERT INTO event_votes (
             event_id, voter_identity_id, voter_wid,
             selected_option_ids_json, selected_option_names_json,
             selected_option_numbers_json, interacted_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          'pre-identity-row',
          'identity-late-voter',
          'late-voter@lid',
          '["yes"]',
          '["Yes"]',
          '[1]',
          '2026-07-10T10:05:00.000Z',
          '2026-07-10T10:05:01.000Z'
        );
      }
      return wid === 'creator@c.us' ? 'identity-creator' : 'identity-voter';
    })).rejects.toThrow('changed while authoritative identities were resolving');
    expect(listVotes(migratedDb, 'pre-identity-row')).toEqual([
      expect.objectContaining({ voterIdentityId: 'identity-late-voter', voterWid: 'late-voter@lid' }),
      expect.objectContaining({ voterIdentityId: 'identity-voter', voterWid: '987654321@lid' })
    ]);

    await expect(finalizeEventIdentityMigration(migratedDb, async (wid) => {
      if (wid === 'creator@c.us') return 'identity-creator';
      if (wid === 'late-voter@lid') return 'identity-late-voter';
      return 'identity-voter';
    })).resolves.toEqual({
      actorRowsBackfilled: 0,
      voteRowsBefore: 2,
      voteRowsAfter: 2,
      voteTableRebuilt: false
    });
    expect(eventsPlugin.manifest.dataVersion).toBe('21');
    migratedRegistry.closeAll();
  });

  it('adds immutable poll cutoffs and nullable vote receipt metadata to pre-041 data', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-poll-cutoff-'));
    const preCutoffPackageDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pre-cutoff-'));
    roots.push(rootDir, preCutoffPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preCutoffMigrationDir = path.join(preCutoffPackageDir, 'migrations', 'events');
    await mkdir(preCutoffMigrationDir, { recursive: true });
    const preCutoffMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '041_');
    await Promise.all(preCutoffMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preCutoffMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({ ...migrationOptions, packageDir: preCutoffPackageDir });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const legacyDb = eventsDatabase(legacyRegistry);
    insertPreAttendanceLifecycleEvent(legacyDb, {
      ...migrationEvent('pre-cutoff-event'),
      pollWaMsgId: 'poll-pre-cutoff'
    });
    legacyDb.run(
      `INSERT INTO event_votes (
         event_id, voter_identity_id, voter_wid,
         selected_option_ids_json, selected_option_names_json,
         selected_option_numbers_json, interacted_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      'pre-cutoff-event',
      'identity-voter',
      'voter@lid',
      '["going"]',
      '["Going"]',
      '[1]',
      '2026-07-10T10:01:00.000Z',
      '2026-07-10T10:01:01.000Z'
    );
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);

    expect(migratedDb.all<{ name: string }>('PRAGMA table_info(event_records)'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'poll_close_cutoff_at' })
      ]));
    expect(migratedDb.all<{ name: string }>('PRAGMA table_info(event_votes)'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'source_wa_msg_id' }),
        expect.objectContaining({ name: 'received_at' })
      ]));
    expect(getEvent(migratedDb, 'pre-cutoff-event')?.pollCloseCutoffAt).toBeUndefined();
    expect(listVotes(migratedDb, 'pre-cutoff-event')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-voter',
        voterWid: 'voter@lid',
        selectedOptionIds: ['going'],
        interactedAt: '2026-07-10T10:01:00.000Z'
      })
    ]);
    expect(listVotes(migratedDb, 'pre-cutoff-event')[0]).not.toHaveProperty('sourceWaMsgId');
    expect(listVotes(migratedDb, 'pre-cutoff-event')[0]).not.toHaveProperty('receivedAt');

    migratedDb.run(
      'UPDATE event_records SET poll_close_cutoff_at = ? WHERE id = ?',
      '2026-07-10T23:30:00.000Z',
      'pre-cutoff-event'
    );
    expect(() => migratedDb.run(
      'UPDATE event_records SET poll_close_cutoff_at = ? WHERE id = ?',
      '2026-07-10T23:31:00.000Z',
      'pre-cutoff-event'
    )).toThrow('event poll close cutoff is immutable');
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET poll_wa_msg_id = ?, poll_generation = ?, poll_close_cutoff_at = NULL
        WHERE id = ?`,
      'poll-replacement',
      2,
      'pre-cutoff-event'
    )).not.toThrow();
    expect(getEvent(migratedDb, 'pre-cutoff-event')).toMatchObject({
      pollWaMsgId: 'poll-replacement',
      pollGeneration: 2
    });
    expect(getEvent(migratedDb, 'pre-cutoff-event')?.pollCloseCutoffAt).toBeUndefined();
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '041_poll_close_cutoff_and_vote_receipts.sql'
    )).toBeDefined();
    migratedRegistry.closeAll();
  });

  it('backfills legacy ownership and makes Poll Assistant lifecycle evidence immutable', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pa-lifecycle-'));
    const preLifecyclePackageDir = await mkdtemp(path.join(
      os.tmpdir(),
      'community-events-pre-pa-lifecycle-'
    ));
    roots.push(rootDir, preLifecyclePackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preLifecycleMigrationDir = path.join(
      preLifecyclePackageDir,
      'migrations',
      'events'
    );
    await mkdir(preLifecycleMigrationDir, { recursive: true });
    const preLifecycleMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '042_');
    await Promise.all(preLifecycleMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preLifecycleMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: preLifecyclePackageDir
    });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const legacyDb = eventsDatabase(legacyRegistry);
    insertPreAttendanceLifecycleEvent(legacyDb, {
      ...migrationEvent('pre-lifecycle-event'),
      announcementGroupWid: 'announce@g.us',
      pollWaMsgId: 'legacy-poll',
      pollGeneration: 1
    });
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const migratedRegistry = createPluginDatabaseRegistry(migrationOptions);
    const migratedDb = eventsDatabase(migratedRegistry);
    expect(getEvent(migratedDb, 'pre-lifecycle-event')?.attendanceLifecycle).toEqual({
      owner: 'legacy_events'
    });

    const options = [
      { id: 'going', label: 'Going', responseClassId: 'attending' },
      { id: 'not-going', label: 'Not going', responseClassId: 'not_attending' }
    ];
    const closeAt = '2026-07-10T23:30:00.000Z';
    const request = eventAttendanceLifecycleRequest({
      eventId: 'pa-lifecycle-event',
      generation: 1,
      groupWid: 'announce@g.us',
      question: 'Will you attend?',
      options,
      allowMultipleAnswers: false,
      closeAt
    });
    insertEvent(migratedDb, {
      ...migrationEvent('pa-lifecycle-event'),
      announcementGroupWid: 'announce@g.us',
      pollGeneration: 1,
      pollQuestion: 'Will you attend?',
      pollOptions: options,
      attendanceLifecycle: {
        owner: 'poll_assistant',
        generation: 1,
        sourceIdempotencyKey: request.sourceIdempotencyKey,
        request
      }
    });
    const bound = bindEventPollAssistantAttendanceLifecycle(migratedDb, {
      eventId: 'pa-lifecycle-event',
      scopeId: 'scope-1',
      generation: 1,
      sourceIdempotencyKey: request.sourceIdempotencyKey,
      pollId: 'pa-poll-1',
      roundId: 'pa-round-1',
      pollWaMessageId: 'pa-message-1',
      boundAt: '2026-07-10T10:01:00.000Z'
    });
    const duplicate = bindEventPollAssistantAttendanceLifecycle(migratedDb, {
      eventId: bound.id,
      scopeId: bound.scopeId,
      generation: 1,
      sourceIdempotencyKey: request.sourceIdempotencyKey,
      pollId: 'pa-poll-1',
      roundId: 'pa-round-1',
      pollWaMessageId: 'pa-message-1',
      boundAt: '2026-07-10T10:02:00.000Z'
    });
    expect(duplicate.updatedAt).toBe(bound.updatedAt);
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET attendance_lifecycle_owner = 'legacy_events',
              attendance_lifecycle_generation = NULL,
              attendance_lifecycle_source_key = NULL,
              attendance_lifecycle_request_json = NULL,
              attendance_lifecycle_poll_id = NULL,
              attendance_lifecycle_round_id = NULL
        WHERE id = ?`,
      bound.id
    )).toThrow('event Poll Assistant attendance lifecycle is immutable');

    const snapshot = {
      schemaVersion: 1 as const,
      sourcePluginId: EVENTS_PLUGIN_ID,
      sourceIdempotencyKey: request.sourceIdempotencyKey,
      groupWid: 'announce@g.us',
      pollId: 'pa-poll-1',
      roundId: 'pa-round-1',
      pollWaMessageId: 'pa-message-1',
      cutoffAt: closeAt,
      finalizedAt: '2026-07-10T23:31:00.000Z',
      ballots: [{
        voterIdentityId: 'identity-voter',
        voterWid: 'voter@c.us',
        selectedOptionIds: ['going'],
        sourceWaMessageId: 'vote-1',
        interactedAt: '2026-07-10T23:00:00.000Z',
        receivedAt: '2026-07-10T23:00:01.000Z'
      }]
    };
    const snapshotSha256 = eventAttendanceSnapshotSha256(snapshot);
    persistEventPollAssistantAttendanceSnapshot(migratedDb, {
      eventId: bound.id,
      scopeId: bound.scopeId,
      generation: 1,
      sourceIdempotencyKey: request.sourceIdempotencyKey,
      pollId: 'pa-poll-1',
      roundId: 'pa-round-1',
      snapshot,
      snapshotSha256,
      persistedAt: '2026-07-10T23:31:01.000Z'
    });
    expect(() => migratedDb.run(
      `UPDATE event_records
          SET attendance_lifecycle_snapshot_sha256 = ?
        WHERE id = ?`,
      'b'.repeat(64),
      bound.id
    )).toThrow('event Poll Assistant attendance lifecycle is immutable');
    expect(migratedDb.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '042_poll_assistant_attendance_lifecycles.sql'
    )).toBeDefined();
    migratedRegistry.closeAll();
  });
});

function insertPreIdentityEvent(
  db: ReturnType<typeof eventsDatabase>,
  id: string
): void {
  const columns = db.all<{ name: string }>('PRAGMA table_info(event_records)');
  const hasCalendarId = columns.some((column) => column.name === 'calendar_id');
  const hasLifecycleCompleteAt = columns.some(
    (column) => column.name === 'lifecycle_complete_at'
  );
  if (hasCalendarId) {
    db.run(
      `INSERT INTO event_records (
        id, scope_id, profile_id, profile_revision, profile_label, origin,
        event_status, group_lifecycle_status, calendar_status, calendar_id,
        calendar_ownership_status,
        actor_wid, actor_label, response_classes_json, answers_json,
        starts_at, timezone, close_at, cleanup_at, group_title,
        calendar_duration_minutes, created_at, updated_at, ends_at, span_kind
        ${hasLifecycleCompleteAt ? ', lifecycle_complete_at' : ''}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        ${hasLifecycleCompleteAt ? ', ?' : ''})`,
      id,
      'scope-1',
      'climbing',
      'profile-revision-test',
      'Climbing',
      'created',
      'active',
      'poll_open',
      'included',
      'events',
      'assigned',
      'creator@c.us',
      'Creator',
      '[]',
      '{}',
      '2026-07-11T09:00:00.000Z',
      'Europe/Lisbon',
      '2026-07-10T23:30:00.000Z',
      '2026-07-12T09:00:00.000Z',
      `Event ${id}`,
      180,
      '2026-07-10T10:00:00.000Z',
      '2026-07-10T10:00:00.000Z',
      '2026-07-11T12:00:00.000Z',
      'day_trip',
      ...(hasLifecycleCompleteAt ? ['2026-07-11T12:00:00.000Z'] : [])
    );
    return;
  }
  db.run(
    `INSERT INTO event_records (
      id, scope_id, profile_id, profile_revision, profile_label, origin,
      event_status, group_lifecycle_status, calendar_status,
      actor_wid, actor_label, response_classes_json, answers_json,
      starts_at, timezone, close_at, cleanup_at, group_title,
      calendar_duration_minutes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    'scope-1',
    'climbing',
    'profile-revision-test',
    'Climbing',
    'created',
    'active',
    'poll_open',
    'included',
    'creator@c.us',
    'Creator',
    '[]',
    '{}',
    '2026-07-11T09:00:00.000Z',
    'Europe/Lisbon',
    '2026-07-10T23:30:00.000Z',
    '2026-07-12T09:00:00.000Z',
    `Event ${id}`,
    180,
    '2026-07-10T10:00:00.000Z',
    '2026-07-10T10:00:00.000Z'
  );
}

function insertPreCalendarOwnershipEvent(
  db: ReturnType<typeof eventsDatabase>,
  input: {
    id: string;
    profileId: string;
    eventStatus: EventStatus;
    groupLifecycleStatus: EventGroupLifecycleStatus;
    calendarStatus: 'included' | 'cancelled' | 'hidden';
    origin?: 'created' | 'unplanned';
    announcementGroupWid?: string;
    subgroupChatId?: string;
    subgroupTitle?: string;
    error?: string;
  }
): void {
  const columns = db.all<{ name: string }>('PRAGMA table_info(event_records)');
  const hasSpan = columns.some((column) => column.name === 'ends_at');
  const hasLifecycleCompleteAt = columns.some(
    (column) => column.name === 'lifecycle_complete_at'
  );
  db.run(
    `INSERT INTO event_records (
      id, scope_id, profile_id, profile_revision, profile_label, origin,
      event_status, group_lifecycle_status, calendar_status,
      actor_identity_id, actor_wid, actor_label,
      announcement_group_wid, response_classes_json, answers_json,
      starts_at, timezone, close_at, cleanup_at, group_title,
      calendar_duration_minutes, subgroup_chat_id, subgroup_title,
      created_at, updated_at, error${hasSpan ? ', ends_at, span_kind' : ''}
      ${hasLifecycleCompleteAt ? ', lifecycle_complete_at' : ''}
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      ${hasSpan ? ', ?, ?' : ''}${hasLifecycleCompleteAt ? ', ?' : ''})`,
    input.id,
    'scope-1',
    input.profileId,
    `profile-revision-${input.profileId}`,
    input.profileId,
    input.origin ?? 'created',
    input.eventStatus,
    input.groupLifecycleStatus,
    input.calendarStatus,
    'identity-creator',
    'creator@c.us',
    'Creator',
    input.announcementGroupWid ?? null,
    '[]',
    '{}',
    '2026-07-11T09:00:00.000Z',
    'Europe/Lisbon',
    '2026-07-10T23:30:00.000Z',
    '2026-07-12T09:00:00.000Z',
    `Event ${input.id}`,
    180,
    input.subgroupChatId ?? null,
    input.subgroupTitle ?? null,
    '2026-07-10T10:00:00.000Z',
    '2026-07-10T10:00:00.000Z',
    input.error ?? null,
    ...(hasSpan ? ['2026-07-11T12:00:00.000Z', 'day_trip'] : []),
    ...(hasLifecycleCompleteAt ? ['2026-07-11T12:00:00.000Z'] : [])
  );
}

function insertPrePollReplacementEvent(
  db: ReturnType<typeof eventsDatabase>,
  event: NewStoredEventRecord
): void {
  db.run(
    `INSERT INTO event_records (
      id, scope_id, profile_id, profile_revision, profile_label, origin,
      event_status, group_lifecycle_status, calendar_status, calendar_id,
      calendar_ownership_status, actor_identity_id, actor_wid, actor_label,
      announcement_group_wid, poll_wa_msg_id, poll_question, poll_options_json,
      response_classes_json, answers_json, starts_at, starts_at_utc, timezone,
      close_at, cleanup_at, group_title, calendar_duration_minutes,
      subgroup_chat_id, subgroup_title, created_at, updated_at, error
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    event.id,
    event.scopeId,
    event.profileId,
    event.profileRevision,
    event.profileLabel,
    event.origin,
    event.eventStatus,
    event.groupLifecycleStatus,
    event.calendarStatus,
    event.calendarId ?? null,
    event.calendarOwnershipStatus,
    event.actorIdentityId,
    event.actorWid,
    event.actorLabel,
    event.announcementGroupWid ?? null,
    event.pollWaMsgId ?? null,
    event.pollQuestion ?? null,
    JSON.stringify(event.pollOptions),
    JSON.stringify(event.responseClasses),
    JSON.stringify(event.answers),
    event.startsAt,
    event.startsAtUtc || event.startsAt,
    event.timezone,
    event.closeAt,
    event.cleanupAt,
    event.groupTitle,
    event.calendarDurationMinutes,
    event.subgroupChatId ?? null,
    event.subgroupTitle ?? null,
    event.createdAt,
    event.updatedAt,
    event.error ?? null
  );
}

function insertPreAttendanceLifecycleEvent(
  db: ReturnType<typeof eventsDatabase>,
  event: NewStoredEventRecord
): void {
  const available = new Set(
    db.all<{ name: string }>('PRAGMA table_info(event_records)').map((column) => column.name)
  );
  const entries: Array<[string, string | number | null]> = [
    ['id', event.id],
    ['scope_id', event.scopeId],
    ['group_id', event.groupId ?? null],
    ['group_wid', event.groupWid ?? null],
    ['profile_id', event.profileId],
    ['profile_revision', event.profileRevision],
    ['profile_label', event.profileLabel],
    ['origin', event.origin],
    ['event_status', event.eventStatus],
    ['group_lifecycle_status', event.groupLifecycleStatus],
    ['calendar_status', event.calendarStatus],
    ['calendar_id', event.calendarId ?? null],
    ['calendar_ownership_status', event.calendarOwnershipStatus],
    ['actor_identity_id', event.actorIdentityId],
    ['actor_wid', event.actorWid],
    ['actor_label', event.actorLabel],
    ['announcement_group_wid', event.announcementGroupWid ?? null],
    ['poll_wa_msg_id', event.pollWaMsgId ?? null],
    ['poll_generation', event.pollGeneration ?? (event.pollWaMsgId ? 1 : 0)],
    ['poll_close_cutoff_at', event.pollCloseCutoffAt ?? null],
    ['poll_question', event.pollQuestion ?? null],
    ['poll_options_json', JSON.stringify(event.pollOptions)],
    ['response_classes_json', JSON.stringify(event.responseClasses)],
    ['answers_json', JSON.stringify(event.answers)],
    ['event_location_json', event.eventLocation ? JSON.stringify(event.eventLocation) : null],
    ['starts_at', event.startsAt],
    ['starts_at_utc', event.startsAtUtc ?? event.startsAt],
    ['ends_at', event.endsAt ?? '2026-07-11T12:00:00.000Z'],
    ['lifecycle_complete_at', event.lifecycleCompleteAt ?? '2026-07-11T12:00:00.000Z'],
    ['span_kind', event.spanKind ?? 'day_trip'],
    ['timezone', event.timezone],
    ['local_date', event.localDate ?? null],
    ['local_time', event.localTime ?? null],
    ['place', event.place ?? null],
    ['style', null],
    ['close_at', event.closeAt],
    ['cleanup_at', event.cleanupAt],
    ['group_title', event.groupTitle],
    ['calendar_duration_minutes', event.calendarDurationMinutes],
    ['calendar_location', event.calendarLocation ?? null],
    ['calendar_description', event.calendarDescription ?? null],
    ['subgroup_chat_id', event.subgroupChatId ?? null],
    ['subgroup_title', event.subgroupTitle ?? null],
    ['created_at', event.createdAt],
    ['updated_at', event.updatedAt],
    ['closed_at', event.closedAt ?? null],
    ['cleaned_at', event.cleanedAt ?? null],
    ['cancelled_at', event.cancelledAt ?? null],
    ['cancelled_by_wid', event.cancelledByWid ?? null],
    ['cancelled_by_label', event.cancelledByLabel ?? null],
    ['cancel_reason', event.cancelReason ?? null],
    ['error', event.error ?? null],
    ['provisioning_recovery_generation', event.provisioningRecoveryGeneration ?? null],
    ['provisioning_recovery_attempt', event.provisioningRecoveryAttempt ?? null],
    ['provisioning_recovery_next_run_at', event.provisioningRecoveryNextRunAt ?? null],
    ['provisioning_recovery_halted_at', event.provisioningRecoveryHaltedAt ?? null]
  ];
  const applicableEntries = entries.filter(([column]) => available.has(column));
  db.run(
    `INSERT INTO event_records (${applicableEntries.map(([column]) => column).join(', ')})
     VALUES (${applicableEntries.map(() => '?').join(', ')})`,
    ...applicableEntries.map(([, value]) => value)
  );
}

function insertMigrationFixture(
  db: ReturnType<typeof eventsDatabase>,
  id: string,
  eventStatus: EventStatus,
  groupLifecycleStatus: EventGroupLifecycleStatus,
  error?: string
): void {
  if (db.all<{ name: string }>('PRAGMA table_info(event_records)')
    .some((column) => column.name === 'calendar_id')) {
    insertEvent(db, migrationEvent(id, eventStatus, groupLifecycleStatus, error));
    return;
  }
  insertPreCalendarOwnershipEvent(db, {
    id,
    profileId: 'climbing',
    eventStatus,
    groupLifecycleStatus,
    calendarStatus: eventStatus === 'cancelled' || eventStatus === 'failed' ? 'hidden' : 'included',
    ...(error ? { error } : {})
  });
}

function migrationEvent(
  id: string,
  eventStatus: EventStatus = 'active',
  groupLifecycleStatus: EventGroupLifecycleStatus = 'poll_open',
  error?: string
): NewStoredEventRecord {
  const now = '2026-07-10T10:00:00.000Z';
  return {
    id,
    scopeId: 'scope-1',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus,
    groupLifecycleStatus,
    calendarStatus: eventStatus === 'cancelled' || eventStatus === 'failed' ? 'hidden' : 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: 'identity-creator',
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
}
