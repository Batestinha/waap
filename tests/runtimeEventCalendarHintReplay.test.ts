import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nService } from '../src/platform/i18n';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginCommandContext } from '../src/platform/pluginRuntime/types';
import type { GroupCapabilities } from '../src/platform/transport/transportTypes';
import { eventAnnouncementTransportIdempotencyKey } from '../.cache/official-plugin-tests/community-events/src/announcementDelivery';
import { parseEventsConfig, type EventsConfig } from '../.cache/official-plugin-tests/community-events/src/config';
import {
  EVENTS_PLUGIN_ID,
  eventsDatabases,
  eventsManifest
} from '../.cache/official-plugin-tests/community-events/src/manifest';
import {
  eventsDatabase,
  getEventAnnouncementDeliveryClaim,
  insertEvent,
  prepareEventCalendarHintDelivery,
  type NewStoredEventRecord
} from '../.cache/official-plugin-tests/community-events/src/store';
import { replayInitialEventCalendarHint } from '../.cache/official-plugin-tests/community-events/src/eventCalendarHintReplay';

describe('runtime event calendar-hint replay', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('replays only the idempotent initial hint through the managed announcement group', async () => {
    const { context, db } = await testRuntime();
    insertEvent(db, eventFixture());
    const sendText = vi.fn(async () => ({ messageId: 'calendar-hint-message' }));

    const first = await replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText },
      request: { scopeId: 'scope-1', eventId: 'evt-calendar-hint' }
    });
    const second = await replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText },
      request: { scopeId: 'scope-1', eventId: 'evt-calendar-hint' }
    });

    expect(first).toMatchObject({
      status: 'sent',
      trigger: 'poll_published',
      deliveryKey: 'initial',
      profileId: 'climbing',
      announcementGroupWid: 'announce@g.us'
    });
    expect(second).toMatchObject({
      status: 'already_sent',
      deliveryKey: 'initial'
    });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(
      'announce@g.us',
      expect.stringContaining('https://operator.example/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics'),
      {
        idempotencyKey: 'community-events:calendar_hint:evt-calendar-hint:initial'
      }
    );
  });

  it('reuses a pending durable intent verbatim instead of deriving a mismatched replay intent', async () => {
    const { context, db } = await testRuntime();
    const event = eventFixture({
      id: 'evt-pending-unplanned',
      origin: 'unplanned',
      actorLabel: 'Current creator label',
      timezone: 'UTC',
      subgroupChatId: 'current-group@g.us'
    });
    insertEvent(db, event);
    prepareEventCalendarHintDelivery(db, {
      eventId: event.id,
      scopeId: event.scopeId,
      deliveryKey: 'initial',
      chatId: 'announce@g.us',
      idempotencyKey: eventAnnouncementTransportIdempotencyKey({
        eventId: event.id,
        kind: 'calendar_hint',
        deliveryKey: 'initial'
      }),
      intent: {
        trigger: 'unplanned_created',
        calendarId: 'events',
        locale: 'pt-PT',
        timezone: 'Europe/Lisbon',
        creatorDisplayName: 'Frozen creator label',
        expectedEventUpdatedAt: event.updatedAt,
        groupJoinUrl: 'https://chat.whatsapp.com/frozen-invite',
        subgroupChatId: 'frozen-group@g.us'
      }
    });
    const sendText = vi.fn(async () => ({ messageId: 'calendar-hint-from-pending-intent' }));

    await expect(replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText },
      request: { scopeId: event.scopeId, eventId: event.id }
    })).resolves.toMatchObject({
      status: 'sent',
      trigger: 'unplanned_created',
      deliveryKey: 'initial'
    });

    expect(sendText).toHaveBeenCalledWith(
      'announce@g.us',
      expect.any(String),
      {
        idempotencyKey: 'community-events:calendar_hint:evt-pending-unplanned:initial'
      }
    );
    expect(getEventAnnouncementDeliveryClaim(
      db,
      event.id,
      'calendar_hint',
      'initial'
    )).toMatchObject({
      status: 'sent',
      calendarHintIntent: {
        trigger: 'unplanned_created',
        locale: 'pt-PT',
        timezone: 'Europe/Lisbon',
        creatorDisplayName: 'Frozen creator label',
        groupJoinUrl: 'https://chat.whatsapp.com/frozen-invite',
        subgroupChatId: 'frozen-group@g.us'
      }
    });
  });

  it.each(['ASSIST', 'MANAGE'] as const)(
    'allows an eligible %s announcement target',
    async (managementMode) => {
      const { db, config, registry } = await testRuntime();
      const suffix = managementMode.toLowerCase();
      const eventId = `evt-${suffix}-target`;
      const announcementGroupWid = `${suffix}@g.us`;
      insertEvent(db, eventFixture({
        id: eventId,
        pollWaMsgId: `poll-${suffix}-target`,
        announcementGroupWid
      }));
      const sendText = vi.fn(async () => ({ messageId: `${suffix}-hint` }));

      await expect(replayInitialEventCalendarHint({
        context: runtimeContext(config, [{ groupWid: announcementGroupWid, managementMode }], registry),
        activeTransport: { sendText },
        request: { scopeId: 'scope-1', eventId }
      })).resolves.toMatchObject({
        status: 'sent',
        announcementGroupWid
      });
      expect(sendText).toHaveBeenCalledOnce();
    }
  );

  it('rejects wrong-scope, inactive, missing-profile, uncovered, and OBSERVE targets before sending', async () => {
    const { context, db, config, registry } = await testRuntime();
    insertEvent(db, eventFixture({ id: 'evt-wrong-scope', pollWaMsgId: 'poll-wrong-scope' }));
    insertEvent(db, eventFixture({
      id: 'evt-missing-profile',
      pollWaMsgId: 'poll-missing-profile',
      profileId: 'removed-profile'
    }));
    insertEvent(db, eventFixture({
      id: 'evt-unmanaged-group',
      pollWaMsgId: 'poll-unmanaged-group',
      announcementGroupWid: 'outside@g.us'
    }));
    insertEvent(db, eventFixture({
      id: 'evt-observe-group',
      pollWaMsgId: 'poll-observe-group',
      announcementGroupWid: 'observe@g.us'
    }));
    insertEvent(db, eventFixture({
      id: 'evt-completed',
      pollWaMsgId: 'poll-completed',
      eventStatus: 'completed',
      groupLifecycleStatus: 'cleaned',
      cleanedAt: '2026-08-15T11:00:00.000Z'
    }));
    const sendCalendarHint = vi.fn(async () => 'sent' as const);

    await expect(replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText: vi.fn() },
      request: { scopeId: 'other-scope', eventId: 'evt-wrong-scope' }
    }, { sendCalendarHint })).resolves.toMatchObject({ status: 'not_found' });
    await expect(replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText: vi.fn() },
      request: { scopeId: 'scope-1', eventId: 'evt-missing-profile' }
    }, { sendCalendarHint })).resolves.toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('removed-profile')
    });
    await expect(replayInitialEventCalendarHint({
      context: runtimeContext(config, ['announce@g.us'], registry),
      activeTransport: { sendText: vi.fn() },
      request: { scopeId: 'scope-1', eventId: 'evt-unmanaged-group' }
    }, { sendCalendarHint })).resolves.toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('not exactly one currently covered group')
    });
    await expect(replayInitialEventCalendarHint({
      context: runtimeContext(config, [{
        groupWid: 'observe@g.us',
        managementMode: 'OBSERVE'
      }], registry),
      activeTransport: { sendText: vi.fn() },
      request: { scopeId: 'scope-1', eventId: 'evt-observe-group' }
    }, { sendCalendarHint })).resolves.toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('OBSERVE mode')
    });
    await expect(replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText: vi.fn() },
      request: { scopeId: 'scope-1', eventId: 'evt-completed' }
    }, { sendCalendarHint })).resolves.toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('only active events')
    });
    expect(sendCalendarHint).not.toHaveBeenCalled();
  });

  it('fails closed when delivery capabilities are unavailable, fail, or cannot send', async () => {
    const { db, config, registry } = await testRuntime();
    const event = eventFixture({ id: 'evt-capability-guard', pollWaMsgId: 'poll-capability-guard' });
    insertEvent(db, event);
    const sendCalendarHint = vi.fn(async () => 'sent' as const);
    const sendText = vi.fn();
    const cases = [
      ['unavailable', 'cannot verify authoritative group send capability'],
      ['missing', 'no authoritative group send capability snapshot'],
      ['error', 'could not verify group send capability'],
      ['not-member', 'no longer includes the bot as a member'],
      ['cannot-send', 'does not currently allow the bot to send messages']
    ] as const;

    for (const [capabilityMode, reason] of cases) {
      await expect(replayInitialEventCalendarHint({
        context: runtimeContext(config, ['announce@g.us'], registry, { capabilityMode }),
        activeTransport: { sendText },
        request: { scopeId: event.scopeId, eventId: event.id }
      }, { sendCalendarHint })).resolves.toMatchObject({
        status: 'rejected',
        reason: expect.stringContaining(reason)
      });
    }

    expect(sendCalendarHint).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('uses the scope locale when a legacy event has no authoritative actor identity', async () => {
    const { context, db } = await testRuntime();
    const event = eventFixture({ id: 'evt-legacy-identity' });
    insertEvent(db, event);
    db.run('DROP TRIGGER event_records_actor_identity_update_guard');
    db.run('UPDATE event_records SET actor_identity_id = NULL WHERE id = ?', event.id);
    const resolveScopeLocale = vi.spyOn(context.i18n, 'resolveScopeLocale').mockResolvedValue({
      locale: 'pt-PT',
      source: 'SCOPE',
      subjectId: 'scope-1',
      languagePackScopes: []
    });
    const sendCalendarHint = vi.fn(async () => 'sent' as const);

    await expect(replayInitialEventCalendarHint({
      context,
      activeTransport: { sendText: vi.fn() },
      request: { scopeId: event.scopeId, eventId: event.id }
    }, { sendCalendarHint })).resolves.toMatchObject({ status: 'sent' });

    expect(resolveScopeLocale).toHaveBeenCalledWith('scope-1');
    expect(sendCalendarHint).toHaveBeenCalledWith(expect.objectContaining({ locale: 'pt-PT' }));
  });

  async function testRuntime(): Promise<{
    context: PluginCommandContext;
    config: EventsConfig;
    db: ReturnType<typeof eventsDatabase>;
    registry: PluginDatabaseRegistry;
  }> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'event-calendar-hint-replay-'));
    roots.push(rootDir);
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
    registries.push(registry);
    const base = parseEventsConfig({});
    const config = parseEventsConfig({
      enabled: true,
      timezone: 'UTC',
      calendars: base.calendars.map((calendar) => ({
        ...calendar,
        subscriptionToken: 'calendar-token'
      })),
      eventProfiles: base.eventProfiles.map((profile) => ({
        ...profile,
        announcementGroupWid: 'announce@g.us',
        calendar: {
          ...profile.calendar,
          hint: {
            ...profile.calendar.hint,
            sendOnPollPublished: true,
            sendOnUnplannedCreated: true,
            template: 'Subscribe here: {calendarSubscriptionUrl}'
          }
        }
      }))
    });
    return {
      context: runtimeContext(config, ['announce@g.us'], registry),
      config,
      db: eventsDatabase(registry),
      registry
    };
  }
});

function runtimeContext(
  config: EventsConfig,
  managedGroups: Array<string | {
    groupWid: string;
    managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
  }>,
  registry: PluginDatabaseRegistry,
  options: {
    capabilityMode?: 'eligible' | 'unavailable' | 'missing' | 'error' | 'not-member' | 'cannot-send';
  } = {}
): PluginCommandContext {
  const context: PluginCommandContext = {
    router: {} as never,
    permissions: {} as never,
    config: {
      WHATSAPP_ACCOUNT_ID: 'account-1',
      RUNTIME_BINDING_ID: 'runtime-1',
      OPERATOR_CONSOLE_PUBLIC_ORIGIN: 'https://operator.example'
    } as never,
    flowEngine: {} as never,
    queue: {} as never,
    i18n: new I18nService(),
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    dataStore: {} as never,
    ephemeralStore: {} as never,
    databases: registry,
    configFor: vi.fn(async () => config),
    enabledFor: vi.fn(async () => true),
    setConfig: vi.fn(async () => undefined),
    enqueuePluginJob: vi.fn(async () => undefined),
    coveredGroupsForScope: vi.fn(async (scopeId: string) => managedGroups.map((group, index) => ({
      scopeId,
      groupId: `group-${index + 1}`,
      groupWid: typeof group === 'string' ? group : group.groupWid,
      managementMode: typeof group === 'string' ? 'MANAGE' as const : group.managementMode
    })))
  };
  const capabilityMode = options.capabilityMode ?? 'eligible';
  if (capabilityMode !== 'unavailable') {
    context.botCapabilitiesFor = vi.fn(async () => {
      switch (capabilityMode) {
        case 'missing':
          return undefined;
        case 'error':
          throw new Error('capability lookup failed');
        case 'not-member':
          return { ...groupCapabilities(), botIsMember: false };
        case 'cannot-send':
          return { ...groupCapabilities(), canSend: false };
        case 'eligible':
          return groupCapabilities();
      }
    });
  }
  return context;
}

function groupCapabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: false,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: false,
    canAddMembers: false,
    canRemoveMembers: false,
    canPromoteDemote: false,
    canDeleteMessages: false,
    canApproveMembers: false,
    canManageInvite: false,
    canSetSubject: false,
    canSetDescription: false
  };
}

function eventFixture(overrides: Partial<NewStoredEventRecord> = {}): NewStoredEventRecord {
  return {
    id: 'evt-calendar-hint',
    scopeId: 'scope-1',
    groupId: 'source-group',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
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
    pollWaMsgId: 'poll-calendar-hint',
    pollGeneration: 1,
    pollQuestion: 'Bouldering in Sintra',
    pollOptions: [],
    responseClasses: [],
    answers: {
      place: 'Sintra',
      style: 'Bouldering',
      startDate: '2026-09-12',
      startTime: '09:00'
    },
    startsAt: '2026-09-12T09:00:00.000Z',
    startsAtUtc: '2026-09-12T09:00:00.000Z',
    timezone: 'UTC',
    localDate: '2026-09-12',
    localTime: '09:00',
    place: 'Sintra',
    closeAt: '2026-09-12T01:00:00.000Z',
    cleanupAt: '2026-09-14T09:00:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    calendarDurationMinutes: 180,
    createdAt: '2026-08-15T10:00:00.000Z',
    updatedAt: '2026-08-15T10:00:00.000Z',
    ...overrides
  };
}
