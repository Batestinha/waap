import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../src/platform/config/runtimeConfig';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseValue,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  eventCalendarPublicationConfigFingerprint,
  writePublishAndRecordScopeCalendar
} from '../../../../.cache/official-plugin-tests/community-events/src/calendarStatus';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  discardPreparedScopeCalendar,
  prepareScopeCalendar,
  scopeCalendarPath
} from '../../../../.cache/official-plugin-tests/community-events/src/ics';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  eventsDatabase,
  claimEventCalendarPublication,
  commitEventCalendarLocalGeneration,
  ensureEventCalendarPublicationConfiguration,
  getCalendarPublicationStatus,
  getEventCalendarPublicationGeneration,
  insertEvent,
  listCalendarEvents,
  markEventCalendarPublicationDirty,
  releaseEventCalendarPublicationClaim,
  type EventCalendarStatus,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';

describe('official.community-events authoritative calendar publication', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('blocks before local or remote publication when any event in the scope is unresolved', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-blocked-'));
    const preOwnershipPackageDir = await mkdtemp(path.join(
      os.tmpdir(),
      'community-events-pre-calendar-ownership-'
    ));
    roots.push(rootDir, preOwnershipPackageDir);
    const sourceMigrationDir = path.resolve(
      '.cache/official-plugin-tests/community-events/migrations/events'
    );
    const preOwnershipMigrationDir = path.join(preOwnershipPackageDir, 'migrations', 'events');
    await mkdir(preOwnershipMigrationDir, { recursive: true });
    const migrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '028_');
    await Promise.all(migrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preOwnershipMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: preOwnershipPackageDir
    });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    insertPreOwnershipEvent(eventsDatabase(legacyRegistry), 'event-unresolved', 'scope-blocked');
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const config = publicationConfig();
    const appConfig = testAppConfig(rootDir);
    const calendar = config.calendars.find((candidate) => candidate.id === 'events')!;
    const calendarPath = scopeCalendarPath(appConfig, calendar, 'scope-blocked');
    await mkdir(path.dirname(calendarPath), { recursive: true });
    await writeFile(calendarPath, 'sentinel calendar body', 'utf8');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(writePublishAndRecordScopeCalendar({
      appConfig,
      db,
      config,
      scopeId: 'scope-blocked',
      calendarId: 'events'
    })).rejects.toThrow(
      'Calendar publication for scope scope-blocked is blocked until authoritative ownership is assigned for events: event-unresolved.'
    );

    expect(readFileSync(calendarPath, 'utf8')).toBe('sentinel calendar body');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getCalendarPublicationStatus(db, 'scope-blocked', 'events')).toBeUndefined();
  });

  it('publishes only assigned matching-calendar events from the exact scope', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-exact-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-match', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    insertEvent(db, eventRecord('evt-cancel', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned',
      eventStatus: 'cancelled',
      calendarStatus: 'cancelled'
    }));
    insertEvent(db, eventRecord('evt-archive', {
      calendarId: 'archive',
      calendarOwnershipStatus: 'assigned'
    }));
    insertEvent(db, eventRecord('evt-other-scope', {
      scopeId: 'scope-other',
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    insertEvent(db, eventRecord('evt-hidden', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned',
      eventStatus: 'failed',
      calendarStatus: 'hidden'
    }));
    insertEvent(db, eventRecord('evt-none', {
      calendarId: null,
      calendarOwnershipStatus: 'none'
    }));
    const config = twoCalendarConfig();
    const appConfig = testAppConfig(rootDir);

    await expect(writePublishAndRecordScopeCalendar({
      appConfig,
      db,
      config,
      scopeId: 'scope-target',
      calendarId: 'events'
    })).resolves.toBeUndefined();

    expect(listCalendarEvents(db, 'scope-target', 'events').map((event) => event.id))
      .toEqual(['evt-cancel', 'evt-match']);
    const calendar = config.calendars.find((candidate) => candidate.id === 'events')!;
    const calendarPath = scopeCalendarPath(appConfig, calendar, 'scope-target');
    expect(existsSync(calendarPath)).toBe(true);
    const ics = readFileSync(calendarPath, 'utf8');
    expect(ics).toContain('evt-match@official.community-events.whatsapp-bot-platform');
    expect(ics).toContain('evt-cancel@official.community-events.whatsapp-bot-platform');
    for (const excludedId of ['evt-archive', 'evt-other-scope', 'evt-hidden', 'evt-none']) {
      expect(ics).not.toContain(`${excludedId}@official.community-events.whatsapp-bot-platform`);
    }
    expect(getCalendarPublicationStatus(db, 'scope-target', 'events')).toMatchObject({
      generation: expect.any(Number),
      generatedEventCount: 2,
      publicationEnabled: false,
      attempted: false
    });
  });

  it('serializes cross-connection writers and makes the newest immutable body win locally, remotely, and in status', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-race-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const firstRegistry = createPluginDatabaseRegistry(migrationOptions);
    const secondRegistry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(firstRegistry, secondRegistry);
    const firstDb = eventsDatabase(firstRegistry);
    const secondDb = eventsDatabase(secondRegistry);
    insertEvent(firstDb, eventRecord('evt-race', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned',
      calendarDescription: 'old-generation-description'
    }));
    const config = publicationConfig();
    const appConfig = testAppConfig(rootDir);

    let releaseFirstPost!: () => void;
    let markFirstPostStarted!: () => void;
    const firstPostStarted = new Promise<void>((resolve) => {
      markFirstPostStarted = resolve;
    });
    const firstPostRelease = new Promise<void>((resolve) => {
      releaseFirstPost = resolve;
    });
    const postedBodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const requestBody = init?.body;
      expect(requestBody).toBeInstanceOf(URLSearchParams);
      postedBodies.push((requestBody as URLSearchParams).get('ics_body') ?? '');
      const call = postedBodies.length;
      if (call === 1) {
        markFirstPostStarted();
        await firstPostRelease;
      }
      return calendarPublicationResponse(requestBody as URLSearchParams, call === 1 ? 'old-remote' : 'new-remote');
    });
    vi.stubGlobal('fetch', fetchMock);

    const firstWriter = writePublishAndRecordScopeCalendar({
      appConfig,
      db: firstDb,
      config,
      scopeId: 'scope-target',
      calendarId: 'events'
    });
    await firstPostStarted;
    secondDb.run(
      `UPDATE event_records
          SET calendar_description = ?, updated_at = ?
        WHERE id = ?`,
      'new-generation-description',
      '2026-08-07T11:00:00.000Z',
      'evt-race'
    );
    const secondWriter = writePublishAndRecordScopeCalendar({
      appConfig,
      db: secondDb,
      config,
      scopeId: 'scope-target',
      calendarId: 'events'
    });
    releaseFirstPost();
    await Promise.all([firstWriter, secondWriter]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(postedBodies[0]).toContain('old-generation-description');
    expect(postedBodies[0]).not.toContain('new-generation-description');
    expect(postedBodies[1]).toContain('new-generation-description');
    const calendar = config.calendars.find((candidate) => candidate.id === 'events')!;
    const filePath = scopeCalendarPath(appConfig, calendar, 'scope-target');
    expect(readFileSync(filePath, 'utf8')).toBe(postedBodies[1]);
    const state = getEventCalendarPublicationGeneration(firstDb, 'scope-target', 'events');
    expect(state).toMatchObject({
      requestedGeneration: expect.any(Number),
      localGeneration: expect.any(Number),
      completedGeneration: expect.any(Number)
    });
    expect(state!.localGeneration).toBe(state!.requestedGeneration);
    expect(state!.completedGeneration).toBe(state!.requestedGeneration);
    expect(state!.leaseToken).toBeUndefined();
    expect(getCalendarPublicationStatus(firstDb, 'scope-target', 'events')).toMatchObject({
      generation: state!.requestedGeneration,
      targetUpdatedAt: 'new-remote',
      ok: true
    });
    expect((await readdir(path.dirname(filePath))).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  it('retries an uncertain accepted generation with the exact frozen bytes, digest, target, and generation', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-uncertain-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-uncertain', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    const config = publicationConfig();
    const requests: URLSearchParams[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const requestBody = new URLSearchParams((init?.body as URLSearchParams).toString());
      requests.push(requestBody);
      if (requests.length === 1) {
        // The receiver may have committed before the response was lost.
        throw new Error('response lost after receiver commit');
      }
      return calendarPublicationResponse(requestBody, 'retry-confirmed');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir),
      db,
      config,
      scopeId: 'scope-target',
      calendarId: 'events'
    })).resolves.toMatchObject({ ok: false });
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events')).toMatchObject({
      completedGeneration: 0,
      failureCount: 1,
      nextAttemptAt: expect.any(String)
    });
    await expect(writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir),
      db,
      config,
      scopeId: 'scope-target',
      calendarId: 'events',
      requestGeneration: false
    })).resolves.toMatchObject({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requests[1]!.get('generation')).toBe(requests[0]!.get('generation'));
    expect(requests[1]!.get('body_sha256')).toBe(requests[0]!.get('body_sha256'));
    expect(requests[1]!.get('ics_body')).toBe(requests[0]!.get('ics_body'));
    expect(requests[1]!.get('calendar_id')).toBe(requests[0]!.get('calendar_id'));
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events')).toMatchObject({
      documentGeneration: Number(requests[0]!.get('generation')),
      documentBody: requests[0]!.get('ics_body'),
      documentSha256: requests[0]!.get('body_sha256'),
      failureCount: 0
    });
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events')?.nextAttemptAt)
      .toBeUndefined();
  });

  it('retries a frozen generation with the current deployment calendar secret', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-secret-rotation-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-secret-rotation', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    const config = deploymentPublicationConfig();
    const requests: URLSearchParams[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const requestBody = new URLSearchParams((init?.body as URLSearchParams).toString());
      requests.push(requestBody);
      if (requests.length === 1) {
        return new Response(JSON.stringify({ ok: false, message: 'Invalid bot secret' }), {
          status: 401
        });
      }
      return calendarPublicationResponse(requestBody, 'rotated-secret-confirmed');
    }));

    await expect(writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir, 'old-deployment-secret'),
      db,
      config,
      scopeId: 'scope-target',
      calendarId: 'events'
    })).resolves.toMatchObject({ ok: false });
    await expect(writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir, 'current-deployment-secret'),
      db,
      config,
      scopeId: 'scope-target',
      calendarId: 'events',
      requestGeneration: false
    })).resolves.toMatchObject({ ok: true });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.get('bot_secret')).toBe('old-deployment-secret');
    expect(requests[1]!.get('bot_secret')).toBe('current-deployment-secret');
    expect(requests[1]!.get('generation')).toBe(requests[0]!.get('generation'));
    expect(requests[1]!.get('body_sha256')).toBe(requests[0]!.get('body_sha256'));
    expect(requests[1]!.get('ics_body')).toBe(requests[0]!.get('ics_body'));
    const state = getEventCalendarPublicationGeneration(db, 'scope-target', 'events');
    expect(state).toBeDefined();
    expect(state!.completedGeneration).toBe(state!.requestedGeneration);
    expect(state?.documentCalendarJson).not.toContain('old-deployment-secret');
    expect(state?.documentCalendarJson).not.toContain('current-deployment-secret');
  });

  it('stops a stale writer instead of reclaiming a generation dirtied by newer configuration', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-config-race-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const firstRegistry = createPluginDatabaseRegistry(migrationOptions);
    const secondRegistry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(firstRegistry, secondRegistry);
    const firstDb = eventsDatabase(firstRegistry);
    const secondDb = eventsDatabase(secondRegistry);
    insertEvent(firstDb, eventRecord('evt-config-race', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    const firstConfig = publicationConfig();
    const secondConfig = parseEventsConfig({
      ...firstConfig,
      calendars: firstConfig.calendars.map((calendar) => ({
        ...calendar,
        label: 'Newer calendar configuration'
      }))
    });

    let releaseFirstPost!: () => void;
    let markFirstPostStarted!: () => void;
    const firstPostStarted = new Promise<void>((resolve) => {
      markFirstPostStarted = resolve;
    });
    const firstPostRelease = new Promise<void>((resolve) => {
      releaseFirstPost = resolve;
    });
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const requestBody = init?.body as URLSearchParams;
      if (fetchMock.mock.calls.length === 1) {
        markFirstPostStarted();
        await firstPostRelease;
      }
      return calendarPublicationResponse(requestBody, 'configuration-race');
    });
    vi.stubGlobal('fetch', fetchMock);

    const staleWriter = writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir),
      db: firstDb,
      config: firstConfig,
      scopeId: 'scope-target',
      calendarId: 'events'
    });
    await firstPostStarted;
    const newerFingerprint = eventCalendarPublicationConfigFingerprint(secondConfig, 'events');
    ensureEventCalendarPublicationConfiguration(secondDb, {
      scopeId: 'scope-target',
      calendarId: 'events',
      fingerprint: newerFingerprint
    });
    releaseFirstPost();

    await expect(staleWriter).rejects.toThrow(
      'Calendar publication configuration changed for scope-target/events; reload the effective configuration before retrying.'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const dirtyState = getEventCalendarPublicationGeneration(firstDb, 'scope-target', 'events');
    expect(dirtyState).toMatchObject({
      requestedConfigFingerprint: newerFingerprint,
      completedGeneration: 0
    });
    expect(dirtyState?.leaseToken).toBeUndefined();
    await expect(writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir),
      db: firstDb,
      config: firstConfig,
      scopeId: 'scope-target',
      calendarId: 'events'
    })).rejects.toThrow(
      'Calendar publication configuration changed for scope-target/events; reload the effective configuration before retrying.'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getEventCalendarPublicationGeneration(firstDb, 'scope-target', 'events'))
      .toMatchObject({ requestedConfigFingerprint: newerFingerprint });

    await expect(writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir),
      db: secondDb,
      config: secondConfig,
      scopeId: 'scope-target',
      calendarId: 'events',
      requestGeneration: false
    })).resolves.toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('backfills existing assigned calendar feeds into fenced recovery during migration 029', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-backfill-'));
    const preFencePackageDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pre-fence-'));
    roots.push(rootDir, preFencePackageDir);
    const sourceMigrationDir = path.resolve('.cache/official-plugin-tests/community-events/migrations/events');
    const preFenceMigrationDir = path.join(preFencePackageDir, 'migrations', 'events');
    await mkdir(preFenceMigrationDir, { recursive: true });
    const migrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '029_');
    await Promise.all(migrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(preFenceMigrationDir, name)
    )));
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({ ...migrationOptions, packageDir: preFencePackageDir });
    const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
    const preFenceEvent = eventRecord('evt-pre-fence', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    });
    // This fixture intentionally targets the pre-029 schema. Production's
    // canonical insert owns only the latest typed schema and must not retain a
    // compatibility branch for old migration snapshots.
    eventsDatabase(legacyRegistry).run(
      `INSERT INTO event_records (
        id, scope_id, group_id, group_wid, profile_id, profile_revision, profile_label, origin,
        event_status, group_lifecycle_status, calendar_status, calendar_id, calendar_ownership_status,
        actor_identity_id, actor_wid, actor_label, poll_options_json, response_classes_json,
        answers_json, starts_at, timezone, close_at, cleanup_at, group_title,
        calendar_duration_minutes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      preFenceEvent.id,
      preFenceEvent.scopeId,
      preFenceEvent.groupId ?? null,
      preFenceEvent.groupWid ?? null,
      preFenceEvent.profileId,
      preFenceEvent.profileRevision,
      preFenceEvent.profileLabel,
      preFenceEvent.origin,
      preFenceEvent.eventStatus,
      preFenceEvent.groupLifecycleStatus,
      preFenceEvent.calendarStatus,
      preFenceEvent.calendarId,
      preFenceEvent.calendarOwnershipStatus,
      preFenceEvent.actorIdentityId,
      preFenceEvent.actorWid,
      preFenceEvent.actorLabel,
      JSON.stringify(preFenceEvent.pollOptions),
      JSON.stringify(preFenceEvent.responseClasses),
      JSON.stringify(preFenceEvent.answers),
      preFenceEvent.startsAt,
      preFenceEvent.timezone,
      preFenceEvent.closeAt,
      preFenceEvent.cleanupAt,
      preFenceEvent.groupTitle,
      preFenceEvent.calendarDurationMinutes,
      preFenceEvent.createdAt,
      preFenceEvent.updatedAt
    );
    legacyRegistry.closeAll();

    await migratePluginDatabases({
      ...migrationOptions,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    });
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    // Migration 029 requests the initial feed, then migration 035 dirties it
    // again because explicit spans change DTEND and event categories, 038 adds
    // the structured event snapshot, and 039 replaces the incomplete
    // album-eligible snapshot with the complete Workspace calendar event set,
    // and 040 republishes with revision-derived ICS sequences.
    expect(getEventCalendarPublicationGeneration(eventsDatabase(registry), 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 5, localGeneration: 0, completedGeneration: 0 });
  });

  it('contains a heartbeat database failure and releases the claim without an uncaught timer error', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-heartbeat-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-heartbeat', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    const originalRun = db.run.bind(db);
    let renewalCount = 0;
    db.run = ((sql: string, ...params: PluginDatabaseValue[]) => {
      if (sql.includes('SET lease_expires_at')) {
        renewalCount += 1;
        if (renewalCount === 2) {
          throw new Error('simulated heartbeat database failure');
        }
      }
      return originalRun(sql, ...params);
    }) as typeof db.run;

    let resolveFetch!: (response: Response) => void;
    let requestBody!: URLSearchParams;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestBody = new URLSearchParams((init?.body as URLSearchParams).toString());
      markFetchStarted();
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }));

    const writer = writePublishAndRecordScopeCalendar({
      appConfig: testAppConfig(rootDir),
      db,
      config: publicationConfig(),
      scopeId: 'scope-target',
      calendarId: 'events'
    });
    await fetchStarted;
    await vi.advanceTimersByTimeAsync(16_000);
    resolveFetch(calendarPublicationResponse(requestBody, 'heartbeat-response'));
    await expect(writer).rejects.toThrow(
      'Calendar publication lease heartbeat failed: simulated heartbeat database failure'
    );
    const state = getEventCalendarPublicationGeneration(db, 'scope-target', 'events');
    expect(state).toMatchObject({ completedGeneration: 0 });
    expect(state?.leaseToken).toBeUndefined();
  });

  it('keeps a generation dirty and the previous local generation intact when the fenced rename rejects', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-rename-failure-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    markEventCalendarPublicationDirty(db, { scopeId: 'scope-rename', calendarId: 'events' });
    const claimed = claimEventCalendarPublication(db, {
      scopeId: 'scope-rename',
      calendarId: 'events',
      leaseToken: 'rename-failure-claim'
    });
    expect(claimed.status).toBe('claimed');
    if (claimed.status !== 'claimed') {
      throw new Error('Expected the publication claim to be acquired.');
    }

    expect(() => commitEventCalendarLocalGeneration(db, claimed.claim, () => {
      throw new Error('simulated rename failure');
    })).toThrow('simulated rename failure');
    expect(getEventCalendarPublicationGeneration(db, 'scope-rename', 'events')).toMatchObject({
      requestedGeneration: 1,
      localGeneration: 0,
      completedGeneration: 0,
      leaseToken: 'rename-failure-claim'
    });
    expect(releaseEventCalendarPublicationClaim(db, claimed.claim)).toBe(true);
  });

  it('uses collision-free temporary paths for the same scoped calendar target', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-temp-'));
    roots.push(rootDir);
    const config = twoCalendarConfig();
    const calendar = config.calendars.find((candidate) => candidate.id === 'events')!;
    const input = {
      appConfig: testAppConfig(rootDir),
      calendar,
      scopeId: 'scope-target',
      body: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'
    };
    const [first, second] = await Promise.all([
      prepareScopeCalendar(input),
      prepareScopeCalendar(input)
    ]);
    expect(first.filePath).toBe(second.filePath);
    expect(first.tempPath).not.toBe(second.tempPath);
    await Promise.all([
      discardPreparedScopeCalendar(first),
      discardPreparedScopeCalendar(second)
    ]);
  });

  it('requires both calendar authorities in dual mode and only Workspace in active mode', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-cutover-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-cutover', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    const services = { call: vi.fn().mockResolvedValue({}) };
    const connectorConfig = {
      ...testAppConfig(rootDir),
      WORKSPACE_CONNECTOR_BASE_URL: 'https://hub.example.test/api',
      WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://auth.example.test/realms/workspace',
      WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'topomare-api',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'wabp-workspace-connector',
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'workspace-production',
      workspaceConnectorOidcClientSecret: 'workspace-connector-secret'
    } as AppConfig;

    await expect(writePublishAndRecordScopeCalendar({
      appConfig: { ...connectorConfig, EVENT_CALENDAR_PUBLICATION_MODE: 'dual' },
      db,
      config: parseEventsConfig({}),
      scopeId: 'scope-target',
      calendarId: 'events',
      services
    })).resolves.toMatchObject({ ok: false, attempted: false });
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ completedGeneration: 0 });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(writePublishAndRecordScopeCalendar({
      appConfig: { ...connectorConfig, EVENT_CALENDAR_PUBLICATION_MODE: 'workspace' },
      db,
      config: parseEventsConfig({}),
      scopeId: 'scope-target',
      calendarId: 'events',
      requestGeneration: false,
      services
    })).resolves.toMatchObject({ ok: true, endpointUrl: 'workspace-connector' });
    expect(fetchMock).not.toHaveBeenCalled();
    const state = getEventCalendarPublicationGeneration(db, 'scope-target', 'events');
    expect(state?.completedGeneration).toBe(state?.requestedGeneration);
  });

  it('dirties the authoritative generation in the same transaction as each render-affecting row mutation', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-trigger-'));
    roots.push(rootDir);
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-trigger', {
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    }));
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 1 });

    db.run('UPDATE event_records SET calendar_description = ? WHERE id = ?', 'changed', 'evt-trigger');
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 2 });
    db.run("UPDATE event_records SET calendar_status = 'hidden' WHERE id = ?", 'evt-trigger');
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 3 });
    db.run('UPDATE event_records SET error = ? WHERE id = ?', 'hidden-only change', 'evt-trigger');
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 3 });
    db.run("UPDATE event_records SET calendar_status = 'included' WHERE id = ?", 'evt-trigger');
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 4 });
    db.run('DELETE FROM event_records WHERE id = ?', 'evt-trigger');
    expect(getEventCalendarPublicationGeneration(db, 'scope-target', 'events'))
      .toMatchObject({ requestedGeneration: 5 });
  });
});

function calendarPublicationResponse(requestBody: URLSearchParams, updatedAt: string): Response {
  return new Response(JSON.stringify({
    stat: 'ok',
    result: {
      scope_id: 'scope-target',
      calendar_id: 'events',
      generation: Number(requestBody.get('generation')),
      body_sha256: requestBody.get('body_sha256'),
      subscription_url: 'https://calendar.example/events.ics',
      updated_on: updatedAt
    }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function insertPreOwnershipEvent(
  db: ReturnType<typeof eventsDatabase>,
  id: string,
  scopeId: string
): void {
  db.run(
    `INSERT INTO event_records (
      id, scope_id, profile_id, profile_revision, profile_label, origin,
      event_status, group_lifecycle_status, calendar_status,
      actor_identity_id, actor_wid, actor_label,
      response_classes_json, answers_json,
      starts_at, timezone, close_at, cleanup_at, group_title,
      calendar_duration_minutes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    scopeId,
    'climbing',
    'profile-revision-legacy',
    'Climbing',
    'created',
    'active',
    'poll_open',
    'included',
    'identity-creator',
    'creator@c.us',
    'Creator',
    '[]',
    '{}',
    '2026-08-08T09:00:00.000Z',
    'Europe/Lisbon',
    '2026-08-07T23:30:00.000Z',
    '2026-08-10T09:00:00.000Z',
    'Legacy unresolved event',
    180,
    '2026-08-07T10:00:00.000Z',
    '2026-08-07T10:00:00.000Z'
  );
}

function eventRecord(
  id: string,
  overrides: Partial<NewStoredEventRecord> & Pick<
    NewStoredEventRecord,
    'calendarId' | 'calendarOwnershipStatus'
  >
): NewStoredEventRecord {
  const calendarStatus: EventCalendarStatus = overrides.calendarStatus ?? 'included';
  return {
    id,
    scopeId: 'scope-target',
    profileId: 'climbing',
    profileRevision: `profile-revision-${id}`,
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus,
    actorIdentityId: `identity-${id}`,
    actorWid: `${id}@c.us`,
    actorLabel: id,
    pollOptions: [],
    responseClasses: [],
    answers: {},
    startsAt: '2026-08-08T09:00:00.000Z',
    startsAtUtc: '2026-08-08T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-07T23:30:00.000Z',
    cleanupAt: '2026-08-10T09:00:00.000Z',
    groupTitle: id,
    calendarDurationMinutes: 180,
    createdAt: '2026-08-07T10:00:00.000Z',
    updatedAt: '2026-08-07T10:00:00.000Z',
    ...overrides
  };
}

function twoCalendarConfig(): ReturnType<typeof parseEventsConfig> {
  const base = parseEventsConfig({});
  const events = base.calendars[0]!;
  return parseEventsConfig({
    ...base,
    calendars: [
      events,
      {
        ...events,
        id: 'archive',
        label: 'Archive',
        directory: 'archive',
        subscriptionToken: 'archive-token'
      }
    ]
  });
}

function publicationConfig(): ReturnType<typeof parseEventsConfig> {
  const base = parseEventsConfig({});
  return parseEventsConfig({
    ...base,
    calendars: base.calendars.map((calendar) => ({
      ...calendar,
      publication: {
        ...calendar.publication,
        enabled: true,
        endpointUrl: 'https://calendar.example/publish'
      }
    }))
  });
}

function deploymentPublicationConfig(): ReturnType<typeof parseEventsConfig> {
  return publicationConfig();
}

function testAppConfig(
  rootDir: string,
  calendarPublicationSecret = 'test-calendar-publication-secret'
): AppConfig {
  return {
    PLUGIN_DATABASE_DIR: rootDir,
    WHATSAPP_ACCOUNT_ID: 'account-1',
    piwigoCalendarPublicationSecret: calendarPublicationSecret,
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    topomareWabpGalleryServiceOidcClientSecret: ''
  } as AppConfig;
}
