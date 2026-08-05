import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../src/platform/config/runtimeConfig';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { sendClaimedEventAnnouncement } from '../../../../src/plugins/official/community-events/announcementDelivery';
import { repairEventEdit } from '../../../../src/plugins/official/community-events/editRepair';
import {
  DEFAULT_EVENT_EDIT_ANNOUNCEMENT_TEMPLATE,
  localizeDefaultEventProfiles,
  parseEventsConfig
} from '../../../../src/plugins/official/community-events/config';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../src/plugins/official/community-events/manifest';
import {
  eventsDatabase,
  claimEventAnnouncementDelivery,
  EVENT_CALENDAR_REPAIR_LEASE_MS,
  eventCalendarRepairLeaseExpiry,
  getEventEditRepair,
  getEventAnnouncementDeliveryClaim,
  insertEvent,
  listEventAnnouncementMessages,
  updateEventStructuredData,
  type NewStoredEventRecord,
  type StoredEventRecord
} from '../../../../src/plugins/official/community-events/store';

describe('official.community-events edit-announcement persistence', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('upgrades pre-016 announcements with initial delivery keys and accepts event-edit deliveries', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-announcement-upgrade-'));
    const preDeliveryKeyPackageDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-pre-delivery-key-'));
    roots.push(rootDir, preDeliveryKeyPackageDir);
    const sourceMigrationDir = path.resolve('src/plugins/official/community-events/migrations/events');
    const oldMigrationDir = path.join(preDeliveryKeyPackageDir, 'migrations', 'events');
    await mkdir(oldMigrationDir, { recursive: true });
    const oldMigrations = (await readdir(sourceMigrationDir))
      .filter((name) => name.endsWith('.sql') && name < '016_');
    await Promise.all(oldMigrations.map((name) => copyFile(
      path.join(sourceMigrationDir, name),
      path.join(oldMigrationDir, name)
    )));
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };

    await migratePluginDatabases({ ...options, packageDir: preDeliveryKeyPackageDir });
    const oldRegistry = createPluginDatabaseRegistry(options);
    const oldDb = eventsDatabase(oldRegistry);
    const legacyEvent = eventFixture();
    oldDb.run(
      `INSERT INTO event_records (
         id, scope_id, profile_id, profile_label, origin,
         event_status, group_lifecycle_status, calendar_status,
         actor_wid, actor_label, announcement_group_wid,
         poll_options_json, response_classes_json, answers_json,
         starts_at, timezone, close_at, cleanup_at, group_title,
         calendar_duration_minutes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      legacyEvent.id,
      legacyEvent.scopeId,
      legacyEvent.profileId,
      legacyEvent.profileLabel,
      legacyEvent.origin,
      legacyEvent.eventStatus,
      legacyEvent.groupLifecycleStatus,
      legacyEvent.calendarStatus,
      legacyEvent.actorWid,
      legacyEvent.actorLabel,
      legacyEvent.announcementGroupWid ?? null,
      JSON.stringify(legacyEvent.pollOptions),
      JSON.stringify(legacyEvent.responseClasses),
      JSON.stringify(legacyEvent.answers),
      legacyEvent.startsAt,
      legacyEvent.timezone,
      legacyEvent.closeAt,
      legacyEvent.cleanupAt,
      legacyEvent.groupTitle,
      legacyEvent.calendarDurationMinutes,
      legacyEvent.createdAt,
      legacyEvent.updatedAt
    );
    oldDb.run(
      `INSERT INTO event_announcement_messages (
         id, event_id, scope_id, kind, chat_id, message_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'legacy-hint',
      'event-1',
      'scope-1',
      'event_group_hint',
      'announce@g.us',
      'legacy-hint-message',
      '2026-08-01T09:01:00.000Z'
    );
    oldDb.run(
      `INSERT INTO event_announcement_delivery_claims (
         event_id, kind, scope_id, chat_id, status, message_id, error, claimed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      'event-1',
      'event_group_hint',
      'scope-1',
      'announce@g.us',
      'sent',
      'legacy-hint-message',
      '2026-08-01T09:01:00.000Z',
      '2026-08-01T09:01:00.000Z'
    );
    oldRegistry.closeAll();

    await migratePluginDatabases({
      ...options,
      packageDir: path.resolve('src/plugins/official/community-events')
    });
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    const db = eventsDatabase(registry);

    expect(listEventAnnouncementMessages(db, 'event-1')).toEqual([
      expect.objectContaining({
        kind: 'event_group_hint',
        deliveryKey: 'initial',
        messageId: 'legacy-hint-message'
      })
    ]);
    expect(getEventAnnouncementDeliveryClaim(db, 'event-1', 'event_group_hint', 'initial'))
      .toMatchObject({ status: 'sent', messageId: 'legacy-hint-message' });
    expect(db.get(
      'SELECT name FROM _plugin_database_migrations WHERE name = ?',
      '016_event_edit_announcements.sql'
    )).toBeDefined();

    const sender = {
      sendText: vi.fn()
        .mockResolvedValueOnce({ messageId: 'edit-message-1' })
        .mockResolvedValueOnce({ messageId: 'edit-message-2' })
    };
    const send = (deliveryKey: string) => sendClaimedEventAnnouncement({
      db,
      eventId: 'event-1',
      scopeId: 'scope-1',
      kind: 'event_edit',
      deliveryKey,
      chatId: 'announce@g.us',
      text: `Edit ${deliveryKey}`,
      sender
    });

    await expect(send('edit-operation-1')).resolves.toEqual({
      status: 'sent',
      messageId: 'edit-message-1'
    });
    await expect(send('edit-operation-1')).resolves.toEqual({ status: 'already_sent' });
    await expect(send('edit-operation-2')).resolves.toEqual({
      status: 'sent',
      messageId: 'edit-message-2'
    });
    expect(sender.sendText).toHaveBeenCalledTimes(2);
    expect(listEventAnnouncementMessages(db, 'event-1').map((message) => ({
      kind: message.kind,
      deliveryKey: message.deliveryKey,
      messageId: message.messageId
    }))).toEqual([
      { kind: 'event_group_hint', deliveryKey: 'initial', messageId: 'legacy-hint-message' },
      { kind: 'event_edit', deliveryKey: 'edit-operation-1', messageId: 'edit-message-1' },
      { kind: 'event_edit', deliveryKey: 'edit-operation-2', messageId: 'edit-message-2' }
    ]);
  });

  it('defaults edit announcements off, validates their tokens, and localizes the built-in template', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    expect(profile.eventEditAnnouncement).toEqual({
      enabled: false,
      template: DEFAULT_EVENT_EDIT_ANNOUNCEMENT_TEMPLATE
    });

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        eventEditAnnouncement: {
          enabled: true,
          template: '{editorDisplayName} changed {style} at {place}: {groupDisplayName}'
        }
      }]
    })).not.toThrow();
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        eventEditAnnouncement: { enabled: true, template: '{unknownToken}' }
      }]
    })).toThrow(/unknown template variable/i);

    const ptCatalog = JSON.parse(readFileSync(
      path.resolve('language-packs/pt-PT/official.community-events.json'),
      'utf8'
    )) as Record<string, string>;
    const localized = localizeDefaultEventProfiles([profile], (key) => ptCatalog[key] ?? key)[0]!;
    expect(localized.eventEditAnnouncement.template).toBe(
      ptCatalog['official.community-events.profile.climbing.eventEditAnnouncement.template']
    );
    expect(localized.eventEditAnnouncement.template).not.toBe(DEFAULT_EVENT_EDIT_ANNOUNCEMENT_TEMPLATE);
  });

  it('recovers a crash after the atomic edit commit with the same transport idempotency key and stores the WhatsApp id', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-edit-recovery-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...options,
      packageDir: path.resolve('src/plugins/official/community-events')
    });
    const initialRegistry = createPluginDatabaseRegistry(options);
    const initialDb = eventsDatabase(initialRegistry);
    const event = eventFixture();
    insertEvent(initialDb, event);
    const operationId = 'flow-edit-operation-1';
    const idempotencyKey = `community-events:event_edit:${event.id}:${operationId}`;
    expect(updateEventStructuredData(initialDb, structuredUpdate(event, {
      operationId,
      updatedAt: '2026-08-01T09:00:00.001Z',
      groupTitle: 'Updated Bouldering',
      announcementText: 'The event was updated.',
      idempotencyKey
    }))).toBe(true);
    expect(getEventEditRepair(initialDb, operationId)).toMatchObject({ status: 'pending' });
    initialRegistry.closeAll();

    const recoveredRegistry = createPluginDatabaseRegistry(options);
    registries.push(recoveredRegistry);
    const db = eventsDatabase(recoveredRegistry);
    expect(claimEventAnnouncementDelivery(db, {
      eventId: event.id,
      scopeId: event.scopeId,
      kind: 'event_edit',
      deliveryKey: operationId,
      chatId: 'announce@g.us',
      text: 'The event was updated.',
      idempotencyKey,
      expectedEventUpdatedAt: '2026-08-01T09:00:00.001Z',
      claimedAt: '2020-01-01T00:00:00.000Z',
      leaseExpiresAt: '2020-01-01T00:01:00.000Z'
    })).toBe('claimed');

    const sender = {
      sendText: vi.fn().mockResolvedValue({ messageId: 'stable-wa-message-id' }),
      setGroupSubject: vi.fn().mockResolvedValue(undefined)
    };
    // The provider accepted this first call, but the process crashed before recording its receipt.
    await sender.sendText('announce@g.us', 'The event was updated.', { idempotencyKey });

    const config = disabledCalendarConfig();
    await expect(repairEventEdit({
      appConfig: appConfig(rootDir),
      db,
      operationId,
      configFor: async () => config,
      sender
    })).resolves.toEqual({ status: 'completed', failures: [] });

    expect(sender.sendText).toHaveBeenCalledTimes(2);
    expect(sender.sendText).toHaveBeenNthCalledWith(
      2,
      'announce@g.us',
      'The event was updated.',
      { idempotencyKey }
    );
    expect(listEventAnnouncementMessages(db, event.id)).toEqual([
      expect.objectContaining({
        kind: 'event_edit',
        deliveryKey: operationId,
        messageId: 'stable-wa-message-id'
      })
    ]);
    expect(getEventEditRepair(db, operationId)).toMatchObject({ status: 'completed' });
    await repairEventEdit({
      appConfig: appConfig(rootDir),
      db,
      operationId,
      configFor: async () => config,
      sender
    });
    expect(sender.sendText).toHaveBeenCalledTimes(2);
  });

  it('serializes a newer edit behind a pending repair and supersedes a stale repair without external writes', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-stale-repair-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    await migratePluginDatabases({
      ...options,
      packageDir: path.resolve('src/plugins/official/community-events')
    });
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = {
      ...eventFixture(),
      subgroupChatId: 'event-group@g.us',
      subgroupTitle: 'Bouldering in Sintra'
    };
    insertEvent(db, event);
    const firstOperation = 'flow-edit-stale';
    const firstUpdatedAt = '2026-08-01T09:00:00.001Z';
    expect(updateEventStructuredData(db, structuredUpdate(event, {
      operationId: firstOperation,
      updatedAt: firstUpdatedAt,
      groupTitle: 'First edit',
      announcementText: 'First edit announcement',
      idempotencyKey: 'event-edit:first'
    }))).toBe(true);

    const afterFirst = { ...event, updatedAt: firstUpdatedAt, groupTitle: 'First edit' };
    expect(updateEventStructuredData(db, structuredUpdate(afterFirst, {
      operationId: 'flow-edit-second',
      updatedAt: '2026-08-01T09:00:00.002Z',
      groupTitle: 'Second edit',
      announcementText: 'Second edit announcement',
      idempotencyKey: 'event-edit:second'
    }))).toBe(false);

    // Simulate a newer authoritative write from a previous implementation/broken worker.
    db.run(
      'UPDATE event_records SET group_title = ?, subgroup_title = ?, updated_at = ? WHERE id = ?',
      'New authoritative title',
      'New authoritative title',
      '2026-08-01T09:00:00.003Z',
      event.id
    );
    const sender = {
      sendText: vi.fn().mockResolvedValue({ messageId: 'must-not-send' }),
      setGroupSubject: vi.fn().mockResolvedValue(undefined)
    };
    await expect(repairEventEdit({
      appConfig: appConfig(rootDir),
      db,
      operationId: firstOperation,
      configFor: async () => disabledCalendarConfig(),
      sender
    })).resolves.toEqual({ status: 'completed', failures: [] });
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(sender.setGroupSubject).not.toHaveBeenCalled();
    expect(getEventAnnouncementDeliveryClaim(db, event.id, 'event_edit', firstOperation))
      .toMatchObject({ status: 'superseded' });
  });

  it('serializes peer-event calendar repairs and finishes with the current aggregate snapshot', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-04T12:00:00.000Z'));
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-repair-'));
    roots.push(rootDir);
    try {
      const options = {
        rootDir,
        whatsAppAccountId: 'account-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      };
      await migratePluginDatabases({
        ...options,
        packageDir: path.resolve('src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry(options);
      registries.push(registry);
      const db = eventsDatabase(registry);
      const firstEvent = { ...eventFixture(), id: 'event-calendar-first', groupTitle: 'Old first title' };
      const secondEvent = {
        ...eventFixture(),
        id: 'event-calendar-second',
        groupTitle: 'Old second title',
        createdAt: '2026-08-01T09:01:00.000Z',
        updatedAt: '2026-08-01T09:01:00.000Z'
      };
      insertEvent(db, firstEvent);
      insertEvent(db, secondEvent);
      persistRepairOnlyEdit(db, firstEvent, {
        operationId: 'calendar-repair-first',
        groupTitle: 'New first title',
        updatedAt: '2026-08-04T11:00:00.000Z'
      });

      let releaseFirstPublisher!: () => void;
      let markFirstPublisherStarted!: () => void;
      const firstPublisherStarted = new Promise<void>((resolve) => {
        markFirstPublisherStarted = resolve;
      });
      const firstPublisherRelease = new Promise<void>((resolve) => {
        releaseFirstPublisher = resolve;
      });
      const publishedSnapshots: string[][] = [];
      const firstPublisher = vi.fn(async (input: { events: StoredEventRecord[] }) => {
        publishedSnapshots.push(input.events.map((event) => `${event.id}:${event.groupTitle}`));
        markFirstPublisherStarted();
        await firstPublisherRelease;
        return undefined;
      });
      const sender = {
        sendText: vi.fn().mockResolvedValue({ messageId: 'unused' }),
        setGroupSubject: vi.fn().mockResolvedValue(undefined)
      };
      const config = disabledCalendarConfig();
      const calendarId = config.eventProfiles.find((profile) => profile.id === 'climbing')!.calendar.calendarId;
      const firstRepair = repairEventEdit({
        appConfig: appConfig(rootDir),
        db,
        operationId: 'calendar-repair-first',
        configFor: async () => config,
        sender,
        publishCalendar: firstPublisher
      });
      await firstPublisherStarted;

      const initialLeaseExpiry = eventCalendarRepairLeaseExpiry(db, 'scope-1', calendarId);
      expect(initialLeaseExpiry).toBeDefined();
      await vi.advanceTimersByTimeAsync(Math.floor(EVENT_CALENDAR_REPAIR_LEASE_MS / 3) + 1);
      const renewedLeaseExpiry = eventCalendarRepairLeaseExpiry(db, 'scope-1', calendarId);
      expect(new Date(renewedLeaseExpiry!).getTime()).toBeGreaterThan(
        new Date(initialLeaseExpiry!).getTime()
      );

      persistRepairOnlyEdit(db, secondEvent, {
        operationId: 'calendar-repair-second',
        groupTitle: 'New second title',
        updatedAt: '2026-08-04T11:01:00.000Z'
      });
      const secondPublisher = vi.fn(async (input: { events: StoredEventRecord[] }) => {
        publishedSnapshots.push(input.events.map((event) => `${event.id}:${event.groupTitle}`));
        return undefined;
      });
      const blockedSecond = await repairEventEdit({
        appConfig: appConfig(rootDir),
        db,
        operationId: 'calendar-repair-second',
        configFor: async () => config,
        sender,
        publishCalendar: secondPublisher
      });
      expect(blockedSecond).toMatchObject({
        status: 'pending',
        failures: ['calendar: another repair is publishing this calendar']
      });
      expect(secondPublisher).not.toHaveBeenCalled();

      releaseFirstPublisher();
      await expect(firstRepair).resolves.toEqual({ status: 'completed', failures: [] });
      expect(eventCalendarRepairLeaseExpiry(db, 'scope-1', calendarId)).toBeUndefined();
      await expect(repairEventEdit({
        appConfig: appConfig(rootDir),
        db,
        operationId: 'calendar-repair-second',
        configFor: async () => config,
        sender,
        publishCalendar: secondPublisher
      })).resolves.toEqual({ status: 'completed', failures: [] });

      expect(publishedSnapshots).toHaveLength(2);
      expect(publishedSnapshots[0]).toContain('event-calendar-second:Old second title');
      expect(publishedSnapshots[1]).toEqual(expect.arrayContaining([
        'event-calendar-first:New first title',
        'event-calendar-second:New second title'
      ]));
      expect(secondPublisher).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

function persistRepairOnlyEdit(
  db: ReturnType<typeof eventsDatabase>,
  event: StoredEventRecord,
  input: { operationId: string; groupTitle: string; updatedAt: string }
): void {
  db.transaction(() => {
    db.run(
      'UPDATE event_records SET group_title = ?, updated_at = ? WHERE id = ?',
      input.groupTitle,
      input.updatedAt,
      event.id
    );
    db.run(
      `INSERT INTO event_edit_repairs (
         operation_id, event_id, scope_id, expected_event_updated_at, subgroup_chat_id,
         target_group_title, calendar_id, announcement_delivery_key, status, last_error,
         created_at, updated_at, completed_at
       ) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, 'pending', NULL, ?, ?, NULL)`,
      input.operationId,
      event.id,
      event.scopeId,
      input.updatedAt,
      input.groupTitle,
      'climbing',
      input.updatedAt,
      input.updatedAt
    );
  });
}

function structuredUpdate(event: StoredEventRecord, input: {
  operationId: string;
  updatedAt: string;
  groupTitle: string;
  announcementText: string;
  idempotencyKey: string;
}) {
  return {
    eventId: event.id,
    profileRevision: event.profileRevision,
    pollQuestion: event.pollQuestion ?? input.groupTitle,
    pollOptions: event.pollOptions,
    responseClasses: event.responseClasses,
    answers: event.answers,
    startsAt: event.startsAt,
    startsAtUtc: event.startsAtUtc ?? event.startsAt,
    timezone: event.timezone,
    localDate: event.localDate ?? '2026-08-04',
    ...(event.localTime ? { localTime: event.localTime } : {}),
    ...(event.place ? { place: event.place } : {}),
    closeAt: event.closeAt,
    cleanupAt: event.cleanupAt,
    groupTitle: input.groupTitle,
    calendarDurationMinutes: event.calendarDurationMinutes,
    ...(event.calendarLocation ? { calendarLocation: event.calendarLocation } : {}),
    ...(event.calendarDescription ? { calendarDescription: event.calendarDescription } : {}),
    expectedUpdatedAt: event.updatedAt,
    updatedAt: input.updatedAt,
    announcementIntent: {
      scopeId: event.scopeId,
      kind: 'event_edit' as const,
      deliveryKey: input.operationId,
      chatId: 'announce@g.us',
      text: input.announcementText,
      idempotencyKey: input.idempotencyKey
    },
    repairIntent: {
      operationId: input.operationId,
      scopeId: event.scopeId,
      ...(event.subgroupChatId ? { subgroupChatId: event.subgroupChatId } : {}),
      targetGroupTitle: input.groupTitle,
      calendarId: 'climbing',
      announcementDeliveryKey: input.operationId
    }
  };
}

function disabledCalendarConfig(): ReturnType<typeof parseEventsConfig> {
  const config = parseEventsConfig({});
  return {
    ...config,
    calendars: config.calendars.map((calendar) => ({ ...calendar, enabled: false }))
  };
}

function appConfig(rootDir: string): AppConfig {
  return {
    PLUGIN_DATABASE_DIR: rootDir,
    WHATSAPP_ACCOUNT_ID: 'account-1'
  } as AppConfig;
}

function eventFixture(): NewStoredEventRecord {
  return {
    id: 'event-1',
    scopeId: 'scope-1',
    profileId: 'climbing',
    profileRevision: 'profile-revision-1',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_closed',
    calendarStatus: 'included',
    actorIdentityId: 'identity-creator',
    actorWid: 'creator@c.us',
    actorLabel: 'Creator',
    announcementGroupWid: 'announce@g.us',
    pollOptions: [],
    responseClasses: [],
    answers: { place: 'Sintra', style: 'Bouldering' },
    startsAt: '2026-08-04T09:00:00.000Z',
    startsAtUtc: '2026-08-04T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-03T09:00:00.000Z',
    cleanupAt: '2026-08-06T09:00:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    calendarDurationMinutes: 180,
    createdAt: '2026-08-01T09:00:00.000Z',
    updatedAt: '2026-08-01T09:00:00.000Z'
  };
}
