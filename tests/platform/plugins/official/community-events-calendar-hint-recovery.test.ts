import { bindHostPluginJobs } from './testUtils';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../src/platform/config/runtimeConfig';
import { I18nService } from '../../../../src/platform/i18n';
import { logger } from '../../../../src/platform/logging/logger';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginDataStore } from './testUtils';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities } from '../../../../src/platform/transport/transportTypes';
import { sendEventCalendarHint } from '../../../../.cache/official-plugin-tests/community-events/src/calendarHint';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  createEventsHooks,
  recoverEventAnnouncementDeliveryJobs
} from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import {
  eventsDatabases,
  eventsManifest,
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  eventsDatabase,
  getEventAnnouncementDeliveryClaim,
  insertEvent,
  listEventAnnouncementMessages,
  recordCalendarPublicationStatus,
  type NewStoredEventRecord,
  type StoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';

describe('official.community-events durable calendar-hint recovery', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('persists an unavailable hint without scheduling retry jobs while publication is unhealthy', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'unexpected' });

    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    expect(sendText).not.toHaveBeenCalled();
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({
      status: 'pending',
      error: 'subscription_url_unavailable',
      calendarHintIntent: {
        trigger: 'poll_published',
        calendarId: 'events',
        locale: 'en',
        timezone: 'Europe/Lisbon',
        expectedEventUpdatedAt: fixture.event.updatedAt
      }
    });
    expect(fixture.db.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '034_durable_calendar_hint_intents.sql'
    )).toBeDefined();

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);
    expect(fixture.queueAdd).not.toHaveBeenCalled();
  });

  it('does not treat an ok publication without a hosted URL as recoverable', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'must-not-send' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordCalendarPublicationStatus(fixture.db, {
      scopeId: fixture.event.scopeId,
      calendarId: 'events',
      generation: 1,
      generatedAt: '2026-08-15T12:01:00.000Z',
      generatedEventCount: 1,
      publication: {
        enabled: true,
        generation: 1,
        attempted: true,
        ok: true,
        endpointUrl: 'https://calendar.example/publish',
        feedId: 'events',
        label: 'Events',
        updatedAt: '2026-08-15T12:01:00.000Z'
      }
    });

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);

    expect(fixture.queueAdd).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'pending' });
  });

  it('recovers one healthy publication with the frozen key and never sends it twice', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'calendar-hint-recovered' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordHealthyPublication(fixture);

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    expect(fixture.queueAdd).toHaveBeenCalledTimes(1);
    const actions = await runCalendarHintRecoveryJob(fixture);

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'events.announcement_delivery.settled'
    }));
    expect(sendText).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledWith(
      'announce@g.us',
      'Calendar: https://calendar.example/events.ics?token=hosted-token',
      { requiredProviderId: 'whatsmeow', idempotencyKey: `community-events:calendar_hint:${fixture.event.id}:initial` }
    );
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({
      status: 'sent',
      messageId: 'calendar-hint-recovered'
    });
    expect(listEventAnnouncementMessages(fixture.db, fixture.event.id)).toContainEqual(
      expect.objectContaining({
        kind: 'calendar_hint',
        deliveryKey: 'initial',
        messageId: 'calendar-hint-recovered'
      })
    );

    fixture.queueAdd.mockClear();
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);
    expect(fixture.queueAdd).not.toHaveBeenCalled();
    await runCalendarHintRecoveryJob(fixture);
    expect(sendText).toHaveBeenCalledOnce();
  });

  it('recovers through the supported bot-hosted fallback when hosted publication is unavailable', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'calendar-hint-fallback' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    fixture.config.calendars[0]!.subscriptionToken = 'calendar-token';
    (fixture.appConfig as unknown as Record<string, unknown>).OPERATOR_CONSOLE_PUBLIC_ORIGIN =
      'https://operator.example';

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    await runCalendarHintRecoveryJob(fixture);

    expect(sendText).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledWith(
      'announce@g.us',
      'Calendar: https://operator.example/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
      { requiredProviderId: 'whatsmeow', idempotencyKey: `community-events:calendar_hint:${fixture.event.id}:initial` }
    );
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'sent', messageId: 'calendar-hint-fallback' });
  });

  it('supersedes automatic recovery when its delivery group is no longer enrolled', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'must-not-send' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordHealthyPublication(fixture);
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    fixture.context.coveredGroupsForScope = vi.fn().mockResolvedValue([]);

    const actions = await runCalendarHintRecoveryJob(fixture);

    expect(sendText).not.toHaveBeenCalled();
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'events.announcement_delivery.superseded',
      metadataJson: expect.objectContaining({
        reason: 'calendar-hint target is not exactly one currently covered group for this scope'
      })
    }));
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'plugin.enqueueJob' }));
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'superseded' });
  });

  it('filters an unenrolled pending hint before the recovery queue handoff', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'must-not-send' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordHealthyPublication(fixture);
    fixture.context.coveredGroupsForScope = vi.fn().mockResolvedValue([]);

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);

    expect(fixture.queueAdd).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'superseded' });
  });

  it('supersedes automatic recovery when its delivery group is in OBSERVE mode', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'must-not-send' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordHealthyPublication(fixture);
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    fixture.context.coveredGroupsForScope = vi.fn().mockResolvedValue([
      coveredAnnouncementGroup('OBSERVE')
    ]);

    const actions = await runCalendarHintRecoveryJob(fixture);

    expect(sendText).not.toHaveBeenCalled();
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'events.announcement_delivery.superseded',
      metadataJson: expect.objectContaining({
        reason: 'calendar-hint target is currently managed in OBSERVE mode'
      })
    }));
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'plugin.enqueueJob' }));
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'superseded' });
  });

  it('supersedes a prepared hint when the event revision changes before recovery', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'must-not-send' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    fixture.db.run(
      'UPDATE event_records SET updated_at = ? WHERE id = ?',
      '2026-08-15T12:05:00.000Z',
      fixture.event.id
    );
    recordHealthyPublication(fixture);

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    const actions = await runCalendarHintRecoveryJob(fixture);

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'events.announcement_delivery.superseded',
      metadataJson: expect.objectContaining({
        reason: 'event changed after the calendar-hint intent was prepared'
      })
    }));
    expect(sendText).not.toHaveBeenCalled();
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'plugin.enqueueJob' }));
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'superseded' });
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);
  });

  it('restarts an uncertain materialized hint with the same frozen text and idempotency key', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn()
      .mockRejectedValueOnce(new Error('transport receipt lost'))
      .mockResolvedValueOnce({ messageId: 'calendar-hint-after-restart' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordHealthyPublication(fixture);
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);

    const firstActions = await runCalendarHintRecoveryJob(fixture);
    expect(firstActions).toContainEqual(expect.objectContaining({ type: 'plugin.enqueueJob' }));
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({
      status: 'uncertain',
      text: 'Calendar: https://calendar.example/events.ics?token=hosted-token',
      idempotencyKey: `community-events:calendar_hint:${fixture.event.id}:initial`
    });

    fixture.registry.closeAll();
    const restartedRegistry = createPluginDatabaseRegistry({
      rootDir: fixture.rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    registries.push(restartedRegistry);
    fixture.registry = restartedRegistry;
    fixture.db = eventsDatabase(restartedRegistry);
    fixture.context.databases = restartedRegistry;
    fixture.queueAdd.mockClear();

    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    await runCalendarHintRecoveryJob(fixture);

    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls.map(([, text, options]) => ({ text, options }))).toEqual([
      {
        text: 'Calendar: https://calendar.example/events.ics?token=hosted-token',
        options: { requiredProviderId: 'whatsmeow', idempotencyKey: `community-events:calendar_hint:${fixture.event.id}:initial` }
      },
      {
        text: 'Calendar: https://calendar.example/events.ics?token=hosted-token',
        options: { idempotencyKey: `community-events:calendar_hint:${fixture.event.id}:initial` }
      }
    ]);
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({
      status: 'sent',
      messageId: 'calendar-hint-after-restart'
    });
  });

  it('leaves a raced unhealthy publication pending without creating a retry loop', async () => {
    const fixture = await recoveryFixture();
    roots.push(fixture.rootDir);
    registries.push(fixture.registry);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'must-not-send' });
    fixture.context.sendText = sendText;
    await expect(prepareUnavailableHint(fixture, sendText)).resolves.toBe('skipped');
    recordHealthyPublication(fixture);
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(1);
    recordUnhealthyPublication(fixture);

    const actions = await runCalendarHintRecoveryJob(fixture);

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'events.announcement_delivery.pending'
    }));
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'plugin.enqueueJob' }));
    expect(sendText).not.toHaveBeenCalled();
    expect(getEventAnnouncementDeliveryClaim(
      fixture.db,
      fixture.event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({ status: 'pending', error: 'subscription_url_unavailable' });
    fixture.queueAdd.mockClear();
    await expect(recoverEventAnnouncementDeliveryJobs(fixture.context)).resolves.toBe(0);
    expect(fixture.queueAdd).not.toHaveBeenCalled();
  });
});

interface RecoveryFixture {
  rootDir: string;
  registry: PluginDatabaseRegistry;
  db: ReturnType<typeof eventsDatabase>;
  event: NewStoredEventRecord & StoredEventRecord;
  config: ReturnType<typeof parseEventsConfig>;
  appConfig: AppConfig;
  queueAdd: ReturnType<typeof vi.fn>;
  context: PluginRuntimeContext;
}

async function recoveryFixture(): Promise<RecoveryFixture> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-hint-recovery-'));
  const options = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: EVENTS_PLUGIN_ID,
    declarations: eventsDatabases
  };
  await migratePluginDatabases({
    ...options,
    packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
  });
  const registry = createPluginDatabaseRegistry(options);
  const db = eventsDatabase(registry);
  const base = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
  const profile = base.eventProfiles[0]!;
  const calendar = base.calendars[0]!;
  const config = parseEventsConfig({
    ...base,
    calendars: [{
      ...calendar,
      enabled: true,
      subscriptionToken: '',
      publication: {
        ...calendar.publication,
        enabled: true,
        endpointUrl: 'https://calendar.example/publish'
      }
    }],
    eventProfiles: [{
      ...profile,
      calendar: {
        ...profile.calendar,
        hint: {
          ...profile.calendar.hint,
          enabled: true,
          template: 'Calendar: {calendarSubscriptionUrl}'
        }
      }
    }]
  });
  const event = eventFixture();
  insertEvent(db, event);
  const appConfig = {
    WHATSAPP_ACCOUNT_ID: 'account-1',
    PLUGIN_DATABASE_DIR: rootDir,
    RUNTIME_BINDING_ID: 'runtime-1',
    OPERATOR_CONSOLE_PUBLIC_ORIGIN: ''
  } as unknown as AppConfig;
  const queueAdd = vi.fn().mockResolvedValue(undefined);
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    eventsManifest.messageNamespace,
    eventsManifest.defaultMessages
  );
  const context: PluginRuntimeContext = bindHostPluginJobs({
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    config: appConfig,
    logger,
    audit: { record: vi.fn().mockResolvedValue(undefined) },
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
    databases: registry,
    queue: { add: queueAdd } as never,
    i18n,
    configFor: vi.fn().mockResolvedValue(config),
    enabledFor: vi.fn().mockResolvedValue(true),
    coveredGroupsForScope: vi.fn().mockResolvedValue([coveredAnnouncementGroup('MANAGE')]),
    botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities())
  });
  return { rootDir, registry, db, event, config, appConfig, queueAdd, context };
}

async function prepareUnavailableHint(
  fixture: RecoveryFixture,
  sendText: ReturnType<typeof vi.fn>
) {
  const profile = fixture.config.eventProfiles[0]!;
  return sendEventCalendarHint({
    context: fixture.context,
    runtime: { config: fixture.appConfig, databases: fixture.registry },
    db: fixture.db,
    activeTransport: { sendText },
    trigger: 'poll_published',
    scopeId: fixture.event.scopeId,
    announcementGroupWid: 'announce@g.us',
    event: fixture.event,
    profile,
    calendars: fixture.config.calendars,
    timezone: fixture.event.timezone,
    locale: 'en',
    creatorDisplayName: 'Alice'
  });
}

function recordHealthyPublication(fixture: RecoveryFixture): void {
  recordCalendarPublicationStatus(fixture.db, {
    scopeId: fixture.event.scopeId,
    calendarId: 'events',
    generation: 1,
    generatedAt: '2026-08-15T12:01:00.000Z',
    generatedEventCount: 1,
    publication: {
      enabled: true,
      generation: 1,
      attempted: true,
      ok: true,
      endpointUrl: 'https://calendar.example/publish',
      feedId: 'events',
      label: 'Events',
      subscriptionUrl: 'https://calendar.example/events.ics?token=hosted-token',
      updatedAt: '2026-08-15T12:01:00.000Z'
    }
  });
}

function recordUnhealthyPublication(fixture: RecoveryFixture): void {
  recordCalendarPublicationStatus(fixture.db, {
    scopeId: fixture.event.scopeId,
    calendarId: 'events',
    generation: 2,
    generatedAt: '2026-08-15T12:02:30.000Z',
    generatedEventCount: 1,
    publication: {
      enabled: true,
      generation: 2,
      attempted: true,
      ok: false,
      endpointUrl: 'https://calendar.example/publish',
      feedId: 'events',
      label: 'Events',
      error: 'receiver unavailable'
    }
  });
}

async function runCalendarHintRecoveryJob(fixture: RecoveryFixture) {
  return createEventsHooks(fixture.context, { recoverJobs: false }).onPluginJob!({
    pluginId: EVENTS_PLUGIN_ID,
    scopeId: fixture.event.scopeId,
    receivedAt: new Date('2026-08-15T12:02:00.000Z'),
    jobName: EVENTS_JOBS.announcementDelivery,
    payload: {
      eventId: fixture.event.id,
      kind: 'calendar_hint',
      deliveryKey: 'initial',
      attempt: 0
    },
    runAt: new Date('2026-08-15T12:02:00.000Z')
  });
}

function eventFixture(): NewStoredEventRecord & StoredEventRecord {
  return {
    id: 'event-calendar-hint-recovery',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-1',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: 'identity-alice',
    actorWid: 'alice@c.us',
    actorLabel: 'Alice',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'poll-message',
    pollGeneration: 1,
    pollQuestion: 'Bouldering in Sintra',
    pollOptions: [],
    responseClasses: [],
    answers: { place: 'Sintra', style: 'Bouldering' },
    startsAt: '2026-08-16T09:00:00.000Z',
    startsAtUtc: '2026-08-16T09:00:00.000Z',
    endsAt: '2026-08-16T12:00:00.000Z',
    lifecycleCompleteAt: '2026-08-16T12:00:00.000Z',
    spanKind: 'day_trip',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-16T07:00:00.000Z',
    cleanupAt: '2026-08-18T09:00:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    calendarDurationMinutes: 180,
    createdAt: '2026-08-15T12:00:00.000Z',
    updatedAt: '2026-08-15T12:00:00.000Z'
  };
}

function coveredAnnouncementGroup(managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE') {
  return {
    scopeId: 'scope-1',
    groupId: 'announcement-group',
    groupWid: 'announce@g.us',
    managementMode
  };
}

function groupCapabilities(overrides: Partial<GroupCapabilities> = {}): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true,
    ...overrides
  };
}
