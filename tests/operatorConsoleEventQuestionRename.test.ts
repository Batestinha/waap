import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from './fixtures/historicalDatabase';
import { parseEventsConfig, type EventsConfig } from '../.cache/official-plugin-tests/community-events/src/config';
import { eventsDatabases, EVENTS_PLUGIN_ID } from '../.cache/official-plugin-tests/community-events/src/manifest';
import { eventProfileQuestionSchemaRevision } from '../.cache/official-plugin-tests/community-events/src/profileRevision';
import {
  beginEventQuestionKeyRename,
  eventsDatabase,
  getEvent,
  insertEvent,
  listPendingEventQuestionKeyRenames,
  settleEventQuestionKeyRename,
  updateEventStructuredData,
  type NewStoredEventRecord
} from '../.cache/official-plugin-tests/community-events/src/store';
import { recoverEventQuestionKeyRenames } from '../.cache/official-plugin-tests/community-events/src/questionKeyRenameRecovery';
import { EventsConsoleOperations } from '../.cache/official-plugin-tests/community-events/src/consoleOperations';
import { consoleUnitFixture, installEventsConsoleFixture } from './eventsConsoleFixture';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

/** The shared plugin operation route's service call, as the removed per-plugin service methods made it. */
function pluginCall(service: { pluginOperation(input: { pluginId: string; operation: string; payload: unknown }, runtime: { runtimeBindingId: string }): Promise<unknown> },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answer's shape is the pinned plugin's.
  pluginId: string, operation: string, payload: Record<string, unknown>): Promise<any> {
  return service.pluginOperation({ pluginId, operation, payload }, { runtimeBindingId: payload.runtimeBindingId as string });
}


const roots: string[] = [];
const registries: PluginDatabaseRegistry[] = [];

describe('operator-console event question key rename', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('rewrites every exact profile reference and migrates only matching stored answers', async () => {
    const fixture = await renameFixture();
    const expectedProfile = fixture.config.eventProfiles[0]!;

    const placeRename = await pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'place',
      newKey: 'location',
      expectedProfile,
      confirm: true
    });

    expect(placeRename.migratedEvents).toBe(1);
    expect(placeRename.profile.questions.map((question: { key: string }) => question.key)).toContain('location');
    expect(placeRename.profile.questions.map((question: { key: string }) => question.key)).not.toContain('place');
    expect(placeRename.profile.location).toEqual({ source: 'question', questionKey: 'location' });
    expect(JSON.stringify(placeRename.profile)).not.toContain('{place}');
    for (const template of profileTemplates(placeRename.profile)) {
      expect(template).toContain('{location}');
      expect(template).toContain('{startDate}');
    }
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      location: 'Sintra',
      startDate: '2026-08-10'
    });
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('place');
    expect(getEvent(fixture.db, 'other-scope-event')?.answers).toHaveProperty('place', 'Ericeira');
    expect(getEvent(fixture.db, 'other-profile-event')?.answers).toHaveProperty('place', 'Cascais');

    const dateRename = await pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'startDate',
      newKey: 'eventDate',
      expectedProfile: placeRename.profile,
      confirm: true
    });

    expect(dateRename.profile.startsAtDateQuestionKey).toBe('eventDate');
    expect(dateRename.profile.questions).toContainEqual(expect.objectContaining({
      key: 'eventDate',
      type: 'date'
    }));
    expect(JSON.stringify(dateRename.profile)).not.toContain('{startDate}');
    for (const template of profileTemplates(dateRename.profile)) {
      expect(template).toContain('{location}');
      expect(template).toContain('{eventDate}');
    }
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      location: 'Sintra',
      eventDate: '2026-08-10'
    });
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('startDate');
    // The stored config keeps wording as localized text; the plugin reads it back resolved.
    expect(parseEventsConfig(fixture.currentConfig()).eventProfiles[0]).toEqual(dateRename.profile);
    expect(fixture.updateMany).toHaveBeenCalledTimes(2);
    expect(fixture.auditCreate).toHaveBeenCalledTimes(2);
  });

  it('rolls back answer changes when the config CAS loses a race', async () => {
    const fixture = await renameFixture();
    fixture.failNextCas();

    await expect(pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'style',
      newKey: 'activity',
      expectedProfile: fixture.config.eventProfiles[0],
      confirm: true
    })).rejects.toMatchObject({ statusCode: 409 });

    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({ style: 'Bouldering' });
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('activity');
    expect(fixture.currentConfig()).toEqual(fixture.config);
    expect(fixture.auditCreate).not.toHaveBeenCalled();
  });

  it('rewrites condition subjects as well as ordinary template variables', async () => {
    const fixture = await renameFixture();

    const result = await pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'startTime',
      newKey: 'departureTime',
      expectedProfile: fixture.config.eventProfiles[0],
      confirm: true
    });

    expect(result.profile.startsAtTimeQuestionKey).toBe('departureTime');
    expect(result.profile.poll.titleTemplate).toContain('{{#if departureTime}} at {departureTime}{{/if}}');
    expect(result.profile.poll.titleTemplate).not.toContain('startTime');
    expect(getEvent(fixture.db, 'matching-event')?.answers).toHaveProperty('departureTime', '10:00');
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('startTime');
  });

  it.each(['weekday', 'profileId', 'eventId', 'calendarSubscriptionUrl', 'weatherSummary'])(
    'rejects renaming an answer to reserved system template token %s before expansion',
    async (newKey) => {
      const fixture = await renameFixture();

      await expect(pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
        runtimeBindingId: 'runtime-1',
        unitId: 'scope-1',
        profileId: 'climbing',
        oldKey: 'style',
        newKey,
        expectedProfile: fixture.config.eventProfiles[0],
        confirm: true
      })).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining(`question key ${newKey} is reserved for system template data`)
      });

      expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({ style: 'Bouldering' });
      expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty(newKey);
      expect(fixture.currentConfig()).toEqual(fixture.config);
      expect(fixture.updateMany).not.toHaveBeenCalled();
      expect(fixture.auditCreate).not.toHaveBeenCalled();
      expect(listPendingEventQuestionKeyRenames(fixture.db)).toEqual([]);
    }
  );

  it('surfaces backend schema rejection in the profile builder without duplicating token rules', async () => {
    // Since 12-01 the host has no Community Events profile builder: the plugin edits its profiles in the
    // generic structured-list editor, whose rename field posts to the plugin's own rename operation. Since 12-09
    // (structured-list v2) the editor's fields live in builders/structuredList/.
    const builders = path.resolve('src/platform/operatorConsole/client/src/builders');
    const source = await readFile(path.join(builders, 'structuredList/fields.tsx'), 'utf8');
    const start = source.indexOf('function RenameValue(');
    const end = source.indexOf('\n}\n', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const renameFlow = source.slice(start, end);

    expect(renameFlow).toContain("await api(url, { method: 'POST'");
    expect(renameFlow).toContain('catch (reason) { toast.error(errorMessage(reason)); }');
    expect(renameFlow).not.toContain('EVENT_SYSTEM_TEMPLATE_TOKENS');
    for (const file of ['StructuredListEditor.tsx', 'structuredList/fields.tsx']) {
      expect(await readFile(path.join(builders, file), 'utf8')).not.toContain('EVENT_SYSTEM_TEMPLATE_TOKENS');
    }
  });

  it('rejects stored-answer collisions without changing config or any event', async () => {
    const fixture = await renameFixture();
    fixture.db.run(
      'UPDATE event_records SET answers_json = ? WHERE id = ?',
      JSON.stringify({
        place: 'Sintra',
        startDate: '2026-08-10',
        startTime: '10:00',
        style: 'Bouldering',
        activity: 'Sport'
      }),
      'matching-event'
    );

    await expect(pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'style',
      newKey: 'activity',
      expectedProfile: fixture.config.eventProfiles[0],
      confirm: true
    })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already contains both style and activity')
    });

    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      style: 'Bouldering',
      activity: 'Sport'
    });
    expect(fixture.currentConfig()).toEqual(fixture.config);
    expect(fixture.updateMany).not.toHaveBeenCalled();
  });

  it('keeps concurrent event writes readable by both keys until the journal contracts', async () => {
    const fixture = await renameFixture();
    const oldProfile = fixture.currentConfig().eventProfiles[0]!;
    const oldProfileRevision = eventProfileQuestionSchemaRevision(oldProfile);
    const newProfileRevision = renamedProfileRevision(oldProfile, 'style', 'activity');
    const rename = beginEventQuestionKeyRename(fixture.db, {
      operationId: 'rename-concurrent-writes',
      scopeId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'style',
      newKey: 'activity',
      oldProfileRevision,
      newProfileRevision,
      createdAt: '2026-08-04T10:00:00.000Z',
      leaseExpiresAt: '2026-08-04T10:05:00.000Z'
    });

    expect(rename.migratedEventCount).toBe(1);
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      style: 'Bouldering',
      activity: 'Bouldering'
    });

    insertEvent(fixture.db, eventFixture({
      id: 'concurrent-insert',
      answers: {
        place: 'Cascais',
        startDate: '2026-08-11',
        startTime: '11:00',
        style: 'Sport'
      }
    }));
    expect(getEvent(fixture.db, 'concurrent-insert')?.answers).toMatchObject({
      style: 'Sport',
      activity: 'Sport'
    });

    fixture.db.run(
      'UPDATE event_records SET answers_json = ? WHERE id = ?',
      JSON.stringify({ place: 'Sintra', startDate: '2026-08-10', startTime: '10:00', activity: 'Lead' }),
      'matching-event'
    );
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      style: 'Lead',
      activity: 'Lead'
    });
    expect(() => fixture.db.run(
      'UPDATE event_records SET answers_json = ? WHERE id = ?',
      JSON.stringify({ style: 'Bouldering', activity: 'Sport' }),
      'matching-event'
    )).toThrow(/divergent answers/);

    settleEventQuestionKeyRename(fixture.db, {
      operationId: rename.operationId,
      authority: 'new',
      authorityRevision: newProfileRevision,
      settledAt: '2026-08-04T10:01:00.000Z'
    });
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({ activity: 'Lead' });
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('style');
    expect(getEvent(fixture.db, 'concurrent-insert')?.answers).toMatchObject({ activity: 'Sport' });
    expect(getEvent(fixture.db, 'concurrent-insert')?.answers).not.toHaveProperty('style');
    expect(listPendingEventQuestionKeyRenames(fixture.db)).toEqual([]);
    expect(fixture.db.all<{ revision: string }>(
      `SELECT revision
         FROM event_profile_retired_revisions
        WHERE scope_id = ? AND profile_id = ?
        ORDER BY revision`,
      'scope-1',
      'climbing'
    )).toEqual([{ revision: oldProfileRevision }]);

    const current = getEvent(fixture.db, 'matching-event')!;
    expect(() => updateEventStructuredData(fixture.db, {
      eventId: current.id,
      profileRevision: oldProfileRevision,
      pollQuestion: current.pollQuestion ?? current.groupTitle,
      pollOptions: current.pollOptions,
      responseClasses: current.responseClasses,
      answers: {
        place: 'Sintra',
        startDate: '2026-08-10',
        startTime: '10:00',
        style: 'Stale edit'
      },
      startsAt: current.startsAt,
      startsAtUtc: current.startsAtUtc ?? current.startsAt,
      timezone: current.timezone,
      localDate: current.localDate ?? '2026-08-10',
      ...(current.localTime ? { localTime: current.localTime } : {}),
      ...(current.place ? { place: current.place } : {}),
      closeAt: current.closeAt,
      cleanupAt: current.cleanupAt,
      groupTitle: current.groupTitle,
      calendarDurationMinutes: current.calendarDurationMinutes,
      ...(current.calendarLocation ? { calendarLocation: current.calendarLocation } : {}),
      ...(current.calendarDescription ? { calendarDescription: current.calendarDescription } : {}),
      expectedUpdatedAt: current.updatedAt,
      updatedAt: '2026-08-04T10:02:00.000Z'
    })).toThrow(/event profile revision is stale/);
    expect(getEvent(fixture.db, 'matching-event')?.answers).toHaveProperty('activity', 'Lead');
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('style');

    expect(() => insertEvent(fixture.db, eventFixture({
      id: 'delayed-old-profile-insert',
      profileRevision: oldProfileRevision,
      answers: {
        place: 'Mafra',
        startDate: '2026-08-12',
        startTime: '12:00',
        style: 'Bouldering'
      }
    }))).toThrow(/event profile revision is stale/);
    expect(getEvent(fixture.db, 'delayed-old-profile-insert')).toBeUndefined();
  });

  it('recovers a committed config update when the database client loses the response', async () => {
    const fixture = await renameFixture();
    fixture.commitThenThrowNextCas();

    const result = await pluginCall(fixture.operations, 'official.community-events', 'renameOfficialEventProfileQuestion', {
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'style',
      newKey: 'activity',
      expectedProfile: fixture.config.eventProfiles[0],
      confirm: true
    });

    expect(result.ok).toBe(true);
    expect(fixture.currentConfig().eventProfiles[0]?.questions.map((question) => question.key)).toContain('activity');
    expect(getEvent(fixture.db, 'matching-event')?.answers).toHaveProperty('activity', 'Bouldering');
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('style');
    expect(listPendingEventQuestionKeyRenames(fixture.db)).toEqual([]);
    expect(fixture.auditCreate).toHaveBeenCalledTimes(1);
  });

  it('leaves expanded answers untouched on config-read failure and converges on retry', async () => {
    const fixture = await renameFixture();
    const oldProfile = fixture.currentConfig().eventProfiles[0]!;
    beginEventQuestionKeyRename(fixture.db, {
      operationId: 'rename-startup-recovery',
      scopeId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'style',
      newKey: 'activity',
      oldProfileRevision: eventProfileQuestionSchemaRevision(oldProfile),
      newProfileRevision: renamedProfileRevision(oldProfile, 'style', 'activity'),
      createdAt: '2026-08-04T08:00:00.000Z',
      leaseExpiresAt: '2026-08-04T08:05:00.000Z'
    });
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const failedRecovery = await recoverEventQuestionKeyRenames({
      databases: fixture.registry,
      configFor: vi.fn().mockRejectedValue(new Error('config unavailable')),
      pluginId: EVENTS_PLUGIN_ID,
      enqueuePluginJob: queueAdd,
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
    } as never, { now: new Date('2026-08-04T09:00:00.000Z') });

    expect(failedRecovery).toEqual({ settled: 0, scheduled: 1, unresolved: 0 });
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      style: 'Bouldering',
      activity: 'Bouldering'
    });
    expect(listPendingEventQuestionKeyRenames(fixture.db)).toHaveLength(1);

    const newConfigInput = JSON.parse(
      JSON.stringify(fixture.config).split('{style}').join('{activity}')
    ) as EventsConfig;
    newConfigInput.eventProfiles[0]!.questions = newConfigInput.eventProfiles[0]!.questions.map((question) =>
      question.key === 'style' ? { ...question, key: 'activity' } : question
    );
    const newConfig = parseEventsConfig(newConfigInput);
    const auditRecord = vi.fn().mockResolvedValue(undefined);
    const recovered = await recoverEventQuestionKeyRenames({
      databases: fixture.registry,
      configFor: vi.fn().mockResolvedValue(newConfig),
      pluginId: EVENTS_PLUGIN_ID,
      enqueuePluginJob: vi.fn().mockResolvedValue(undefined),
      audit: { record: auditRecord },
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
    } as never, { now: new Date('2026-08-04T09:02:00.000Z') });

    expect(recovered).toEqual({ settled: 1, scheduled: 0, unresolved: 0 });
    expect(getEvent(fixture.db, 'matching-event')?.answers).toHaveProperty('activity', 'Bouldering');
    expect(getEvent(fixture.db, 'matching-event')?.answers).not.toHaveProperty('style');
    expect(listPendingEventQuestionKeyRenames(fixture.db)).toEqual([]);
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      action: 'events.question_key_rename.recovered'
    }));
  });

  it('keeps profile-options inspection read-only while runtime recovery remains audit-owned', async () => {
    const fixture = await renameFixture();
    const profile = fixture.currentConfig().eventProfiles[0]!;
    beginEventQuestionKeyRename(fixture.db, {
      operationId: 'rename-expired-options-read',
      scopeId: 'scope-1',
      profileId: 'climbing',
      oldKey: 'style',
      newKey: 'activity',
      oldProfileRevision: eventProfileQuestionSchemaRevision(profile),
      newProfileRevision: renamedProfileRevision(profile, 'style', 'activity'),
      createdAt: '2026-08-04T08:00:00.000Z',
      leaseExpiresAt: '2026-08-04T08:05:00.000Z'
    });
    const provider = new EventsConsoleOperations({
      openDatabases: () => createPluginDatabaseRegistry({
        rootDir: fixture.rootDir, whatsAppAccountId: 'account-1', pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases, readOnly: true
      })
    } as never);
    const inspect = (provider as unknown as {
      inspectOfficialEventQuestionKeyRenames: (
        context: {
          runtimeBindingId: string;
          whatsAppSessionId: string;
          whatsAppAccountId: string;
        },
        unitId: string,
        config: EventsConfig,
        now: Date
      ) => { warnings: string[] };
    }).inspectOfficialEventQuestionKeyRenames.bind(provider);

    const result = inspect({
      runtimeBindingId: 'runtime-1',
      whatsAppSessionId: 'session-1',
      whatsAppAccountId: 'account-1'
    }, 'scope-1', fixture.currentConfig(), new Date('2026-08-04T09:00:00.000Z'));

    expect(result.warnings).toContainEqual(expect.stringContaining('awaiting audited runtime recovery'));
    expect(listPendingEventQuestionKeyRenames(fixture.db)).toHaveLength(1);
    expect(getEvent(fixture.db, 'matching-event')?.answers).toMatchObject({
      style: 'Bouldering',
      activity: 'Bouldering'
    });
    expect(fixture.auditCreate).not.toHaveBeenCalled();
  });
});

async function renameFixture() {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'event-question-rename-'));
  roots.push(rootDir);
  const options = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: EVENTS_PLUGIN_ID,
    declarations: eventsDatabases,
    packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
  };
  await migratePluginDatabases(options);
  const registry = createPluginDatabaseRegistry(options);
  registries.push(registry);
  const db = eventsDatabase(registry);
  insertEvent(db, eventFixture({ id: 'matching-event' }));
  insertEvent(db, eventFixture({ id: 'other-scope-event', scopeId: 'scope-2', answers: {
    place: 'Ericeira', startDate: '2026-08-10', startTime: '10:00', style: 'Sport'
  } }));
  insertEvent(db, eventFixture({ id: 'other-profile-event', profileId: 'walking', answers: {
    place: 'Cascais', startDate: '2026-08-10', startTime: '10:00', style: 'Walking'
  } }));

  const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
  const config = parseEventsConfig({
    eventProfiles: [{
      ...baseProfile,
      poll: {
        ...baseProfile.poll,
        titleTemplate: '{style} at {place} on {startDate}{{#if startTime}} at {startTime}{{/if}}: {creatorDisplayName}'
      },
      group: {
        ...baseProfile.group,
        titleTemplate: '{style} at {place} on {startDate}'
      },
      eventGroupHint: {
        ...baseProfile.eventGroupHint,
        template: '{style} at {place} on {startDate}: {groupDisplayName}'
      },
      eventEditAnnouncement: {
        enabled: true,
        template: '{editorDisplayName} changed {style} at {place} on {startDate}: {groupDisplayName}'
      },
      calendar: {
        ...baseProfile.calendar,
        titleTemplate: '{style} at {place} on {startDate}',
        descriptionTemplate: '{style} at {place} on {startDate}',
        hint: {
          ...baseProfile.calendar.hint,
          template: '{style} at {place} on {startDate}: {calendarDisplayName}'
        }
      },
      weather: {
        ...baseProfile.weather,
        template: '{style} at {place} on {startDate}: {weatherSummary}'
      }
    }]
  });
  let persistedConfig = config;
  let updatedAt = new Date('2026-08-04T09:00:00.000Z');
  let rejectNextCas = false;
  let commitThenThrow = false;
  const updateMany = vi.fn(async (input: {
    where: { id: string; updatedAt: Date };
    data: { configJson: EventsConfig };
  }) => {
    if (
      rejectNextCas ||
      input.where.id !== 'plugin-instance-1' ||
      input.where.updatedAt.getTime() !== updatedAt.getTime()
    ) {
      rejectNextCas = false;
      return { count: 0 };
    }
    persistedConfig = input.data.configJson;
    updatedAt = new Date(updatedAt.getTime() + 1_000);
    if (commitThenThrow) {
      commitThenThrow = false;
      throw new Error('simulated lost config update response');
    }
    return { count: 1 };
  });
  const auditCreate = vi.fn(async () => ({}));
  const prisma = {
    unit: consoleUnitFixture(),
    runtimeBinding: {
      findUnique: vi.fn(async () => ({
        id: 'runtime-1',
        whatsAppSessionId: 'session-1',
        whatsAppAccountId: 'account-1',
        envFile: null
      }))
    },
    botProfile: {
      findFirst: vi.fn(async () => ({ id: 'scope-1', whatsAppAccountId: 'account-1', parentProfileId: null, timezone: 'UTC' }))
    },
    pluginInstance: {
      findUnique: vi.fn(async () => ({
        id: 'plugin-instance-1',
        configJson: persistedConfig,
        updatedAt
      })),
      updateMany
    },
    waIdentity: {
      upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
    },
    auditLog: { create: auditCreate }
  };
  installEventsConsoleFixture({ resolveConfig: vi.fn(async () => ({ config: persistedConfig })) });
  const operations = new OperatorConsoleOperationsService(prisma as never, {
    WHATSAPP_SESSION_ID: 'session-1',
    RUNTIME_BINDING_ID: 'runtime-1',
    WHATSAPP_ACCOUNT_ID: 'account-1',
    PLUGIN_DATABASE_DIR: rootDir,
    MEDIA_STORAGE_DIR: path.join(rootDir, 'media'),
    APP_BASE_URL: 'http://localhost:3000',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    SECRET_ENCRYPTION_KEY: 'dev-only-change-me-secret-key-material'
  } as never, process.cwd(), {
    identityAddresses: new IdentityAddressTestDouble([{
      wid: 'operator-console@system',
      identityId: 'operator-console-actor'
    }])
  });

  return {
    rootDir,
    registry,
    db,
    config,
    operations: operations as unknown as Omit<OperatorConsoleOperationsService, 'renameOfficialEventProfileQuestion'> &
      Pick<EventsConsoleOperations, 'renameOfficialEventProfileQuestion'>,
    updateMany,
    auditCreate,
    currentConfig: () => persistedConfig,
    failNextCas: () => { rejectNextCas = true; },
    commitThenThrowNextCas: () => { commitThenThrow = true; }
  };
}

function profileTemplates(profile: EventsConfig['eventProfiles'][number]): string[] {
  return [
    profile.poll.titleTemplate,
    profile.group.titleTemplate,
    profile.eventGroupHint.template,
    profile.eventEditAnnouncement.template,
    profile.calendar.titleTemplate!,
    profile.calendar.descriptionTemplate!,
    profile.calendar.hint.template,
    profile.weather.template
  ];
}

function eventFixture(overrides: Partial<NewStoredEventRecord> = {}): NewStoredEventRecord {
  return {
    id: 'matching-event',
    scopeId: 'scope-1',
    profileId: 'climbing',
    profileRevision: eventProfileQuestionSchemaRevision(parseEventsConfig({}).eventProfiles[0]!),
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_closed',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorWid: 'creator@c.us',
    actorLabel: 'Creator',
    pollOptions: [],
    responseClasses: [],
    answers: {
      place: 'Sintra',
      startDate: '2026-08-10',
      startTime: '10:00',
      style: 'Bouldering'
    },
    startsAt: '2026-08-10T09:00:00.000Z',
    startsAtUtc: '2026-08-10T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-09T09:00:00.000Z',
    cleanupAt: '2026-08-12T09:00:00.000Z',
    groupTitle: 'Bouldering at Sintra',
    calendarDurationMinutes: 180,
    createdAt: '2026-08-01T09:00:00.000Z',
    updatedAt: '2026-08-01T09:00:00.000Z',
    ...overrides,
    actorIdentityId: overrides.actorIdentityId ?? 'identity-creator'
  };
}

function renamedProfileRevision(
  profile: EventsConfig['eventProfiles'][number],
  oldKey: string,
  newKey: string
): string {
  return eventProfileQuestionSchemaRevision({
    ...profile,
    questions: profile.questions.map((question) => question.key === oldKey
      ? { ...question, key: newKey }
      : question),
    startsAtDateQuestionKey: profile.startsAtDateQuestionKey === oldKey
      ? newKey
      : profile.startsAtDateQuestionKey,
    startsAtTimeQuestionKey: profile.startsAtTimeQuestionKey === oldKey
      ? newKey
      : profile.startsAtTimeQuestionKey,
    location: profile.location.source === 'question' && profile.location.questionKey === oldKey
      ? { ...profile.location, questionKey: newKey }
      : profile.location
  });
}
