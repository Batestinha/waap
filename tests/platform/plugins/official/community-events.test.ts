import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveFlowStepInput } from '../../../../src/adminBot/flows/flowEngine';
import { I18nService } from '../../../../src/platform/i18n';
import { logger } from '../../../../src/platform/logging/logger';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginDataStore } from './testUtils';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import type { PluginCommandContext } from '../../../../src/platform/pluginRuntime/types';
import type { GroupCapabilities, PollVoteUpdate } from '../../../../src/platform/transport/transportTypes';
import {
  COMMUNITY_SUBGROUPS_CREATE_METHOD,
  COMMUNITY_SUBGROUPS_SERVICE_ID
} from '../../../../src/plugins/official/community-subgroups/serviceApi';
import { adoptEventLifecycle } from '../../../../src/plugins/official/community-events/adoption';
import { eventsCalendarSubscriptionUrl } from '../../../../src/plugins/official/community-events/calendarSubscription';
import { eventProfilePermission, localizeDefaultEventProfiles, parseEventsConfig } from '../../../../src/plugins/official/community-events/config';
import { createEventsHooks, recoverEventCleanupJobs, recoverEventCloseJobs, recoverEventPollHydrationJobs } from '../../../../src/plugins/official/community-events/hooks';
import { eventsManifest, EVENTS_DATABASE, EVENTS_JOBS, EVENTS_PLUGIN_ID, eventsDatabases } from '../../../../src/plugins/official/community-events/manifest';
import { createEventFlowDefinition, eventFlowAnswers, eventInitialFlowData, renderEventTemplate } from '../../../../src/plugins/official/community-events/flow';
import { parseEventDateTime } from '../../../../src/plugins/official/community-events/datetime';
import { eventJsonLogPath } from '../../../../src/plugins/official/community-events/log';
import { renderIcs } from '../../../../src/plugins/official/community-events/ics';
import { materializeEventLifecycle } from '../../../../src/plugins/official/community-events/materialize';
import { EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND } from '../../../../src/plugins/official/community-events/weather';
import {
  eventsDatabase,
  getEvent,
  getEventByPoll,
  getEventWeatherDelivery,
  insertEvent,
  listCalendarEvents,
  listVotes,
  newEventId,
  upsertVote,
  type StoredEventRecord
} from '../../../../src/plugins/official/community-events/store';
import {
  WEATHER_FORECAST_METHOD,
  WEATHER_SERVICE_ID,
  type WeatherForecastOutput
} from '../../../../src/plugins/official/weather/serviceApi';

const eventFlowTestT = (key: string, params?: Record<string, unknown>) => {
  if (key === 'official.community-events.flow.datePrompt') return `${params?.prompt} (date?)`;
  if (key === 'official.community-events.flow.timePrompt') return `${params?.prompt} (time?)`;
  if (key === 'official.community-events.flow.confirmSummary') return `${params?.profile}\nWhen: ${params?.startsAt}`;
  if (key === 'official.community-events.flow.confirm') return `Confirm?\n\n${params?.summary}`;
  if (key === 'official.community-events.flow.optionalPromptSuffix') return 'Reply with any symbol to skip.';
  return key;
};

describe('official.community-events', () => {
  it('validates its manifest and renders the default climbing profile', () => {
    expect(() => validatePluginManifest(eventsManifest)).not.toThrow();
    const config = parseEventsConfig({});
    const profile = config.eventProfiles[0]!;
    const startsAt = parseEventDateTime('2026-07-11 09:30', {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now: new Date('2026-06-27T00:00:00.000Z')
    });
    expect(startsAt?.toISOString()).toBe('2026-07-11T08:30:00.000Z');

    expect(renderEventTemplate({
      template: profile.poll.titleTemplate,
      profile,
      answers: {
        place: 'Sintra',
        style: 'Bouldering',
        startsAt: startsAt!.toISOString()
      },
      startsAt: startsAt!,
      timezone: 'Europe/Lisbon',
      creatorDisplayName: 'Alice'
    })).toBe('Bouldering in Sintra: Saturday, 11-07-26 By: Alice');
    expect(renderEventTemplate({
      template: profile.unplanned.announcementTemplate,
      profile,
      answers: {
        place: 'Sintra',
        style: 'Bouldering',
        startsAt: startsAt!.toISOString()
      },
      startsAt: startsAt!,
      timezone: 'Europe/Lisbon',
      creatorDisplayName: 'Alice',
      extraTokens: {
        groupDisplayName: 'Bouldering in Sintra',
        groupJoinUrl: 'https://chat.whatsapp.com/example',
        subgroupChatId: 'event-group@g.us',
        eventId: 'evt-1234abcd'
      }
    })).toBe('Alice created Bouldering in Sintra. Tap this link to join: https://chat.whatsapp.com/example');
    expect(renderEventTemplate({
      template: profile.calendar.hint.template,
      profile,
      answers: {
        place: 'Sintra',
        style: 'Bouldering'
      },
      startsAt: startsAt!,
      timezone: 'Europe/Lisbon',
      creatorDisplayName: 'Alice',
      extraTokens: {
        eventId: 'evt-1234abcd',
        groupDisplayName: 'Bouldering in Sintra',
        calendarId: 'events',
        calendarDisplayName: 'Events',
        calendarSubscriptionUrl: 'https://operator.example/events.ics?token=token'
      }
    })).toBe('Event created by Alice. Subscribe to Events by tapping this link: https://operator.example/events.ics?token=token');
    expect(createEventFlowDefinition({
      t: (key) => key,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now: () => new Date('2026-06-27T00:00:00.000Z'),
      prefill: {
        profileId: 'climbing',
        answers: {
          place: 'Sintra',
          startDate: '2026-07-11',
          startTime: '09:30',
          style: 'Bouldering'
        }
      }
    }).initialStepId).toBe('confirm-climbing');
    expect(eventInitialFlowData([profile], {
      profileId: 'climbing',
      answers: { place: 'Sintra' }
    })).toMatchObject({
      profile: 'climbing',
      'q-climbing-place': 'Sintra'
    });
  });

  it('validates event profile weather configuration', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const configured = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: {
          enabled: true,
          sendOnPollClose: false,
          sendDaily: true,
          sendAtLocalTime: '07:15',
          locationSource: 'profile-override',
          location: {
            label: 'Sintra',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon'
          },
          metrics: {
            temperature: true,
            precipitation: true,
            wind: false,
            weatherCode: true
          },
          template: 'Weather for {groupDisplayName}: {weatherSummary}'
        }
      }]
    });

    expect(configured.eventProfiles[0]?.weather).toMatchObject({
      enabled: true,
      sendOnPollClose: false,
      sendDaily: true,
      sendAtLocalTime: '07:15',
      locationSource: 'profile-override'
    });
    expect(parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: { enabled: true }
      }]
    }).eventProfiles[0]?.weather).toMatchObject({
      enabled: true,
      sendOnPollClose: true,
      sendDaily: false
    });
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: {
          enabled: true,
          sendOnPollClose: false,
          sendDaily: false
        }
      }]
    })).toThrow(/at least one send trigger/);
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: {
          enabled: true,
          locationSource: 'profile-override',
          location: { label: 'Sintra', timezone: 'Europe/Lisbon' }
        }
      }]
    })).toThrow(/weather\.location\.latitude/);
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: {
          enabled: true,
          template: 'Weather: {unknownWeatherToken}'
        }
      }]
    })).toThrow(/unknown template variable/);
  });

  it('localizes the built-in climbing event profile before building the flow', () => {
    const t = (key: string, params?: Record<string, unknown>) => {
      const messages: Record<string, string> = {
        'official.community-events.flow.profile': 'Que tipo de evento?',
        'official.community-events.flow.datePrompt': '{prompt} (data?)',
        'official.community-events.flow.timePrompt': '{prompt} (hora?)',
        'official.community-events.flow.confirm': 'Criar?\n\n{summary}',
        'official.community-events.flow.yes': 'Sim',
        'official.community-events.flow.no': 'Nao',
        'official.community-events.flow.complete': 'A criar.',
        'official.community-events.profile.climbing.label': 'Escalada',
        'official.community-events.profile.climbing.question.place': 'Onde',
        'official.community-events.profile.climbing.question.startDate': 'Data',
        'official.community-events.profile.climbing.question.startTime': 'Hora',
        'official.community-events.profile.climbing.question.style': 'Estilo de escalada',
        'official.community-events.profile.climbing.poll.titleTemplate': '{style} em {place}: {weekday}, {dd}-{mm}-{yy} Por: {creatorDisplayName}',
        'official.community-events.profile.climbing.group.titleTemplate': '{style} em {place}: {weekday}, {dd}-{mm}-{yy}',
        'official.community-events.profile.climbing.unplanned.announcementTemplate': '{creatorDisplayName} criou {groupDisplayName}: {groupJoinUrl}',
        'official.community-events.profile.climbing.calendar.hint.template': 'Subscreve o calendario {calendarDisplayName}: {calendarSubscriptionUrl}',
        'official.community-events.profile.climbing.responseClass.event_group_member': 'Membro do grupo do evento',
        'official.community-events.profile.climbing.poll.option.going': 'Vou',
        'official.community-events.profile.climbing.poll.option.ride': 'Preciso de boleia'
      };
      const template = messages[key] ?? key;
      return params
        ? template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => String(params[name] ?? ''))
        : template;
    };
    const profile = localizeDefaultEventProfiles(parseEventsConfig({}).eventProfiles, t)[0]!;
    const definition = createEventFlowDefinition({
      t,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'pt-PT'
    });

    expect(profile.label).toBe('Escalada');
    expect(profile.questions.map((question) => question.prompt)).toEqual(['Onde', 'Data', 'Hora', 'Estilo de escalada']);
    expect(profile.poll.options.map((option) => option.label)).toEqual(['Vou', 'Preciso de boleia']);
    expect(profile.unplanned.announcementTemplate).toBe('{creatorDisplayName} criou {groupDisplayName}: {groupJoinUrl}');
    expect(profile.calendar.hint.template).toBe('Subscreve o calendario {calendarDisplayName}: {calendarSubscriptionUrl}');
    expect(definition.steps.profile).toMatchObject({
      prompt: 'Que tipo de evento?',
      options: [{ label: 'Escalada', value: 'climbing' }],
      presentation: 'text'
    });

    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const savedProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        permissionSuffix: 'climbing-special',
        poll: {
          ...baseProfile.poll,
          closeOffsetHoursBeforeStart: 12
        },
        group: {
          ...baseProfile.group,
          cleanupOffsetHoursAfterStart: 72
        }
      }]
    }).eventProfiles[0]!;
    const localizedSavedProfile = localizeDefaultEventProfiles([savedProfile], t)[0]!;

    expect(localizedSavedProfile.permissionSuffix).toBe('climbing-special');
    expect(localizedSavedProfile.poll.closeOffsetHoursBeforeStart).toBe(12);
    expect(localizedSavedProfile.group.cleanupOffsetHoursAfterStart).toBe(72);
    expect(localizedSavedProfile.label).toBe('Escalada');
    expect(localizedSavedProfile.unplanned.announcementTemplate).toBe('{creatorDisplayName} criou {groupDisplayName}: {groupJoinUrl}');
    expect(localizedSavedProfile.calendar.hint.template).toBe('Subscreve o calendario {calendarDisplayName}: {calendarSubscriptionUrl}');
    expect(localizedSavedProfile.questions.map((question) => question.prompt)).toEqual(['Onde', 'Data', 'Hora', 'Estilo de escalada']);

    const editedProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        questions: baseProfile.questions.map((question) => question.key === 'place'
          ? { ...question, prompt: 'Meeting point' }
          : question)
      }]
    }).eventProfiles[0]!;
    const localizedEditedProfile = localizeDefaultEventProfiles([editedProfile], t)[0]!;

    expect(localizedEditedProfile.questions.map((question) => question.prompt)).toEqual(['Meeting point', 'Data', 'Hora', 'Estilo de escalada']);
  });

  it('preserves profile scope-member creation access', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        allowScopeMemberCreation: true
      }]
    }).eventProfiles[0]!;

    expect(profile.allowScopeMemberCreation).toBe(true);
  });

  it('preserves authored punctuation and page breaks in event templates', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        poll: {
          ...baseProfile.poll,
          titleTemplate: '{style}\n\n*\n'
        },
        group: {
          ...baseProfile.group,
          titleTemplate: '{place}\n\n-\n'
        },
        unplanned: {
          announcementTemplate: '{creatorDisplayName}\n\n* {groupJoinUrl}\n'
        },
        calendar: {
          ...baseProfile.calendar,
          descriptionTemplate: '{style}\n\n*',
          hint: {
            ...baseProfile.calendar.hint,
            template: '{calendarDisplayName}\n\n* {calendarSubscriptionUrl}\n'
          }
        }
      }]
    }).eventProfiles[0]!;

    expect(profile.poll.titleTemplate).toBe('{style}\n\n*\n');
    expect(profile.group.titleTemplate).toBe('{place}\n\n-\n');
    expect(profile.unplanned.announcementTemplate).toBe('{creatorDisplayName}\n\n* {groupJoinUrl}\n');
    expect(profile.calendar.descriptionTemplate).toBe('{style}\n\n*');
    expect(profile.calendar.hint.template).toBe('{calendarDisplayName}\n\n* {calendarSubscriptionUrl}\n');
  });

  it('builds tokenized calendar subscription URLs for the operator console route', () => {
    expect(eventsCalendarSubscriptionUrl({
      operatorConsolePublicOrigin: 'https://operator.example/base',
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope 1',
      calendarId: 'events',
      token: 'abc'
    })).toBe('https://operator.example/api/v1/plugins/official.community-events/calendar/runtime-1/scope%201/events.ics?token=abc');
    expect(eventsCalendarSubscriptionUrl({
      operatorConsolePublicOrigin: '',
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      calendarId: 'events',
      token: 'abc'
    })).toBe('');
    expect(eventsCalendarSubscriptionUrl({
      operatorConsolePublicOrigin: 'https://operator.example',
      runtimeBindingId: '',
      scopeId: 'scope-1',
      calendarId: 'events',
      token: 'abc'
    })).toBe('');
    expect(eventsCalendarSubscriptionUrl({
      operatorConsolePublicOrigin: 'https://operator.example',
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      calendarId: 'events',
      token: ''
    })).toBe('');
  });

  it('normalizes saved single start question event profiles to split date and time questions', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const {
      startsAtDateQuestionKey: _startsAtDateQuestionKey,
      startsAtTimeQuestionKey: _startsAtTimeQuestionKey,
      questions: _questions,
      ...legacyBaseProfile
    } = baseProfile;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...legacyBaseProfile,
        startsAtQuestionKey: 'startsAt',
        questions: [
          { key: 'place', prompt: 'Where', type: 'text', required: true },
          { key: 'startsAt', prompt: 'When', type: 'text', required: true },
          { key: 'style', prompt: 'Style', type: 'text', required: true }
        ]
      }]
    }).eventProfiles[0]!;

    expect(profile).not.toHaveProperty('startsAtQuestionKey');
    expect(profile.startsAtDateQuestionKey).toBe('startDate');
    expect(profile.startsAtTimeQuestionKey).toBe('startTime');
    expect(profile.questions).toEqual([
      { key: 'place', prompt: 'Where', type: 'text', required: true, choices: [] },
      { key: 'startDate', prompt: 'Date', type: 'date', required: true, choices: [] },
      { key: 'startTime', prompt: 'Time', type: 'time', required: true, choices: [] },
      { key: 'style', prompt: 'Style', type: 'text', required: true, choices: [] }
    ]);
  });

  it('ignores legacy root announcement and calendar settings', () => {
    const config = parseEventsConfig({
      enabled: true,
      announcementGroupWid: 'legacy-announce@g.us',
      calendar: {
        enabled: false,
        directory: 'legacy-calendar',
        subscriptionToken: 'legacy-token'
      }
    });

    expect(config).not.toHaveProperty('announcementGroupWid');
    expect(config).not.toHaveProperty('calendar');
    expect(config.eventProfiles[0]).toMatchObject({
      announcementGroupWid: '',
      calendar: {
        calendarId: 'events'
      }
    });
    expect(config.calendars[0]).toMatchObject({
      id: 'events',
      enabled: true,
      directory: 'calendar',
      subscriptionToken: ''
    });
  });

  it('rejects event profile templates that reference undeclared variables', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    expect(parseEventsConfig({
      eventProfiles: [{
        ...profile,
        poll: {
          ...profile.poll,
          titleTemplate: '{creatorDisplayName} {weekday} {style}'
        }
      }]
    }).eventProfiles[0]?.poll.titleTemplate).toBe('{creatorDisplayName} {weekday} {style}');

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        unplanned: {
          announcementTemplate: '{creatorDisplayName} {groupDisplayName} {groupJoinUrl}'
        },
        poll: {
          ...profile.poll,
          titleTemplate: '{style} {groupJoinUrl}'
        }
      }]
    })).toThrow(/unknown template variable \{groupJoinUrl\}/);

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        unplanned: {
          announcementTemplate: '{creatorDisplayName} {missingLink}'
        },
        poll: {
          ...profile.poll,
          titleTemplate: '{style} {place}'
        }
      }]
    })).toThrow(/unknown template variable \{missingLink\}/);

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        calendar: {
          ...profile.calendar,
          hint: {
            ...profile.calendar.hint,
            sendOnPollPublished: true,
            template: '{creatorDisplayName} {calendarSubscriptionURL}'
          }
        }
      }]
    })).toThrow(/unknown template variable \{calendarSubscriptionURL\}/);

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        questions: [
          ...profile.questions,
          { key: 'style', prompt: 'Duplicate style', type: 'text', required: true }
        ]
      }]
    })).toThrow(/question keys must be unique/);
  });

  it('requires poll options to map to configured response classes', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const removedAttendeeFlag = 'countsAs' + 'Attendee';
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        poll: {
          ...profile.poll,
          options: [{ ...profile.poll.options[0]!, responseClassId: 'missing' }]
        }
      }]
    })).toThrow(/responseClassId must reference a response class/);

    const legacyConfig = parseEventsConfig({
      eventProfiles: [{
        ...profile,
        poll: {
          ...profile.poll,
          responseClasses: undefined,
          options: [
            { id: 'old', label: 'Old shape', [removedAttendeeFlag]: true },
            { id: 'not_going', label: 'Not going', [removedAttendeeFlag]: false }
          ]
        }
      }]
    });
    expect(legacyConfig.eventProfiles[0]?.poll.responseClasses).toEqual([
      { id: 'event_group_member', label: 'Event group member', includeInEventGroup: true, includeInAttendanceCount: true },
      { id: 'non_event_group_member', label: 'Non event group member', includeInEventGroup: false, includeInAttendanceCount: false }
    ]);
    expect(legacyConfig.eventProfiles[0]?.poll.options).toEqual([
      { id: 'old', label: 'Old shape', responseClassId: 'event_group_member' },
      { id: 'not_going', label: 'Not going', responseClassId: 'non_event_group_member' }
    ]);

    const manifestConfig = eventsManifest.configSchema.parse({
      eventProfiles: [{
        ...profile,
        poll: {
          ...profile.poll,
          responseClasses: undefined,
          options: [
            { id: 'old', label: 'Old shape', [removedAttendeeFlag]: true },
            { id: 'not_going', label: 'Not going', [removedAttendeeFlag]: false }
          ]
        }
      }]
    });
    expect(manifestConfig.eventProfiles[0]?.poll.options).toEqual([
      { id: 'old', label: 'Old shape', responseClassId: 'event_group_member' },
      { id: 'not_going', label: 'Not going', responseClassId: 'non_event_group_member' }
    ]);
  });

  it('exports scheduled and cancelled calendar events based on calendar status', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-scheduled',
          pollWaMsgId: 'poll-scheduled',
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          groupTitle: 'Scheduled climb'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-cancelled',
          pollWaMsgId: 'poll-cancelled',
          eventStatus: 'cancelled',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'cancelled',
          groupTitle: 'Cancelled climb',
          cancelledAt: '2026-07-02T00:00:00.000Z',
          cancelledByWid: 'alice@c.us',
          cancelledByLabel: 'Alice'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-hidden',
          pollWaMsgId: 'poll-hidden',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          groupTitle: 'Hidden failed climb'
        }));

        const calendarEvents = listCalendarEvents(db, 'scope-1');
        expect(calendarEvents.map((event) => event.id)).toEqual(['evt-cancelled', 'evt-scheduled']);

        const ics = renderIcs(calendarEvents, new Date('2026-07-01T00:00:00.000Z'));
        expect(ics).toContain('X-WR-CALNAME:Events');
        expect(ics).toContain('NAME:Events');
        expect(ics).toContain('SUMMARY:Scheduled climb');
        expect(ics).toContain('SUMMARY:Cancelled climb');
        expect(ics).toContain('STATUS:CONFIRMED');
        expect(ics).toContain('STATUS:CANCELLED');
        expect(ics).not.toContain('Hidden failed climb');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('folds long ICS lines for calendar provider compatibility', () => {
    const ics = renderIcs([
      eventFixture({
        groupTitle: 'A very long climbing session title that should be folded before it exceeds the iCalendar line length limit',
        calendarLocation: 'A very long location name with accents like Éden and enough text to require folding'
      })
    ], new Date('2026-07-01T00:00:00.000Z'), 'A very long events calendar name that should also be folded by the ICS renderer');

    for (const line of ics.split('\r\n').filter(Boolean)) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    }
    expect(ics).toContain('\r\n ');
  });

  it('records poll votes whose group poll id omits the sender participant suffix', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-poll-alias',
          pollWaMsgId: 'true_announce@g.us_poll-1_bot@lid'
        }));
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue({}),
          enabledFor: vi.fn().mockResolvedValue(true)
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        await hooks.onPollVote?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-07-01T12:00:00.000Z'),
          vote: pollVote('true_announce@g.us_poll-1', 'bob@lid', "I'm going ✅", 1)
        });

        expect(listVotes(db, 'evt-poll-alias')).toEqual([
          expect.objectContaining({
            voterWid: 'bob@lid',
            selectedOptionNames: ["I'm going ✅"],
            selectedOptionNumbers: [1]
          })
        ]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('hydrates open poll jobs through live readback and schedules the next watch', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-poll-hydrate',
          pollWaMsgId: 'poll-hydrate',
          startsAt: '2026-08-02T08:30:00.000Z',
          closeAt: '2026-08-02T00:30:00.000Z'
        }));
        const pollVotesFor = vi.fn().mockResolvedValue([
          pollVote('poll-hydrate', 'bob@c.us', "I'm going", 1, 'going')
        ]);
        const hooks = createEventsHooks({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          pollVotesFor
        }, { recoverJobs: false });

        const actions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date('2026-07-25T12:00:00.000Z'),
          jobName: EVENTS_JOBS.pollHydrate,
          payload: { eventId: 'evt-poll-hydrate' },
          runAt: new Date('2026-07-25T12:00:00.000Z')
        });

        expect(pollVotesFor).toHaveBeenCalledWith('poll-hydrate');
        expect(listVotes(db, 'evt-poll-hydrate')).toEqual([
          expect.objectContaining({
            voterWid: 'bob@c.us',
            selectedOptionIds: ['going'],
            selectedOptionNames: ["I'm going"],
            selectedOptionNumbers: [1]
          })
        ]);
        expect(actions).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: 'plugin.enqueueJob',
            jobName: EVENTS_JOBS.pollHydrate,
            payload: { eventId: 'evt-poll-hydrate' }
          }),
          expect.objectContaining({
            type: 'audit.record',
            action: 'events.poll_hydrate.refreshed'
          })
        ]));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('supports closed profile questions and suffix-derived create permissions', () => {
    const base = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...base,
        permissionSuffix: undefined,
        permission: 'events.create.climbing-night',
        questions: base.questions.map((question) => question.key === 'style'
          ? {
              ...question,
              type: 'choice',
              choices: [
                { id: 'bouldering', label: 'Bouldering' },
                { id: 'sport', label: 'Sport climbing' }
              ]
            }
          : question)
      }]
    }).eventProfiles[0]!;
    expect(profile.permissionSuffix).toBe('climbing-night');
    expect(eventProfilePermission(profile)).toBe('events.create.climbing-night');

    const now = new Date('2026-06-27T00:00:00.000Z');
    const initialData = eventInitialFlowData([profile], {
      profileId: 'climbing',
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        startTime: '09:30'
      }
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const definition = createEventFlowDefinition({
      t: (key, params) => {
        if (key === 'official.community-events.flow.datePrompt') return `${params?.prompt}`;
        if (key === 'official.community-events.flow.timePrompt') return `${params?.prompt}`;
        if (key === 'official.community-events.flow.confirm') return `Confirm?\n\n${params?.summary}`;
        return key;
      },
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData,
      now: () => now
    });
    expect(definition.initialStepId).toBe('q-climbing-style');
    expect(definition.steps['q-climbing-style']).toMatchObject({
      kind: 'choice',
      options: [
        { label: 'Bouldering', value: 'bouldering' },
        { label: 'Sport climbing', value: 'sport' }
      ]
    });
    expect(definition.steps['q-climbing-style']?.presentation).toBe('text');
    expect(definition.steps['confirm-climbing']?.presentation).toBe('text');

    const selected = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '1');
    expect(selected.status).toBe('continue');
    if (selected.status !== 'continue') return;
    const answers = eventFlowAnswers({ state: selected.state } as any, profile, 'Europe/Lisbon', 'en');
    expect(answers?.answers.style).toBe('Bouldering');
  });

  it('lets event creators skip optional text questions with symbol-only replies', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const now = new Date('2026-06-27T00:00:00.000Z');
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        optionalPromptSuffix: 'Send any symbol\n\n* to skip this question.\n',
        questions: baseProfile.questions.map((question) => question.key === 'style'
          ? { ...question, required: false }
          : question)
      }]
    }).eventProfiles[0]!;
    const initialData = eventInitialFlowData([profile], {
      profileId: 'climbing',
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        startTime: '09:30'
      }
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const definition = createEventFlowDefinition({
      t: eventFlowTestT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData,
      now: () => now
    });

    expect(definition.initialStepId).toBe('q-climbing-style');
    expect(profile.optionalPromptSuffix).toBe('Send any symbol\n\n* to skip this question.\n');
    expect(definition.steps['q-climbing-style']?.prompt).toBe('Climbing style\nSend any symbol\n\n* to skip this question.\n');

    const skipped = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '---');
    expect(skipped.status).toBe('continue');
    if (skipped.status !== 'continue') return;
    expect(skipped.state.currentStepId).toBe('confirm-climbing');
    expect(skipped.state.data['q-climbing-style']).toBeNull();
    const answers = eventFlowAnswers({ state: skipped.state } as any, profile, 'Europe/Lisbon', 'en');
    expect(answers?.answers).not.toHaveProperty('style');

    const resumed = createEventFlowDefinition({
      t: eventFlowTestT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: skipped.state.data,
      now: () => now
    });
    expect(resumed.initialStepId).toBe('confirm-climbing');
  });

  it('lets event creators skip optional choice and date questions with symbol-only replies', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const now = new Date('2026-06-27T00:00:00.000Z');
    const choiceProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        optionalPromptSuffix: 'Use symbols to skip.',
        questions: baseProfile.questions.map((question) => question.key === 'style'
          ? {
              ...question,
              type: 'choice',
              required: false,
              choices: [
                { id: 'bouldering', label: 'Bouldering' },
                { id: 'sport', label: 'Sport climbing' }
              ]
            }
          : question)
      }]
    }).eventProfiles[0]!;
    const choiceInitialData = eventInitialFlowData([choiceProfile], {
      profileId: 'climbing',
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        startTime: '09:30'
      }
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const choiceDefinition = createEventFlowDefinition({
      t: eventFlowTestT,
      profiles: [choiceProfile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: choiceInitialData,
      now: () => now
    });
    expect(choiceDefinition.steps['q-climbing-style']).toMatchObject({
      kind: 'choice',
      minSelections: 0,
      prompt: 'Climbing style\nUse symbols to skip.'
    });
    const skippedChoice = resolveFlowStepInput(choiceDefinition, {
      currentStepId: choiceDefinition.initialStepId,
      history: [],
      data: choiceInitialData
    }, '?!');
    expect(skippedChoice.status).toBe('continue');
    if (skippedChoice.status !== 'continue') return;
    expect(skippedChoice.state.currentStepId).toBe('confirm-climbing');
    expect(skippedChoice.state.data['q-climbing-style']).toEqual([]);

    const dateProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        optionalPromptSuffix: 'Reply with punctuation to skip.',
        questions: [
          ...baseProfile.questions.slice(0, 3),
          { key: 'rainDate', prompt: 'Backup date', type: 'date', required: false, choices: [] },
          baseProfile.questions[3]!
        ]
      }]
    }).eventProfiles[0]!;
    const dateInitialData = eventInitialFlowData([dateProfile], {
      profileId: 'climbing',
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        startTime: '09:30',
        style: 'Bouldering'
      }
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const dateDefinition = createEventFlowDefinition({
      t: eventFlowTestT,
      profiles: [dateProfile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: dateInitialData,
      now: () => now
    });
    expect(dateDefinition.initialStepId).toBe('q-climbing-rainDate');
    expect(dateDefinition.steps['q-climbing-rainDate']?.prompt).toBe('Backup date (date?)\nReply with punctuation to skip.');
    const skippedDate = resolveFlowStepInput(dateDefinition, {
      currentStepId: dateDefinition.initialStepId,
      history: [],
      data: dateInitialData
    }, '...');
    expect(skippedDate.status).toBe('continue');
    if (skippedDate.status !== 'continue') return;
    expect(skippedDate.state.currentStepId).toBe('confirm-climbing');
    expect(skippedDate.state.data['q-climbing-rainDate']).toBeNull();
  });

  it('asks event creators for date and time as separate questions', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const now = new Date('2026-06-27T21:20:00.000Z');
    const initialData = eventInitialFlowData([profile], {
      profileId: 'climbing',
      answers: {
        place: 'Sintra',
        style: 'Bouldering'
      }
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const definition = createEventFlowDefinition({
      t: (key, params) => {
        if (key === 'official.community-events.flow.datePrompt') return `${params?.prompt}`;
        if (key === 'official.community-events.flow.timePrompt') return `${params?.prompt}`;
        if (key === 'official.community-events.flow.confirmSummary') return `${params?.profile}\nWhen: ${params?.startsAt}`;
        if (key === 'official.community-events.flow.confirm') return `Confirm?\n\n${params?.summary}`;
        return key;
      },
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now: () => now,
      initialData
    });
    expect(definition.initialStepId).toBe('q-climbing-startDate');

    const withBundledDateTime = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '2026-07-11 09:30');
    expect(withBundledDateTime).toMatchObject({
      status: 'error',
      reply: 'official.community-events.flow.dateHasTime'
    });

    const withInvalidDate = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, 'not a date');
    expect(withInvalidDate).toMatchObject({
      status: 'error',
      reply: 'official.community-events.flow.dateInvalid'
    });

    const withDate = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '3 days from now');
    expect(withDate.status).toBe('continue');
    if (withDate.status !== 'continue') return;
    expect(withDate.state.currentStepId).toBe('q-climbing-startTime');
    expect(withDate.state.data['q-climbing-startDate']).toMatchObject({
      kind: 'event-date',
      year: 2026,
      month: 6,
      day: 30
    });

    const withTime = resolveFlowStepInput(definition, withDate.state, '18:30');
    expect(withTime.status).toBe('continue');
    if (withTime.status !== 'continue') return;
    expect(withTime.state.currentStepId).toBe('confirm-climbing');
    expect(withTime.state.data['q-climbing-startTime']).toMatchObject({
      kind: 'event-time',
      hour: 18,
      minute: 30
    });
    expect(definition.steps['confirm-climbing']?.promptForState?.(withTime.state))
      .toContain('When: Tuesday, 30-06-26 18:30 Europe/Lisbon');
  });

  it('allows optional event start time to be skipped and closes from date midnight', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        questions: baseProfile.questions.map((question) => question.key === 'startTime'
          ? { ...question, required: false }
          : question)
      }]
    }).eventProfiles[0]!;
    const now = new Date('2026-06-27T21:20:00.000Z');
    const initialData = eventInitialFlowData([profile], {
      profileId: 'climbing',
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        style: 'Bouldering'
      }
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const definition = createEventFlowDefinition({
      t: eventFlowTestT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData,
      now: () => now
    });

    expect(definition.initialStepId).toBe('q-climbing-startTime');
    const skipped = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '.');
    expect(skipped.status).toBe('continue');
    if (skipped.status !== 'continue') return;
    expect(skipped.state.currentStepId).toBe('confirm-climbing');
    const answers = eventFlowAnswers({ state: skipped.state } as any, profile, 'Europe/Lisbon', 'en');
    expect(answers?.startsAt.toISOString()).toBe('2026-07-10T23:00:00.000Z');
    expect(answers?.answers).not.toHaveProperty('startTime');
    expect(definition.steps['confirm-climbing']?.promptForState?.(skipped.state))
      .toContain('When: Saturday, 11-07-26 00:00 Europe/Lisbon');
    const materialized = materializeEventLifecycle({
      profile,
      answers: answers!,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Alice'
    });
    expect(materialized.closeAt.toISOString()).toBe('2026-07-10T15:00:00.000Z');
  });

  it('skips one-option profile selection for a single configured profile', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const initialData = eventInitialFlowData([profile], undefined);
    const definition = createEventFlowDefinition({
      t: (key, params) => {
        if (key === 'official.community-events.flow.datePrompt') return `${params?.prompt}`;
        if (key === 'official.community-events.flow.timePrompt') return `${params?.prompt}`;
        if (key === 'official.community-events.flow.confirm') return `Confirm?\n\n${params?.summary}`;
        return key;
      },
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData
    });

    expect(initialData).toMatchObject({ profile: 'climbing' });
    expect(definition.initialStepId).toBe('q-climbing-place');
    expect(definition.steps.profile?.presentation).toBe('text');
  });

  it('closes events from poll votes, creates subgroups, exports calendars, and cleans up', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = newEventId();
        insertEvent(db, {
          id: eventId,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          profileId: 'climbing',
          profileLabel: 'Climbing',
          origin: 'created',
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          actorWid: 'alice@c.us',
          actorLabel: 'Alice',
          announcementGroupWid: 'announce@g.us',
          pollWaMsgId: 'poll-1',
          pollQuestion: 'Bouldering in Sintra: Saturday, 11-07-26 By: Alice',
          pollOptions: [
            { id: 'going', label: "I'm going ✅", responseClassId: 'event_group_member' },
            { id: 'ride', label: "I want to go, but I'll need a ride 🚗", responseClassId: 'event_group_member' },
            { id: 'no', label: "I can't go", responseClassId: 'non_event_group_member' }
          ],
          responseClasses: [
            { id: 'event_group_member', label: 'Event group member', includeInEventGroup: true, includeInAttendanceCount: true },
            { id: 'non_event_group_member', label: 'Non event group member', includeInEventGroup: false, includeInAttendanceCount: false }
          ],
          answers: { place: 'Sintra', style: 'Bouldering', startDate: '2026-07-11', startTime: '09:30' },
          startsAt: '2026-07-11T08:30:00.000Z',
          timezone: 'Europe/Lisbon',
          closeAt: '2026-07-11T00:30:00.000Z',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          groupTitle: 'Bouldering in Sintra: Saturday, 11-07-26',
          calendarDurationMinutes: 180,
          calendarLocation: 'Sintra',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z'
        });

        const createSubgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
          const serviceInput = request.input as { title: string; participantWids: string[] };
          return {
            created: {
              chatId: 'event-group@g.us',
              title: serviceInput.title,
              participants: Object.fromEntries(serviceInput.participantWids.map((wid) => [
                wid,
                {
                  statusCode: 200,
                  message: 'added',
                  isGroupCreator: false,
                  isInviteV4Sent: wid === 'bob@c.us'
                }
              ]))
            },
            participantCount: serviceInput.participantWids.length
          };
        });
        const services = {
          call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
            createSubgroupServiceCall(request) as Promise<Output>
        };
        const dismantleManagedGroup = vi.fn(async () => ({
          chatId: 'event-group@g.us',
          removedWids: ['bob@c.us'],
          failedRemovals: [],
          archiveReplay: {
            chatId: 'event-group@g.us',
            fetched: 1,
            considered: 1,
            archived: 1,
            skipped: 0,
            skippedReasons: {}
          },
          steps: [
            { name: 'deleteChat' as const, status: 'succeeded' as const }
          ],
          communityUnlinked: false,
          left: true,
          chatDeleted: true,
          managementMarkedLeft: true,
        }));
        const ensureChatArchivePolicyForScope = vi.fn(async () => ({ scopeIds: ['scope-1'] }));
        const setConfig = vi.fn(async () => undefined);
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...baseProfile,
            poll: {
              ...baseProfile.poll,
              closeOffsetHoursBeforeStart: 24
            },
            unplanned: {
              ...baseProfile.unplanned,
              sendForPlannedEvents: true
            }
          }]
        });
        const getGroupInviteCode = vi.fn().mockResolvedValue('planned-invite-code');
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          services,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(currentConfig),
          enabledFor: vi.fn().mockResolvedValue(true),
          catalog: {
            listManifests: vi.fn(() => [eventsManifest]),
            enabledFor: vi.fn().mockResolvedValue(true),
            configFor: vi.fn().mockResolvedValue({})
          },
          pollVotesFor: vi.fn().mockResolvedValue([
            {
              pollWaMsgId: 'poll-1',
              pollChatId: 'announce@g.us',
              voterWid: 'bob@c.us',
              selectedOptions: [],
              selectedOptionIds: [],
              selectedOptionNames: ["I'm going ✅"],
              selectedOptionNumbers: [1]
            },
            {
              pollWaMsgId: 'poll-1',
              pollChatId: 'announce@g.us',
              voterWid: 'carol@c.us',
              selectedOptions: [],
              selectedOptionIds: [],
              selectedOptionNames: ["I can't go"],
              selectedOptionNumbers: [3]
            }
          ]),
          communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
          getGroupInviteCode,
          ensureChatArchivePolicyForScope,
          setConfig,
          dismantleManagedGroup
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const closeActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: new Date('2026-07-11T00:30:00.000Z')
        });

        expect(context.pollVotesFor).toHaveBeenCalledWith('poll-1');
        expect(listVotes(db, eventId)).toEqual([
          expect.objectContaining({
            voterWid: 'bob@c.us',
            selectedOptionNames: ["I'm going ✅"],
            selectedOptionNumbers: [1]
          }),
          expect.objectContaining({
            voterWid: 'carol@c.us',
            selectedOptionNames: ["I can't go"],
            selectedOptionNumbers: [3]
          })
        ]);
        expect(createSubgroupServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
          method: COMMUNITY_SUBGROUPS_CREATE_METHOD,
          scopeId: 'scope-1',
          actorWid: 'alice@c.us',
          groupWid: 'community@g.us',
          input: expect.objectContaining({
            title: 'Bouldering in Sintra: Saturday, 11-07-26',
            participantWids: ['bob@c.us'],
            parentCommunityWid: 'community@g.us'
          })
        }));
        expect(ensureChatArchivePolicyForScope).toHaveBeenCalledWith('scope-1');
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'event-group@g.us',
          closeAt: '2026-07-10T08:30:00.000Z'
        });
        expect(getGroupInviteCode).toHaveBeenCalledWith('event-group@g.us');
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'message.sendText',
          chatId: 'announce@g.us',
          text: expect.stringContaining('https://chat.whatsapp.com/planned-invite-code')
        }));
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup
        }));
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.closed',
          metadataJson: expect.objectContaining({ attendeeCount: 1 })
        }));
        const calendarPath = path.join(rootDir, 'profile-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-1', 'events.ics');
        expect(readFileSync(calendarPath, 'utf8')).toContain('SUMMARY:Bouldering in Sintra: Saturday\\, 11-07-26');

        await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId },
          runAt: new Date('2026-07-13T08:30:00.000Z')
        });

        expect(dismantleManagedGroup).toHaveBeenCalledWith({
          scopeId: 'scope-1',
          chatId: 'event-group@g.us',
          reason: 'event cleanup'
        });
        expect(getEvent(registry.open(EVENTS_DATABASE), eventId)?.groupLifecycleStatus).toBe('cleaned');
        expect(setConfig).toHaveBeenCalledWith('scope-1', {
          cleanup: {
            retryDelaysMinutes: [15, 60, 360, 1440],
            lastFailureMessage: '',
            lastFailureAt: ''
          }
        });
        const jsonLog = readFileSync(eventJsonLogPath({
          WHATSAPP_ACCOUNT_ID: 'profile-1',
          PLUGIN_DATABASE_DIR: rootDir
        } as never, 'scope-1'), 'utf8');
        expect(jsonLog).toContain('"action":"event.closed"');
        expect(jsonLog).toContain('"action":"event.cleaned"');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('fails close instead of creating a subgroup from stored votes when live poll readback is empty', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = newEventId();
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-1'
        }));
        upsertVote(db, eventId, pollVote('poll-1', 'bob@c.us', "I'm going", 1, 'going'));
        const createSubgroupServiceCall = vi.fn();
        const pollVotesFor = vi.fn().mockResolvedValue([]);
        const hooks = createEventsHooks({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          services: {
            call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
              createSubgroupServiceCall(request) as Promise<Output>
          },
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          pollVotesFor,
          communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
        }, { recoverJobs: false });

        const closeActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: new Date('2026-07-11T00:30:00.000Z')
        });

        expect(pollVotesFor).toHaveBeenCalledWith('poll-1');
        expect(createSubgroupServiceCall).not.toHaveBeenCalled();
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.failed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'Poll vote readback returned no live voters while stored vote rows exist; refusing stale stored-vote fallback.'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('queues a configured weather forecast for an event subgroup once', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const localDate = todayInTimezone('Europe/Lisbon');
        const startsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
        const eventId = 'evt-weather';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt,
          startsAtUtc: startsAt,
          localDate,
          localTime: '18:30',
          cleanupAt: new Date(Date.now() + 48 * 3_600_000).toISOString(),
          closedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }));
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const profile = baseConfig.eventProfiles[0]!;
        const config = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...profile,
            weather: {
              ...profile.weather,
              enabled: true,
              sendAtLocalTime: '00:00',
              template: 'Forecast {weatherDate} {weatherLocation}: {weatherSummary}'
            }
          }]
        });
        const forecast: WeatherForecastOutput = {
          provider: 'open-meteo',
          fetchedAt: new Date().toISOString(),
          location: { label: 'Lisbon', latitude: 38.7223, longitude: -9.1393, timezone: 'Europe/Lisbon' },
          units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
          days: [{
            date: localDate,
            temperatureMax: { value: 28, unit: '°C' },
            temperatureMin: { value: 18, unit: '°C' },
            precipitationSum: { value: 0, unit: 'mm' },
            windSpeedMax: { value: 14, unit: 'km/h' },
            weatherCode: 1
          }]
        };
        const weatherServiceCall = vi.fn(async (_request: PluginServiceCallInput) => forecast);
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          services: {
            call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
              weatherServiceCall(request) as Promise<Output>
          },
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n,
          configFor: vi.fn().mockResolvedValue(config),
          enabledFor: vi.fn().mockResolvedValue(true)
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const pollClosePayload = {
          eventId,
          deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          scheduleKind: 'poll-close' as const,
          scheduledAt: '2026-07-11T00:30:00.000Z'
        };
        const actions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.weatherForecast,
          payload: pollClosePayload,
          runAt: new Date()
        });
        const duplicateActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.weatherForecast,
          payload: pollClosePayload,
          runAt: new Date()
        });

        expect(weatherServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: WEATHER_SERVICE_ID,
          method: WEATHER_FORECAST_METHOD,
          scopeId: 'scope-1',
          input: expect.objectContaining({ days: 1 })
        }));
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'message.sendText',
          chatId: 'event-group@g.us',
          text: expect.stringContaining(`Forecast ${localDate} Lisbon`)
        }));
        expect(getEventWeatherDelivery(db, eventId, EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND)).toMatchObject({
          status: 'queued'
        });
        expect(duplicateActions).not.toContainEqual(expect.objectContaining({ type: 'message.sendText' }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('schedules optional daily weather forecasts after the poll-close forecast', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T09:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-weather-daily';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          localDate: '2026-07-11',
          localTime: '09:30',
          closeAt: '2026-07-10T08:30:00.000Z',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          closedAt: '2026-07-10T08:30:00.000Z',
          updatedAt: '2026-07-10T08:30:00.000Z'
        }));
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const profile = baseConfig.eventProfiles[0]!;
        const config = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...profile,
            weather: {
              ...profile.weather,
              enabled: true,
              sendDaily: true,
              sendAtLocalTime: '12:00',
              template: 'Forecast {weatherDate} {weatherLocation}: {weatherSummary}'
            }
          }]
        });
        const forecast: WeatherForecastOutput = {
          provider: 'open-meteo',
          fetchedAt: new Date().toISOString(),
          location: { label: 'Lisbon', latitude: 38.7223, longitude: -9.1393, timezone: 'Europe/Lisbon' },
          units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
          days: [{
            date: '2026-07-11',
            temperatureMax: { value: 28, unit: '°C' }
          }]
        };
        const weatherServiceCall = vi.fn(async (_request: PluginServiceCallInput) => forecast);
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          services: {
            call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
              weatherServiceCall(request) as Promise<Output>
          },
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n,
          configFor: vi.fn().mockResolvedValue(config),
          enabledFor: vi.fn().mockResolvedValue(true)
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const actions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.weatherForecast,
          payload: {
            eventId,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            scheduleKind: 'poll-close',
            scheduledAt: '2026-07-10T08:30:00.000Z'
          },
          runAt: new Date()
        });

        expect(weatherServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          input: expect.objectContaining({ days: 2 })
        }));
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'message.sendText',
          chatId: 'event-group@g.us'
        }));
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.weatherForecast,
          runAt: new Date('2026-07-10T11:00:00.000Z'),
          payload: expect.objectContaining({
            eventId,
            deliveryKind: 'forecast.daily.2026-07-10',
            scheduleKind: 'daily',
            scheduledAt: '2026-07-10T11:00:00.000Z'
          })
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('marks closed event subgroups cleaned when they are externally dismantled', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-external-clean';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-11T00:30:00.000Z'
        }));
        const setConfig = vi.fn().mockResolvedValue(undefined);
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        await hooks.onGroupDismantled?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'event-group@g.us',
          managementMode: 'MANAGE',
          receivedAt: new Date('2026-07-12T00:00:00.000Z'),
          chatId: 'event-group@g.us',
          source: { kind: 'native_control', controlId: 'group.dismantle' },
          result: {
            chatId: 'event-group@g.us',
            steps: [],
            removedParticipantWids: [],
            failedParticipantRemovals: [],
            communityUnlinked: false,
            left: true,
            chatDeleted: true,
            managementMarkedLeft: true
          }
        });

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'cleaned',
          cleanedAt: '2026-07-12T00:00:00.000Z',
          subgroupChatId: 'event-group@g.us'
        });
        expect(setConfig).toHaveBeenCalledWith('scope-1', {
          cleanup: {
            retryDelaysMinutes: [15, 60, 360, 1440],
            lastFailureMessage: '',
            lastFailureAt: ''
          }
        });

        const cleanupActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId },
          runAt: new Date('2026-07-13T08:30:00.000Z')
        });
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.job.skipped'
        }));
        const jsonLog = readFileSync(eventJsonLogPath({
          WHATSAPP_ACCOUNT_ID: 'profile-1',
          PLUGIN_DATABASE_DIR: rootDir
        } as never, 'scope-1'), 'utf8');
        expect(jsonLog).toContain('"action":"event.cleaned_external"');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers pending cleanup jobs from stored event lifecycles', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-pending-cleanup',
          pollWaMsgId: 'poll-pending-cleanup',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          closedAt: '2026-07-11T00:30:00.000Z'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-already-cleaned',
          pollWaMsgId: 'poll-already-cleaned',
          groupLifecycleStatus: 'cleaned',
          subgroupChatId: 'cleaned-group@g.us',
          cleanedAt: '2026-07-13T08:31:00.000Z'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-cancelled',
          pollWaMsgId: 'poll-cancelled',
          eventStatus: 'cancelled',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'cancelled-group@g.us'
        }));
        const queueAdd = vi.fn().mockResolvedValue(undefined);

        const enqueued = await recoverEventCleanupJobs({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: queueAdd } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true)
        });

        expect(enqueued).toBe(1);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.cleanup,
            scopeId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'source@g.us',
            payload: { eventId: 'evt-pending-cleanup', attempt: 0 }
          })
        }, expect.objectContaining({
          jobId: `${EVENTS_JOBS.cleanup}%3Aevt-pending-cleanup%3Astartup%3A2026-07-13T08%3A30%3A00.000Z%3A2026-07-01T00%3A00%3A00.000Z`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers open poll close jobs using the current profile close offset', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-open-poll',
          pollWaMsgId: 'poll-open',
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          closeAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-closed',
          pollWaMsgId: 'poll-closed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us'
        }));
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...baseProfile,
            poll: {
              ...baseProfile.poll,
              closeOffsetHoursBeforeStart: 24
            }
          }]
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);

        const enqueued = await recoverEventCloseJobs({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: queueAdd } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(currentConfig),
          enabledFor: vi.fn().mockResolvedValue(true)
        }, { now: new Date('2026-07-09T00:00:00.000Z') });

        expect(enqueued).toBe(1);
        expect(getEvent(db, 'evt-open-poll')).toMatchObject({
          closeAt: '2026-07-10T08:30:00.000Z'
        });
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            scopeId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'source@g.us',
            payload: { eventId: 'evt-open-poll' }
          })
        }, expect.objectContaining({
          jobId: `${EVENTS_JOBS.close}%3Aevt-open-poll%3Astartup%3A2026-07-10T08%3A30%3A00.000Z%3A2026-07-01T00%3A00%3A00.000Z`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers poll hydration jobs for open polls when live readback is available', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-open-poll',
          pollWaMsgId: 'poll-open',
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          closeAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z'
        }));
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...baseProfile,
            poll: {
              ...baseProfile.poll,
              closeOffsetHoursBeforeStart: 24
            }
          }]
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);

        const enqueued = await recoverEventPollHydrationJobs({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: queueAdd } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(currentConfig),
          enabledFor: vi.fn().mockResolvedValue(true),
          pollVotesFor: vi.fn().mockResolvedValue([])
        }, { now: new Date('2026-07-09T00:00:00.000Z') });

        expect(enqueued).toBe(1);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.pollHydrate,
            scopeId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'source@g.us',
            payload: { eventId: 'evt-open-poll' }
          })
        }, expect.objectContaining({
          jobId: `${EVENTS_JOBS.pollHydrate}%3Aevt-open-poll%3Astartup%3A2026-07-09T00%3A02%3A00.000Z`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers due open poll close jobs immediately before the event date has passed', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-due-open-poll',
          pollWaMsgId: 'poll-due',
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          closeAt: '2026-07-10T08:30:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z'
        }));
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...baseProfile,
            poll: {
              ...baseProfile.poll,
              closeOffsetHoursBeforeStart: 24
            }
          }]
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);

        const enqueued = await recoverEventCloseJobs({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: queueAdd } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(currentConfig),
          enabledFor: vi.fn().mockResolvedValue(true)
        }, { now: new Date('2026-07-10T12:00:00.000Z') });

        expect(enqueued).toBe(1);
        expect(getEvent(db, 'evt-due-open-poll')).toMatchObject({
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'poll_open',
          closeAt: '2026-07-10T08:30:00.000Z'
        });
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            payload: { eventId: 'evt-due-open-poll' }
          })
        }, expect.not.objectContaining({
          delay: expect.any(Number)
        }));
        expect(queueAdd.mock.calls[0]?.[2]).toMatchObject({
          jobId: `${EVENTS_JOBS.close}%3Aevt-due-open-poll%3Astartup-due%3A2026-07-10T08%3A30%3A00.000Z%3A2026-07-01T00%3A00%3A00.000Z`
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('marks due open poll events missed on startup after the scheduled event date', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-stale-open-poll',
          pollWaMsgId: 'poll-stale',
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          closeAt: '2026-07-10T08:30:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z'
        }));
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...baseProfile,
            poll: {
              ...baseProfile.poll,
              closeOffsetHoursBeforeStart: 24
            }
          }]
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);

        const enqueued = await recoverEventCloseJobs({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: queueAdd } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(currentConfig),
          enabledFor: vi.fn().mockResolvedValue(true)
        }, { now: new Date('2026-07-12T00:00:00.000Z') });

        expect(enqueued).toBe(0);
        expect(queueAdd).not.toHaveBeenCalled();
        expect(getEvent(db, 'evt-stale-open-poll')).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'missed',
          calendarStatus: 'hidden',
          error: expect.stringContaining('after the scheduled event date 2026-07-11')
        });
        expect(db.all('SELECT action FROM event_logs WHERE event_id = ? ORDER BY created_at ASC', 'evt-stale-open-poll')).toEqual([
          expect.objectContaining({ action: 'events.close.missed' })
        ]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('adopts a poll-only event and snapshots existing votes', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const pollVotesFor = vi.fn().mockResolvedValue([
          pollVote('poll-adopt', 'bob@c.us', "I'm going ✅", 1, 'going')
        ]);
        const botCapabilitiesFor = vi.fn().mockResolvedValue(groupCapabilities());
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            config: {
              enabled: true,
              timezone: 'Europe/Lisbon',
              eventProfiles: [{
                ...parseEventsConfig({}).eventProfiles[0]!,
                announcementGroupWid: 'announce@g.us'
              }]
            },
            pollVotesFor,
            botCapabilitiesFor,
            enqueuePluginJob
          }),
          adoption: {
            scopeId: 'scope-1',
            mode: 'poll',
            profileId: 'climbing',
            answers: {
              place: 'Sintra',
              ...eventInputDateHoursFromNow(24),
              style: 'Bouldering'
            },
            pollWaMsgId: 'poll-adopt',
            actorWid: 'operator@c.us',
            actorLabel: 'Operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(result.snapshotVoteCount).toBe(1);
        expect(result.event).toMatchObject({
          origin: 'adopted_poll',
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          pollWaMsgId: 'poll-adopt',
          pollQuestion: expect.stringContaining('Bouldering in Sintra')
        });
        expect(getEvent(db, result.event.id)).toMatchObject({
          origin: 'adopted_poll',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-adopt'
        });
        expect(listVotes(db, result.event.id)).toEqual([
          expect.objectContaining({
            voterWid: 'bob@c.us',
            selectedOptionIds: ['going'],
            selectedOptionNames: ["I'm going ✅"]
          })
        ]);
        expect(pollVotesFor).toHaveBeenCalledWith('poll-adopt');
        expect(botCapabilitiesFor).not.toHaveBeenCalled();
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.close,
          scopeId: 'scope-1',
          payload: { eventId: result.event.id },
          dedupeKey: `${EVENTS_JOBS.close}:${result.event.id}`
        }));
        const calendarPath = path.join(rootDir, 'profile-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-1', 'events.ics');
        expect(readFileSync(calendarPath, 'utf8')).toContain('SUMMARY:Bouldering in Sintra');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not reserve a poll when poll-only adoption cannot export the calendar', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const baseConfig = parseEventsConfig({});
        const pollVotesFor = vi.fn().mockResolvedValue([
          pollVote('poll-adopt', 'bob@c.us', "I'm going ✅", 1, 'going')
        ]);
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);

        await expect(adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            config: {
              ...baseConfig,
              calendars: [{
                ...baseConfig.calendars[0]!,
                directory: '../calendar'
              }],
              eventProfiles: [{
                ...baseConfig.eventProfiles[0]!,
                announcementGroupWid: 'announce@g.us'
              }]
            },
            pollVotesFor,
            enqueuePluginJob
          }),
          adoption: {
            scopeId: 'scope-1',
            mode: 'poll',
            profileId: 'climbing',
            answers: {
              place: 'Sintra',
              ...eventInputDateHoursFromNow(24),
              style: 'Bouldering'
            },
            pollWaMsgId: 'poll-adopt',
            actorWid: 'operator@c.us',
            actorLabel: 'Operator'
          }
        })).rejects.toThrow('Calendar directory cannot contain relative path segments.');

        expect(getEventByPoll(db, 'poll-adopt')).toBeUndefined();
        expect(pollVotesFor).toHaveBeenCalledWith('poll-adopt');
        expect(enqueuePluginJob).not.toHaveBeenCalled();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('adopts a group-only event after validating bot admin capabilities', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const pollVotesFor = vi.fn().mockResolvedValue([]);
        const registerManagedGroup = vi.fn().mockResolvedValue(undefined);
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            pollVotesFor,
            registerManagedGroup,
            enqueuePluginJob,
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities())
          }),
          adoption: {
            scopeId: 'scope-1',
            mode: 'group',
            profileId: 'climbing',
            answers: {
              place: 'Sintra',
              ...eventInputDateHoursFromNow(24),
              style: 'Bouldering'
            },
            subgroupChatId: 'event-group@g.us',
            actorWid: 'operator@c.us',
            actorLabel: 'Operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(result.event).toMatchObject({
          origin: 'adopted_group',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us'
        });
        expect(result.event.pollWaMsgId).toBeUndefined();
        expect(result.event.pollOptions).toEqual([]);
        expect(getEvent(db, result.event.id)).toMatchObject({
          origin: 'adopted_group',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us'
        });
        expect(registerManagedGroup).toHaveBeenCalledWith({
          scopeId: 'scope-1',
          chatId: 'event-group@g.us',
          displayName: expect.stringContaining('Bouldering in Sintra')
        });
        expect(pollVotesFor).not.toHaveBeenCalled();
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cleanup,
          scopeId: 'scope-1',
          payload: { eventId: result.event.id, attempt: 0 },
          dedupeKey: `${EVENTS_JOBS.cleanup}:${result.event.id}:adopted`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('fails group adoption when the bot is not an event group admin', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const registerManagedGroup = vi.fn().mockResolvedValue(undefined);
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            registerManagedGroup,
            enqueuePluginJob,
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities({
              botIsAdmin: false,
              canRemoveMembers: false
            }))
          }),
          adoption: {
            scopeId: 'scope-1',
            mode: 'group',
            profileId: 'climbing',
            answers: {
              place: 'Sintra',
              ...eventInputDateHoursFromNow(24),
              style: 'Bouldering'
            },
            subgroupChatId: 'event-group@g.us',
            actorWid: 'operator@c.us',
            actorLabel: 'Operator'
          }
        });

        expect(result).toMatchObject({
          status: 'failed',
          reason: expect.stringContaining('bot must be a member and group admin'),
          groupValidation: {
            chatId: 'event-group@g.us',
            botIsMember: true,
            botIsAdmin: false,
            canRemoveMembers: false
          }
        });
        expect(registerManagedGroup).not.toHaveBeenCalled();
        expect(enqueuePluginJob).not.toHaveBeenCalled();
        expect(db.all('SELECT id FROM event_records')).toEqual([]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('records cleanup failures for the operator console without deleting the subgroup', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = newEventId();
        insertEvent(db, {
          id: eventId,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          profileId: 'climbing',
          profileLabel: 'Climbing',
          origin: 'created',
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          actorWid: 'alice@c.us',
          actorLabel: 'Alice',
          announcementGroupWid: 'announce@g.us',
          pollWaMsgId: 'poll-1',
          pollQuestion: 'Bouldering in Sintra',
          pollOptions: [
            { id: 'going', label: "I'm going ✅", responseClassId: 'event_group_member' }
          ],
          responseClasses: [
            { id: 'event_group_member', label: 'Event group member', includeInEventGroup: true, includeInAttendanceCount: true }
          ],
          answers: { place: 'Sintra', style: 'Bouldering', startDate: '2026-07-11', startTime: '09:30' },
          startsAt: '2026-07-11T08:30:00.000Z',
          timezone: 'Europe/Lisbon',
          closeAt: '2026-07-11T00:30:00.000Z',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          groupTitle: 'Bouldering in Sintra',
          calendarDurationMinutes: 180,
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-11T00:30:00.000Z',
          closedAt: '2026-07-11T00:30:00.000Z'
        });

        const dismantleManagedGroup = vi.fn(async () => {
          throw new Error('archive unavailable');
        });
        const setConfig = vi.fn(async () => undefined);
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig,
          dismantleManagedGroup
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const cleanupActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId },
          runAt: new Date('2026-07-13T08:30:00.000Z')
        });

        expect(dismantleManagedGroup).toHaveBeenCalledWith({
          scopeId: 'scope-1',
          chatId: 'event-group@g.us',
          reason: 'event cleanup'
        });
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'cleanup_failed',
          calendarStatus: 'included',
          subgroupChatId: 'event-group@g.us',
          error: 'archive unavailable'
        });
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 1 }
        }));
        expect(setConfig).toHaveBeenCalledWith('scope-1', {
          cleanup: {
            retryDelaysMinutes: [15, 60, 360, 1440],
            lastFailureMessage: expect.stringContaining('archive unavailable'),
            lastFailureAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
          }
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('marks cleanup complete when dismantle leaves the subgroup despite participant removal failures', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = newEventId();
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-partial-cleanup',
          groupLifecycleStatus: 'cleanup_failed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z',
          error: 'previous cleanup failure'
        }));

        const dismantleManagedGroup = vi.fn().mockResolvedValue({
          chatId: 'event-group@g.us',
          removedWids: ['bob@c.us'],
          failedRemovals: [{ wid: 'carol@c.us', reason: 'forbidden' }],
          archiveReplay: {
            chatId: 'event-group@g.us',
            fetched: 1,
            considered: 1,
            archived: 1,
            skipped: 0,
            skippedReasons: {}
          },
          steps: [
            { name: 'removeParticipants' as const, status: 'partial' as const },
            { name: 'leaveGroup' as const, status: 'succeeded' as const },
            { name: 'managementCleanup' as const, status: 'succeeded' as const }
          ],
          communityUnlinked: false,
          left: true,
          chatDeleted: false,
          managementMarkedLeft: true
        });
        const setConfig = vi.fn(async () => undefined);
        const context: PluginRuntimeContext = {
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig,
          dismantleManagedGroup
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const cleanupActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId },
          runAt: new Date('2026-07-13T08:30:00.000Z')
        });

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'scheduled',
          groupLifecycleStatus: 'cleaned',
          calendarStatus: 'included',
          subgroupChatId: 'event-group@g.us'
        });
        expect(getEvent(db, eventId)?.error).toBeUndefined();
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleaned'
        }));
        expect(cleanupActions).not.toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob'
        }));
        expect(setConfig).toHaveBeenCalledWith('scope-1', {
          cleanup: {
            retryDelaysMinutes: [15, 60, 360, 1440],
            lastFailureMessage: '',
            lastFailureAt: ''
          }
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('skips close and cleanup jobs for cancelled events', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = newEventId();
        insertEvent(db, {
          id: eventId,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          profileId: 'climbing',
          profileLabel: 'Climbing',
          origin: 'created',
          eventStatus: 'cancelled',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'cancelled',
          actorWid: 'alice@c.us',
          actorLabel: 'Alice',
          announcementGroupWid: 'announce@g.us',
          pollWaMsgId: 'poll-cancelled',
          pollQuestion: 'Bouldering in Sintra',
          pollOptions: [
            { id: 'going', label: "I'm going", responseClassId: 'event_group_member' }
          ],
          responseClasses: [
            { id: 'event_group_member', label: 'Event group member', includeInEventGroup: true, includeInAttendanceCount: true }
          ],
          answers: { place: 'Sintra', style: 'Bouldering', startDate: '2026-07-11', startTime: '09:30' },
          startsAt: '2026-07-11T08:30:00.000Z',
          timezone: 'Europe/Lisbon',
          closeAt: '2026-07-11T00:30:00.000Z',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          groupTitle: 'Bouldering in Sintra',
          calendarDurationMinutes: 180,
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z',
          cancelledAt: '2026-07-02T00:00:00.000Z',
          cancelledByWid: 'alice@c.us',
          cancelledByLabel: 'Alice'
        });

        const pollVotesFor = vi.fn().mockResolvedValue([]);
        const dismantleManagedGroup = vi.fn().mockResolvedValue({
          chatId: 'event-group@g.us',
          removedWids: [],
          failedRemovals: [],
          archiveReplay: {
            chatId: 'event-group@g.us',
            fetched: 0,
            considered: 0,
            archived: 0,
            skipped: 0,
            skippedReasons: {}
          },
          steps: [],
          communityUnlinked: false,
          left: false,
          chatDeleted: false,
          managementMarkedLeft: false
        });
        const hooks = createEventsHooks({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          logger,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          pollVotesFor,
          dismantleManagedGroup
        }, { recoverJobs: false });

        const closeActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: new Date('2026-07-11T00:30:00.000Z')
        });
        const cleanupActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId },
          runAt: new Date('2026-07-13T08:30:00.000Z')
        });

        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.job.skipped'
        }));
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.job.skipped'
        }));
        expect(pollVotesFor).not.toHaveBeenCalled();
        expect(dismantleManagedGroup).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          calendarStatus: 'cancelled'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

function eventInputDateHoursFromNow(hours: number): { startDate: string; startTime: string } {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Lisbon',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(Date.now() + hours * 3_600_000));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    startDate: `${value('year')}-${value('month')}-${value('day')}`,
    startTime: `${value('hour')}:${value('minute')}`
  };
}

function todayInTimezone(timezone: string): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function adoptionContext(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  config?: Record<string, unknown> | undefined;
  botCapabilitiesFor?: PluginCommandContext['botCapabilitiesFor'] | undefined;
  pollVotesFor?: PluginCommandContext['pollVotesFor'] | undefined;
  registerManagedGroup?: PluginCommandContext['registerManagedGroup'] | undefined;
  enqueuePluginJob?: NonNullable<PluginCommandContext['enqueuePluginJob']> | undefined;
}): PluginCommandContext {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
  return {
    router: {} as never,
    permissions: {} as never,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: input.rootDir
    } as never,
    flowEngine: {} as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
    databases: input.registry,
    configFor: vi.fn().mockResolvedValue(parseEventsConfig(input.config ?? { enabled: true, timezone: 'Europe/Lisbon' })),
    enabledFor: vi.fn().mockResolvedValue(true),
    setConfig: vi.fn().mockResolvedValue(undefined),
    enqueuePluginJob: input.enqueuePluginJob ?? vi.fn().mockResolvedValue(undefined),
    ...(input.botCapabilitiesFor ? { botCapabilitiesFor: input.botCapabilitiesFor } : {}),
    ...(input.pollVotesFor ? { pollVotesFor: input.pollVotesFor } : {}),
    ...(input.registerManagedGroup ? { registerManagedGroup: input.registerManagedGroup } : {})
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

function pollVote(pollWaMsgId: string, voterWid: string, optionName: string, optionNumber: number, optionId?: string | undefined): PollVoteUpdate {
  return {
    pollWaMsgId,
    pollChatId: 'announce@g.us',
    voterWid,
    selectedOptions: [{ name: optionName, number: optionNumber, ...(optionId ? { id: optionId } : {}) }],
    selectedOptionIds: optionId ? [optionId] : [],
    selectedOptionNames: [optionName],
    selectedOptionNumbers: [optionNumber]
  };
}

function eventFixture(overrides: Partial<StoredEventRecord> = {}): StoredEventRecord {
  return {
    id: 'evt-fixture',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileLabel: 'Climbing',
    eventStatus: 'scheduled',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    actorWid: 'alice@c.us',
    actorLabel: 'Alice',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'poll-fixture',
    pollQuestion: 'Bouldering in Sintra',
    pollOptions: [
      { id: 'going', label: "I'm going", responseClassId: 'event_group_member' }
    ],
    responseClasses: [
      { id: 'event_group_member', label: 'Event group member', includeInEventGroup: true, includeInAttendanceCount: true }
    ],
    answers: { place: 'Sintra', style: 'Bouldering', startDate: '2026-07-11', startTime: '09:30' },
    startsAt: '2026-07-11T08:30:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-07-11T00:30:00.000Z',
    cleanupAt: '2026-07-13T08:30:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    calendarDurationMinutes: 180,
    calendarLocation: 'Sintra',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
    origin: overrides.origin ?? 'created'
  };
}
