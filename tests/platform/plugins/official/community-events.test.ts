import { historicalManifest } from '../../../fixtures/historicalHost';
import { bindHostPluginJobs } from './testUtils';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveFlowStepInput } from '../../../../src/adminBot/flows/flowEngine';
import { HistoricalI18n as I18nService } from '../../../fixtures/historicalHost';
import { logger } from '../../../../src/platform/logging/logger';
import type { PluginServiceCallInput } from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/services';
import {
  ManagedCommunitySubgroupPreCreateError,
  ManagedCommunitySubgroupProvisioningError
} from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/community-errors';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseValue
} from '../../../fixtures/historicalDatabase';
import { MemoryPluginDataStore } from './testUtils';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeContext } from '../../../../.cache/official-plugin-tests/community-events/src/runtime';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import type { PluginCommandContext, PluginPollVote } from '../../../../.cache/official-plugin-tests/community-events/src/runtime';
import type {
  CreatedCommunitySubgroupCandidate,
  CreatedGroupParticipantResult,
  GroupCapabilities,
  ManagedCommunitySubgroup,
  RequiredCreatorBinding
} from '../../../../src/platform/transport/transportTypes';
import {
  TransportCommunityLinkError,
  TransportCommunityLinkPreconditionError,
  TransportCommunitySubgroupPreCreateError,
  TransportProviderUnavailableError
} from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/transport-errors';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import {
  COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
  COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
  COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
  COMMUNITY_SUBGROUPS_SERVICE_ID
} from '../../../../.cache/official-plugin-tests/community-subgroups/src/serviceApi';
import {
  adoptEventLifecycle,
  sendAdoptedEventGroupHint
} from '../../../../.cache/official-plugin-tests/community-events/src/adoption';
import { voterWidsForResponseBehavior } from '../../../../.cache/official-plugin-tests/community-events/src/attendance';
import {
  eventAttendanceLifecycleRequest,
  eventAttendanceSnapshotSha256
} from '../../../../.cache/official-plugin-tests/community-events/src/attendanceLifecycle';
import { sendClaimedEventAnnouncement } from '../../../../.cache/official-plugin-tests/community-events/src/announcementDelivery';
import { cancelEventLifecycle } from '../../../../.cache/official-plugin-tests/community-events/src/cancellation';
import { sendEventCalendarHint } from '../../../../.cache/official-plugin-tests/community-events/src/calendarHint';
import { eventsCalendarSubscriptionUrl } from '../../../../.cache/official-plugin-tests/community-events/src/calendarSubscription';
import {
  DEFAULT_EVENT_SUBGROUP_SUGGESTION_PRE_FLOW_NOTICE_TEMPLATE,
  EVENT_SYSTEM_TEMPLATE_TOKENS,
  eventProfilePermission,
  localizeDefaultEventProfiles,
  localizeSubgroupSuggestionPreFlowNotice,
  parseEventsConfig
} from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  createEventsHooks,
  recoverEventAnnouncementDeliveryJobs,
  recoverEventCancellationArtifactJobs,
  recoverEventJobs,
  recoverEventCleanupJobs,
  recoverEventCloseJobs,
  recoverEventProvisioningJobs,
  recoverEventWeatherForecastJobs
} from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import { eventsManifest, EVENTS_DATABASE, EVENTS_JOBS, EVENTS_PLUGIN_ID, eventsDatabases } from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  createEventFlowDefinition,
  restoreEventFlowDefinition,
  eventFlowAnswers,
  eventFlowPastCompletionConfirmed,
  eventInitialFlowData,
  renderEventTemplate
} from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { parseEventDateTime } from '../../../../.cache/official-plugin-tests/community-events/src/datetime';
import { eventJsonLogPath } from '../../../../.cache/official-plugin-tests/community-events/src/log';
import { renderIcs, renderScopeCalendar } from '../../../../.cache/official-plugin-tests/community-events/src/ics';
import { materializeEventLifecycle } from '../../../../.cache/official-plugin-tests/community-events/src/materialize';
import {
  attemptUnplannedEventFinalization,
  enqueueEventPreCreateProvisioningRecovery,
  EVENT_PROVISIONING_LINK_MUTATION_ALLOWED_DELAY_MS,
  EVENT_PROVISIONING_LINK_VERIFY_ONLY_DELAY_MS,
  EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS,
  resumeEventProvisioning
} from '../../../../.cache/official-plugin-tests/community-events/src/provisioningRecovery';
import {
  eventLocationQuery,
  fixedEventLocation,
  geocodedEventLocation
} from '../../../../.cache/official-plugin-tests/community-events/src/eventLocation';
import {
  EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
  eventWeatherForecastJobRequests,
  eventWeatherForecastDaySelection,
  selectEventWeatherForecastDays,
  renderEventWeatherForecastDays,
  renderEventWeatherForecast
} from '../../../../.cache/official-plugin-tests/community-events/src/weather';
import {
  bindClaimedInitialPlannedEventProvisioningChild,
  claimEventAnnouncementDelivery,
  claimEventCleanup,
  EVENT_CLEANUP_CLAIM_LEASE_MS,
  claimScheduledKnownChildEventProvisioningAttempt,
  claimEventWeatherDelivery,
  claimInitialEventPreCreateProvisioningAttempt,
  checkpointClaimedEventProvisioningChild,
  completeEventWeatherDelivery,
  deferEventWeatherDelivery,
  eventsDatabase,
  expireKnownChildEventProvisioningForCleanup,
  completeUnplannedEventProvisioning,
  getEvent,
  getEventCleanupClaim,
  getEventAnnouncementDeliveryClaim,
  getEventByPoll,
  getUnplannedEventFinalization,
  getEventWeatherDelivery,
  haltClaimedEventPreCreateProvisioning,
  insertEvent,
  requestEventPollClose,
  listCalendarEvents,
  listCreatedGroupParticipants,
  listEventAnnouncementMessages,
  listVotes,
  markEventAnnouncementMessageDeleted,
  markClaimedEventPreCreateProvisioningMissed,
  markClaimedEventCleanupFailed,
  markClaimedEventReadyForCommunityLink,
  newEventId,
  renewClaimedEventCommunityLinkLease,
  prepareEventWeatherDelivery,
  recordCalendarPublicationStatus,
  recordEventAnnouncementMessage,
  saveCreatedGroupParticipants,
  updateEventStructuredData,
  upsertVote,
  type NewStoredEventRecord,
  type StoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  WEATHER_QUERY_METHOD,
  WEATHER_SERVICE_ID,
  type WeatherForecastOutput
} from '../../../../.cache/official-plugin-tests/weather/src/serviceApi';
import { weatherManifest } from '../../../../.cache/official-plugin-tests/weather/src/manifest';
import {
  POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
  POLL_ASSISTANT_LIFECYCLE_CANCEL_METHOD,
  POLL_ASSISTANT_LIFECYCLE_FINALIZE_METHOD,
  POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
  type PollAssistantLifecycleEnsureInput
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/lifecycleServiceApi';

const eventFlowTestT = (key: string, params?: Record<string, unknown>) => {
  if (key === 'official.community-events.flow.datePrompt') return `${params?.prompt} (date?)`;
  if (key === 'official.community-events.flow.timePrompt') return `${params?.prompt} (time?)`;
  if (key === 'official.community-events.flow.confirmSummary') return `${params?.profile}\nWhen: ${params?.startsAt}`;
  if (key === 'official.community-events.flow.confirm') return `Confirm?\n\n${params?.summary}`;
  if (key === 'official.community-events.flow.optionalPromptSuffix') return 'Reply with any symbol to skip.';
  return key;
};

function messagePlaceholders(value: string): string[] {
  return value.match(/\{[A-Za-z][A-Za-z0-9_-]*\}/g) ?? [];
}

const TEST_REQUIRED_CREATOR: RequiredCreatorBinding = {
  identityId: 'identity-alice',
  participantWid: 'alice@c.us',
  evidenceDigest: 'a'.repeat(64)
};

function testManagedEventSubgroup(
  chatId: string,
  title: string,
  participants: Record<string, CreatedGroupParticipantResult> = {}
): ManagedCommunitySubgroup {
  return {
    chatId,
    title,
    requiredCreator: TEST_REQUIRED_CREATOR,
    participants: {
      [TEST_REQUIRED_CREATOR.participantWid]: {
        statusCode: 200,
        message: 'creator membership confirmed',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed'
      },
      ...participants
    }
  };
}

function testEventSubgroupCandidate(
  chatId: string,
  title: string,
  parentCommunityWid = 'community@g.us'
): CreatedCommunitySubgroupCandidate {
  return {
    chatId,
    title,
    requiredCreator: TEST_REQUIRED_CREATOR,
    intendedParentCommunityJid: parentCommunityWid,
    participants: {
      [TEST_REQUIRED_CREATOR.participantWid]: {
        message: 'creator membership requires reconciliation',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }
  };
}

describe('official.community-events', () => {
  it('persists only authoritative required-creator membership states across recovery merges', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-creator-membership-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-creator-membership-state';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-creator-membership-state'
        }));
        const creator = {
          identityId: 'identity-creator',
          participantWid: 'creator@lid',
          evidenceDigest: 'a'.repeat(64)
        };
        saveCreatedGroupParticipants(db, eventId, {
          'creator@lid': {
            statusCode: 403,
            message: 'private invitation sent',
            isGroupCreator: false,
            isInviteV4Sent: true,
            requiredCreatorMembershipStatus: 'invite_pending'
          }
        }, creator);
        saveCreatedGroupParticipants(db, eventId, {
          'creator@lid': {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'invite_pending'
          }
        }, creator);
        expect(listCreatedGroupParticipants(db, eventId)).toEqual([
          expect.objectContaining({
            wid: 'creator@lid',
            identityId: 'identity-creator',
            statusCode: 200,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'invite_pending'
          })
        ]);

        saveCreatedGroupParticipants(db, eventId, {
          'creator@lid': {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, creator);
        expect(listCreatedGroupParticipants(db, eventId)[0]).toMatchObject({
          requiredCreatorMembershipStatus: 'membership_confirmed'
        });

        saveCreatedGroupParticipants(db, eventId, {
          'creator@lid': {
            statusCode: 207,
            message: 'later participant-only checkpoint',
            isGroupCreator: false,
            isInviteV4Sent: false
          }
        });
        expect(listCreatedGroupParticipants(db, eventId)[0]).toMatchObject({
          wid: 'creator@lid',
          identityId: 'identity-creator',
          evidenceDigest: 'a'.repeat(64),
          statusCode: 207,
          requiredCreatorMembershipStatus: 'membership_confirmed'
        });

        expect(() => saveCreatedGroupParticipants(db, eventId, {
          'creator@lid': {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, {
          identityId: 'identity-intruder',
          participantWid: 'creator@lid',
          evidenceDigest: 'c'.repeat(64)
        })).toThrow(/conflicting identity/);
        expect(listCreatedGroupParticipants(db, eventId)[0]).toMatchObject({
          identityId: 'identity-creator',
          evidenceDigest: 'a'.repeat(64)
        });

        expect(() => saveCreatedGroupParticipants(db, eventId, {
          'creator@lid': {
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'invalid_state' as never
          }
        }, creator)).toThrow(/check constraint/i);
        expect(listCreatedGroupParticipants(db, eventId)[0]).toMatchObject({
          requiredCreatorMembershipStatus: 'membership_confirmed'
        });

        saveCreatedGroupParticipants(db, eventId, {
          'creator@s.whatsapp.net': {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, {
          identityId: 'identity-creator',
          participantWid: 'creator@s.whatsapp.net',
          evidenceDigest: 'b'.repeat(64)
        });
        expect(listCreatedGroupParticipants(db, eventId)).toEqual([
          expect.objectContaining({
            wid: 'creator@s.whatsapp.net',
            identityId: 'identity-creator',
            evidenceDigest: 'b'.repeat(64),
            requiredCreatorMembershipStatus: 'membership_confirmed'
          })
        ]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('defaults subgroup suggestion conversion off and accepts only the explicit current policy shape', () => {
    expect(parseEventsConfig({}).subgroupSuggestionConversion).toEqual({
      policy: 'off',
      preFlowNotice: {
        enabled: true,
        template: DEFAULT_EVENT_SUBGROUP_SUGGESTION_PRE_FLOW_NOTICE_TEMPLATE
      }
    });
    expect(parseEventsConfig({
      subgroupSuggestionConversion: { policy: 'auto_convert' }
    }).subgroupSuggestionConversion).toEqual({
      policy: 'auto_convert',
      preFlowNotice: {
        enabled: true,
        template: DEFAULT_EVENT_SUBGROUP_SUGGESTION_PRE_FLOW_NOTICE_TEMPLATE
      }
    });
    expect(parseEventsConfig({
      subgroupSuggestionConversion: {
        policy: 'auto_convert',
        preFlowNotice: {
          enabled: false,
          template: 'Use the event setup flow instead.'
        }
      }
    }).subgroupSuggestionConversion.preFlowNotice).toEqual({
      enabled: false,
      template: 'Use the event setup flow instead.'
    });

    expect(() => parseEventsConfig({
      subgroupSuggestionConversion: { policy: 'enabled' }
    })).toThrow();
    expect(() => parseEventsConfig({
      subgroupSuggestionConversionPolicy: 'auto_convert'
    })).toThrow(/unrecognized/i);
    expect(() => parseEventsConfig({
      subgroupSuggestionConversion: {
        policy: 'auto_convert',
        suggestedTitle: 'Never use this as event prefill'
      }
    })).toThrow(/unrecognized/i);
    expect(() => parseEventsConfig({
      subgroupSuggestionConversion: {
        policy: 'auto_convert',
        preFlowNotice: {
          enabled: true,
          template: 'Suggested group: {suggestedTitle}'
        }
      }
    })).toThrow(/suggested subgroup titles/i);
  });

  it('ships and resolves localized subgroup suggestion text without title prefill tokens', () => {
    const ptCatalog = JSON.parse(readFileSync(
      path.resolve('.cache/official-plugin-tests/community-events/locales/pt-PT/official.community-events.json'),
      'utf8'
    )) as Record<string, string>;
    const keys = [
      'official.community-events.subgroupSuggestionConversion.policy.off',
      'official.community-events.subgroupSuggestionConversion.policy.auto_convert',
      'official.community-events.subgroupSuggestionConversion.preFlowNotice.template'
    ];

    for (const key of keys) {
      expect(eventsManifest.defaultMessages[key], key).toBeTruthy();
      expect(eventsManifest.defaultMessages[key], key).not.toMatch(/\{(?:suggested)?title\}/i);
      expect(ptCatalog[key], key).toBeTruthy();
    }

    const notice = parseEventsConfig({}).subgroupSuggestionConversion.preFlowNotice;
    expect(localizeSubgroupSuggestionPreFlowNotice(notice, (key) => ptCatalog[key] ?? key)).toEqual({
      enabled: true,
      template: ptCatalog['official.community-events.subgroupSuggestionConversion.preFlowNotice.template']
    });
    expect(localizeSubgroupSuggestionPreFlowNotice({
      enabled: true,
      template: 'A custom operator-authored notice.'
    }, () => 'must not replace authored text')).toEqual({
      enabled: true,
      template: 'A custom operator-authored notice.'
    });
  });

  it('localizes waiting and terminal no-child provisioning notices in English and pt-PT', () => {
    const ptCatalog = JSON.parse(readFileSync(
      path.resolve('.cache/official-plugin-tests/community-events/locales/pt-PT/official.community-events.json'),
      'utf8'
    )) as Record<string, string>;

    expect(eventsManifest.defaultMessages['official.community-events.unplannedProvisioningPending'])
      .toContain('was recorded, but its group setup is still waiting');
    expect(eventsManifest.defaultMessages['official.community-events.provisioningTerminal.attemptsExhausted'])
      .toContain('after all automatic attempts');
    expect(eventsManifest.defaultMessages['official.community-events.provisioningTerminal.cleanupExpired'])
      .toContain('before the event cleanup deadline');
    expect(ptCatalog['official.community-events.unplannedProvisioningPending'])
      .toContain('foi registado');
    expect(ptCatalog['official.community-events.provisioningTerminal.attemptsExhausted'])
      .toContain('todas as tentativas automáticas');
    expect(ptCatalog['official.community-events.provisioningTerminal.cleanupExpired'])
      .toContain('prazo de limpeza');
  });

  it('reassures and guides weather-location disambiguation in English and pt-PT', () => {
    const ptCatalog = JSON.parse(readFileSync(
      path.resolve('.cache/official-plugin-tests/community-events/locales/pt-PT/official.community-events.json'),
      'utf8'
    )) as Record<string, string>;
    const selectKey = 'official.community-events.location.select';
    const noResultsKey = 'official.community-events.location.noResults';
    const englishSelect = eventsManifest.defaultMessages[selectKey] ?? '';
    const englishNoResults = eventsManifest.defaultMessages[noResultsKey] ?? '';
    const portugueseSelect = ptCatalog[selectKey] ?? '';
    const portugueseNoResults = ptCatalog[noResultsKey] ?? '';

    expect(englishSelect).toContain('still in progress — nothing failed');
    expect(englishSelect).toContain('coordinates used for the weather forecast');
    expect(englishSelect).toContain('does not change the name or location shown in the event');
    expect(englishSelect).toContain('Reply with the correct number');
    expect(englishSelect).toContain('enter a more specific search');
    expect(englishSelect).toContain('locality or municipality');
    expect(englishNoResults).toContain('still in progress — nothing failed');
    expect(englishNoResults).toContain('coordinates used for the weather forecast');
    expect(englishNoResults).toContain('Enter a more specific search');
    expect(englishNoResults).toContain('/cancel, or /stop');

    expect(portugueseSelect).toBe(
      'Este pedido continua em curso — nada falhou. Este passo confirma as coordenadas usadas na previsão meteorológica e determina automaticamente o fuso horário do evento; não altera o nome nem o local apresentado no evento.\n\n' +
      'Qual destes resultados corresponde a “{displayPlace}”? Pesquisa usada: “{searchQuery}”. Responde com o número correto. Se nenhum corresponder, escreve uma pesquisa mais específica, como a localidade ou o concelho.'
    );
    expect(portugueseNoResults).toContain('continua em curso — nada falhou');
    expect(portugueseNoResults).toContain('coordenadas usadas na previsão meteorológica');
    expect(portugueseNoResults).toContain('não altera o nome nem o local apresentado no evento');
    expect(portugueseNoResults).toContain('Escreve uma pesquisa mais específica');
    expect(portugueseNoResults).toContain('localidade ou o concelho');
    expect(portugueseNoResults).toContain('/cancel, ou /stop');

    expect(messagePlaceholders(englishSelect)).toEqual(['{displayPlace}', '{searchQuery}']);
    expect(messagePlaceholders(portugueseSelect)).toEqual(['{displayPlace}', '{searchQuery}']);
    expect(messagePlaceholders(englishNoResults)).toEqual(['{searchQuery}']);
    expect(messagePlaceholders(portugueseNoResults)).toEqual(['{searchQuery}']);
    expect(englishSelect).toContain('automatically determines the event timezone');
  });

  it('validates its manifest and renders the default climbing profile', () => {
    expect(() => validatePluginManifest(historicalManifest(eventsManifest))).not.toThrow();
    const config = parseEventsConfig({});
    const profile = config.eventProfiles[0]!;
    expect(profile.eventGroupHint).toMatchObject({
      sendForUnplannedEvents: true,
      sendForPlannedEvents: false,
      sendForAdoptedEvents: false
    });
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
    })).toBe('Bouldering in Sintra: Sat, 11-07-26 By: Alice');
    expect(renderEventTemplate({
      template: profile.eventGroupHint.template,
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
        spanKind: 'day_trip',
        pollPhase: 'poll',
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
        location: {
          source: 'fixed',
          label: 'Sintra',
          latitude: 38.8029,
          longitude: -9.3817,
          timezone: 'Europe/Lisbon'
        },
        weather: {
          enabled: true,
          sendOnPollClose: false,
          sendDaily: true,
          sendAtLocalTime: '07:15',
          template: 'Weather for {groupDisplayName}: {weatherSummary}'
        }
      }]
    });

    expect(configured.eventProfiles[0]?.weather).toMatchObject({
      enabled: true,
      sendOnPollClose: false,
      sendDaily: true,
      sendAtLocalTime: '07:15'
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
    })).not.toThrow();
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        location: {
          source: 'fixed',
          label: 'Sintra',
          timezone: 'Europe/Lisbon'
        },
        weather: { enabled: true }
      }]
    })).toThrow(/"latitude"/);
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: {
          enabled: true,
          template: 'Weather: {unknownWeatherToken}'
        }
      }]
    })).toThrow(/unknown (?:template variable|condition field)/i);
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        weather: {
          enabled: true,
          locationSource: 'weather-scope'
        }
      }]
    })).toThrow(/Unrecognized key/);
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        location: {
          source: 'question',
          questionKey: 'startDate'
        }
      }]
    })).toThrow(/text or choice question/);
  });

  it('materializes fixed and confirmed question-driven event locations', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const fixedProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        location: {
          source: 'fixed',
          label: 'Praia da Califórnia',
          latitude: 38.4437,
          longitude: -9.1011,
          timezone: 'Europe/Lisbon'
        }
      }]
    }).eventProfiles[0]!;

    expect(fixedEventLocation(fixedProfile, 'UTC')).toEqual({
      source: 'fixed',
      displayLabel: 'Praia da Califórnia',
      resolvedLabel: 'Praia da Califórnia',
      latitude: 38.4437,
      longitude: -9.1011,
      timezone: 'Europe/Lisbon'
    });
    expect(eventLocationQuery(baseProfile, { place: 'Sintra' })).toBe('Sintra');
    expect(geocodedEventLocation({
      query: 'Sintra',
      timezone: 'Europe/Lisbon',
      provider: 'nominatim',
      place: {
        label: 'Sintra, Lisbon, Portugal',
        point: { latitude: 38.8029, longitude: -9.3817 },
        address: {},
        providerRef: '123',
        attribution: {
          text: 'OpenStreetMap contributors',
          url: 'https://www.openstreetmap.org/copyright'
        }
      }
    })).toEqual({
      source: 'question',
      displayLabel: 'Sintra',
      resolvedLabel: 'Sintra, Lisbon, Portugal',
      latitude: 38.8029,
      longitude: -9.3817,
      timezone: 'Europe/Lisbon',
      query: 'Sintra',
      provider: 'nominatim',
      providerRef: '123'
    });
  });

  it('formats event weather as localized multiline sections without weather code', () => {
    const i18n = new I18nService();
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const forecastDay: WeatherForecastOutput['days'][number] = {
      date: '2026-07-26',
      temperatureMax: { value: 29, unit: '°C' },
      temperatureMin: { value: 19.6, unit: '°C' },
      relativeHumidityMax: { value: 82, unit: '%' },
      relativeHumidityMin: { value: 47, unit: '%' },
      relativeHumidityMean: { value: 64, unit: '%' },
      precipitationSum: { value: 0, unit: 'mm' },
      precipitationProbabilityMax: { value: 0, unit: '%' },
      windSpeedMax: { value: 17.9, unit: 'km/h' },
      windGustsMax: { value: 43.6, unit: 'km/h' },
      windDirectionDominant: { value: 350, unit: '°' },
      weatherCode: 1
    };

    const messages = renderEventWeatherForecast({
      event: eventFixture({
        groupLifecycleStatus: 'poll_closed',
        subgroupChatId: 'event-group@g.us',
        subgroupTitle: 'weather-e2e in Lisbon weather E2E: Sun, 26-07-26',
        startsAt: '2026-07-26T08:00:00.000Z',
        startsAtUtc: '2026-07-26T08:00:00.000Z',
        localDate: '2026-07-26',
        localTime: '08:00'
      }),
      profile,
      report: {
        provider: 'open-meteo',
        fetchedAt: '2026-07-26T00:35:23.958Z',
        location: {
          label: 'Lisbon',
          latitude: 38.7223,
          longitude: -9.1393,
          timezone: 'Europe/Lisbon'
        },
        units: {
          temperatureUnit: 'celsius',
          windSpeedUnit: 'kmh',
          precipitationUnit: 'mm'
        },
        days: [forecastDay]
      },
      forecastDay,
      t: i18n.translator('en'),
      locale: 'en'
    });

    expect(messages.meteorologicalText).toBe([
      'Weather for weather-e2e in Lisbon weather E2E: Sun, 26-07-26 on 2026-07-26:',
      '*Temperature*: High: 29 °C, Low: 19.6 °C',
      '*Relative humidity*: Maximum: 82 %, Minimum: 47 %, Mean: 64 %',
      '*Precipitation*: 0 mm, Precipitation chance: 0 %',
      '*Wind*: Speed: 17.9 km/h, Gust: 43.6 km/h, Direction: 350 °'
    ].join('\n'));
    expect(messages.meteorologicalText).not.toContain('Weather code');
    expect(messages.marineText).toBeUndefined();
  });

  it('uses the resolved locale for event weather date tokens and numbers', () => {
    const t = (key: string) => {
      const messages: Record<string, string> = {
        'official.community-events.weather.section.temperature': 'Temperatura',
        'official.community-events.weather.section.relativeHumidity': 'Humidade relativa',
        'official.community-events.weather.section.precipitation': 'Precipitacao',
        'official.community-events.weather.section.wind': 'Vento',
        'official.community-events.weather.metric.temperatureMax': 'Maxima',
        'official.community-events.weather.metric.temperatureMin': 'Minima',
        'official.community-events.weather.metric.relativeHumidityMax': 'Maxima',
        'official.community-events.weather.metric.relativeHumidityMin': 'Minima',
        'official.community-events.weather.metric.relativeHumidityMean': 'Media',
        'official.community-events.weather.metric.precipitationProbability': 'Probabilidade de precipitacao',
        'official.community-events.weather.metric.windSpeed': 'Velocidade',
        'official.community-events.weather.metric.windGust': 'Rajada',
        'official.community-events.weather.metric.windDirection': 'Direcao',
        'official.community-events.weather.none': 'Nao foram devolvidas metricas meteorologicas configuradas.'
      };
      return messages[key] ?? key;
    };
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const profile = {
      ...baseProfile,
      weather: {
        ...baseProfile.weather,
        template: 'Previsao do tempo para {weatherLocation}: {weekday}, {dd}-{mm}-{yy}\n{weatherSummary}'
      }
    };
    const forecastDay: WeatherForecastOutput['days'][number] = {
      date: '2026-07-28',
      temperatureMax: { value: 27.2, unit: '°C' },
      temperatureMin: { value: 18.3, unit: '°C' },
      relativeHumidityMax: { value: 97, unit: '%' },
      relativeHumidityMin: { value: 54, unit: '%' },
      relativeHumidityMean: { value: 75, unit: '%' },
      precipitationSum: { value: 0, unit: 'mm' },
      precipitationProbabilityMax: { value: 0, unit: '%' },
      windSpeedMax: { value: 13.5, unit: 'km/h' },
      windGustsMax: { value: 28.8, unit: 'km/h' },
      windDirectionDominant: { value: 308, unit: '°' }
    };

    const messages = renderEventWeatherForecast({
      event: eventFixture({
        groupLifecycleStatus: 'poll_closed',
        subgroupChatId: 'event-group@g.us',
        subgroupTitle: 'Praia da California',
        startsAt: '2026-07-28T08:30:00.000Z',
        startsAtUtc: '2026-07-28T08:30:00.000Z',
        localDate: '2026-07-28',
        localTime: '09:30'
      }),
      profile,
      report: {
        provider: 'open-meteo',
        fetchedAt: '2026-07-28T00:35:23.958Z',
        location: {
          label: 'Praia da California',
          latitude: 38.4446,
          longitude: -9.1015,
          timezone: 'Europe/Lisbon'
        },
        units: {
          temperatureUnit: 'celsius',
          windSpeedUnit: 'kmh',
          precipitationUnit: 'mm'
        },
        days: [forecastDay]
      },
      forecastDay,
      t,
      locale: 'pt-PT'
    });

    expect(messages.meteorologicalText).toBe([
      'Previsao do tempo para Praia da California: ter, 28-07-26',
      '*Temperatura*: Maxima: 27,2 °C, Minima: 18,3 °C',
      '*Humidade relativa*: Maxima: 97 %, Minima: 54 %, Media: 75 %',
      '*Precipitacao*: 0 mm, Probabilidade de precipitacao: 0 %',
      '*Vento*: Velocidade: 13,5 km/h, Rajada: 28,8 km/h, Direcao: 308 °'
    ].join('\n'));
    expect(messages.meteorologicalText).not.toContain('Tuesday');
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
        'official.community-events.flow.optionalPromptSuffix': 'Texto opcional padrão.',
        'official.community-events.profile.climbing.label': 'Escalada',
        'official.community-events.profile.climbing.question.place': 'Onde',
        'official.community-events.profile.climbing.question.startDate': 'Data',
        'official.community-events.profile.climbing.question.startTime': 'Hora',
        'official.community-events.profile.climbing.question.style': 'Estilo de escalada',
        'official.community-events.profile.climbing.poll.titleTemplate': '{style} em {place}: {weekday}, {dd}-{mm}-{yy} Por: {creatorDisplayName}',
        'official.community-events.profile.climbing.group.titleTemplate': '{style} em {place}: {weekday}, {dd}-{mm}-{yy}',
        'official.community-events.profile.climbing.eventGroupHint.template': '{creatorDisplayName} criou {groupDisplayName}: {groupJoinUrl}',
        'official.community-events.profile.climbing.calendar.titleTemplate': '{style} em {place}',
        'official.community-events.profile.climbing.calendar.hint.template': 'Subscreve o calendario {calendarDisplayName}: {calendarSubscriptionUrl}',
        'official.community-events.profile.climbing.weather.template': 'Meteorologia para {groupDisplayName} em {weatherDate}:\n{weatherSummary}',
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
    expect(profile.optionalPromptSuffix).toBe('Texto opcional padrão.');
    expect(profile.questions.map((question) => question.prompt)).toEqual(['Onde', 'Data', 'Hora', 'Estilo de escalada']);
    expect(profile.poll.options.map((option) => option.label)).toEqual(['Vou', 'Preciso de boleia']);
    expect(profile.eventGroupHint.template).toBe('{creatorDisplayName} criou {groupDisplayName}: {groupJoinUrl}');
    expect(profile.calendar.titleTemplate).toBe('{style} em {place}');
    expect(profile.calendar.hint.template).toBe('Subscreve o calendario {calendarDisplayName}: {calendarSubscriptionUrl}');
    expect(profile.weather.template).toBe('Meteorologia para {groupDisplayName} em {weatherDate}:\n{weatherSummary}');
    expect(definition.steps.profile).toMatchObject({
      prompt: 'Que tipo de evento?',
      options: [{ label: 'Escalada', value: 'climbing' }]
    });

    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const savedProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        permissionSuffix: 'climbing-special',
        optionalPromptSuffix: 'Texto definido pelo operador.',
        poll: {
          ...baseProfile.poll,
          closeOffsetHoursBeforeStart: 12
        },
        group: {
          ...baseProfile.group,
          cleanupOffsetHoursAfterEnd: 72
        }
      }]
    }).eventProfiles[0]!;
    const localizedSavedProfile = localizeDefaultEventProfiles([savedProfile], t)[0]!;

    expect(localizedSavedProfile.permissionSuffix).toBe('climbing-special');
    expect(localizedSavedProfile.optionalPromptSuffix).toBe('Texto definido pelo operador.');
    expect(localizedSavedProfile.poll.closeOffsetHoursBeforeStart).toBe(12);
    expect(localizedSavedProfile.group.cleanupOffsetHoursAfterEnd).toBe(72);
    expect(localizedSavedProfile.label).toBe('Escalada');
    expect(localizedSavedProfile.eventGroupHint.template).toBe('{creatorDisplayName} criou {groupDisplayName}: {groupJoinUrl}');
    expect(localizedSavedProfile.calendar.hint.template).toBe('Subscreve o calendario {calendarDisplayName}: {calendarSubscriptionUrl}');
    expect(localizedSavedProfile.questions.map((question) => question.prompt)).toEqual(['Onde', 'Data', 'Hora', 'Estilo de escalada']);

    const legacyDurationProfile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        group: {
          titleTemplate: baseProfile.group.titleTemplate,
          cleanupOffsetHoursAfterStart: 72
        },
        calendar: {
          ...baseProfile.calendar,
          durationMinutes: 2 * 24 * 60
        }
      }]
    }).eventProfiles[0]!;
    expect(legacyDurationProfile.group.cleanupOffsetHoursAfterEnd).toBe(72);
    expect(legacyDurationProfile.calendar.durationMinutes).toBe(1439);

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
        eventGroupHint: {
          ...baseProfile.eventGroupHint,
          template: '{creatorDisplayName}\n\n* {groupJoinUrl}\n'
        },
        calendar: {
          ...baseProfile.calendar,
          titleTemplate: '{style}\n\n{place}',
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
    expect(profile.eventGroupHint.template).toBe('{creatorDisplayName}\n\n* {groupJoinUrl}\n');
    expect(profile.calendar.titleTemplate).toBe('{style}\n\n{place}');
    expect(profile.calendar.descriptionTemplate).toBe('{style}\n\n*');
    expect(profile.calendar.hint.template).toBe('{calendarDisplayName}\n\n* {calendarSubscriptionUrl}\n');
  });

  it('normalizes previous event group hint config into the current path', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const {
      eventGroupHint: _currentEventGroupHint,
      ...savedProfileBeforeRename
    } = baseProfile;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...savedProfileBeforeRename,
        unplanned: {
          announcementTemplate: '{creatorDisplayName} {groupDisplayName} {groupJoinUrl}',
          sendForUnplannedEvents: false,
          sendForPlannedEvents: true,
          sendForAdoptedEvents: true
        }
      }]
    }).eventProfiles[0]!;

    expect(profile.eventGroupHint).toMatchObject({
      template: '{creatorDisplayName} {groupDisplayName} {groupJoinUrl}',
      sendForUnplannedEvents: false,
      sendForPlannedEvents: true,
      sendForAdoptedEvents: true
    });
    expect(profile).not.toHaveProperty('unplanned');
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

  it('rejects removed calendar configuration paths instead of preserving legacy shims', () => {
    expect(() => parseEventsConfig({
      enabled: true,
      announcementGroupWid: 'legacy-announce@g.us',
      calendar: {
        enabled: false,
        directory: 'legacy-calendar',
        subscriptionToken: 'legacy-token'
      }
    })).toThrow();

    const calendar = parseEventsConfig({}).calendars[0]!;
    expect(() => parseEventsConfig({
      calendars: [{
        ...calendar,
        piwigo: { enabled: true, calendarId: 'events' }
      }]
    })).toThrow();
    expect(() => parseEventsConfig({
      calendars: [{
        ...calendar,
        publication: {
          ...calendar.publication,
          downloadUrl: 'https://calendar.example/legacy-download'
        }
      }]
    })).toThrow();
    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...parseEventsConfig({}).eventProfiles[0]!,
        calendar: {
          ...parseEventsConfig({}).eventProfiles[0]!.calendar,
          directory: 'legacy-profile-calendar'
        }
      }]
    })).toThrow();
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
        eventGroupHint: {
          ...profile.eventGroupHint,
          template: '{creatorDisplayName} {groupDisplayName} {groupJoinUrl}'
        },
        poll: {
          ...profile.poll,
          titleTemplate: '{style} {groupJoinUrl}'
        }
      }]
    })).toThrow(/unknown (?:template variable|condition field) \{groupJoinUrl\}/i);

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...profile,
        eventGroupHint: {
          ...profile.eventGroupHint,
          template: '{creatorDisplayName} {groupDisplayName} {groupJoinUrl}'
        },
        poll: {
          ...profile.poll,
          titleTemplate: '{style} {place}'
        },
        calendar: {
          ...profile.calendar,
          titleTemplate: '{style} {groupJoinUrl}'
        }
      }]
    })).toThrow(/unknown (?:template variable|condition field) \{groupJoinUrl\}/i);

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
    })).toThrow(/unknown (?:template variable|condition field) \{calendarSubscriptionURL\}/i);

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

  it('rejects question keys reserved for every kind of system template data', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    expect(EVENT_SYSTEM_TEMPLATE_TOKENS).toEqual(expect.arrayContaining([
      'weekday',
      'profileId',
      'eventId',
      'calendarSubscriptionUrl',
      'weatherSummary'
    ]));

    for (const token of EVENT_SYSTEM_TEMPLATE_TOKENS) {
      expect(() => parseEventsConfig({
        eventProfiles: [{
          ...profile,
          questions: profile.questions.map((question) => question.key === 'style'
            ? { ...question, key: token }
            : question)
        }]
      }), token).toThrow(`question key ${token} is reserved for system template data`);
    }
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
    expect(parseEventsConfig(manifestConfig).eventProfiles[0]?.poll.options).toEqual([
      { id: 'old', label: 'Old shape', responseClassId: 'event_group_member' },
      { id: 'not_going', label: 'Not going', responseClassId: 'non_event_group_member' }
    ]);
  });

  it('exports active and cancelled calendar events based on calendar status', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          id: 'evt-active',
          pollWaMsgId: 'poll-active',
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          calendarId: 'events',
          groupTitle: 'Active climb'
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
          id: 'evt-completed',
          pollWaMsgId: 'poll-completed',
          eventStatus: 'completed',
          groupLifecycleStatus: 'cleaned',
          calendarStatus: 'included',
          groupTitle: 'Completed climb',
          cleanedAt: '2026-07-12T00:00:00.000Z'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-hidden',
          pollWaMsgId: 'poll-hidden',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          groupTitle: 'Hidden failed climb'
        }));

        const calendarEvents = listCalendarEvents(db, 'scope-1', 'events');
        expect(calendarEvents.map((event) => event.id)).toEqual(['evt-active', 'evt-cancelled', 'evt-completed']);

        const ics = renderIcs(calendarEvents, new Date('2026-07-01T00:00:00.000Z'));
        expect(ics).toContain('X-WR-CALNAME:Events');
        expect(ics).toContain('NAME:Events');
        expect(ics).toContain('SUMMARY:Active climb');
        expect(ics).toContain('SUMMARY:Cancelled climb');
        expect(ics).toContain('SUMMARY:Completed climb');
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

  it('advances the ICS sequence when an all-day event gains a start time', () => {
    const allDay = eventFixture({
      id: 'evt-sequence',
      localDate: '2026-08-29',
      localTime: undefined,
      startsAt: '2026-08-28T23:00:00.000Z',
      updatedAt: '2026-08-27T09:00:00.000Z'
    });
    const timed = eventFixture({
      ...allDay,
      localTime: '15:00',
      startsAt: '2026-08-29T14:00:00.000Z',
      updatedAt: '2026-08-27T09:32:53.163Z'
    });

    const allDayIcs = renderIcs([allDay], new Date('2026-08-27T10:00:00.000Z'));
    const timedIcs = renderIcs([timed], new Date('2026-08-27T10:00:00.000Z'));
    const allDaySequence = Number(/SEQUENCE:(\d+)/u.exec(allDayIcs)?.[1]);
    const timedSequence = Number(/SEQUENCE:(\d+)/u.exec(timedIcs)?.[1]);

    expect(allDayIcs).toContain('DTSTART;VALUE=DATE:20260829');
    expect(timedIcs).toContain('DTSTART:20260829T140000Z');
    expect(timedSequence).toBeGreaterThan(allDaySequence);
  });

  it('uses the persisted event title when a profile has no calendar title template', () => {
    const baseConfig = parseEventsConfig({});
    const baseProfile = baseConfig.eventProfiles[0]!;
    const { titleTemplate: _removedTitleTemplate, ...legacyCalendar } = baseProfile.calendar;
    const config = parseEventsConfig({
      ...baseConfig,
      eventProfiles: [{
        ...baseProfile,
        group: {
          ...baseProfile.group,
          titleTemplate: "{style} em '{place}': {weekday}, {dd}-{mm}-{yy}"
        },
        calendar: legacyCalendar
      }]
    });

    const ics = renderScopeCalendar(config, 'scope-1', 'events', [eventFixture({
      groupTitle: "Bloco em 'Praia da Califórnia': sexta-feira, 31-07-26",
      answers: {
        place: 'Praia da Califórnia',
        style: 'Bloco',
        startDate: '2026-07-31',
        startTime: '14:00'
      }
    })]);

    expect(ics.replace(/\r\n /g, '')).toContain(
      "SUMMARY:Bloco em 'Praia da Califórnia': sexta-feira\\, 31-07-26"
    );
  });

  it('keeps historical events in their persisted calendar after profile rename or removal', () => {
    const baseConfig = parseEventsConfig({});
    const originalProfile = baseConfig.eventProfiles[0]!;
    const renamedProfileConfig = parseEventsConfig({
      ...baseConfig,
      eventProfiles: [{
        ...originalProfile,
        id: 'renamed-climbing-profile',
        label: 'Renamed climbing profile'
      }]
    });
    const removedProfileConfig = parseEventsConfig({
      ...baseConfig,
      eventProfiles: [{
        ...originalProfile,
        id: 'unrelated-hiking-profile',
        label: 'Unrelated hiking profile'
      }]
    });
    const historicalEvent = eventFixture({
      id: 'evt-old',
      profileId: originalProfile.id,
      calendarId: 'events',
      groupTitle: 'Historical climbing event'
    });

    for (const config of [renamedProfileConfig, removedProfileConfig]) {
      const ics = renderScopeCalendar(config, 'scope-1', 'events', [historicalEvent]);
      expect(ics).toContain(
        'evt-old@official.community-events.whatsapp-bot-platform'
      );
      expect(ics).toContain('SUMMARY:Historical climbing event');
    }
  });

  it('never rederives calendar ownership from the current event profile', () => {
    const baseConfig = parseEventsConfig({});
    const primaryCalendar = baseConfig.calendars[0]!;
    const config = parseEventsConfig({
      ...baseConfig,
      calendars: [
        primaryCalendar,
        {
          ...primaryCalendar,
          id: 'archive',
          label: 'Archive',
          directory: 'archive',
          subscriptionToken: 'archive-token'
        }
      ]
    });
    const event = eventFixture({
      id: 'evt-arch',
      profileId: baseConfig.eventProfiles[0]!.id,
      calendarId: 'archive',
      groupTitle: 'Archived by persisted ownership'
    });
    const unresolvedEvent: StoredEventRecord = {
      ...eventFixture({
        id: 'evt-un',
        profileId: baseConfig.eventProfiles[0]!.id,
        calendarId: null,
        groupTitle: 'Unresolved legacy ownership'
      }),
      calendarId: null,
      calendarOwnershipStatus: 'unresolved'
    };

    const primaryIcs = renderScopeCalendar(
      config,
      'scope-1',
      'events',
      [event, unresolvedEvent]
    );
    const archiveIcs = renderScopeCalendar(config, 'scope-1', 'archive', [event]);

    expect(primaryIcs).not.toContain(
      'evt-arch@official.community-events.whatsapp-bot-platform'
    );
    expect(primaryIcs).not.toContain(
      'evt-un@official.community-events.whatsapp-bot-platform'
    );
    expect(archiveIcs).toContain(
      'evt-arch@official.community-events.whatsapp-bot-platform'
    );
  });

  it('excludes events from other scopes even when a caller supplies a mixed event list', () => {
    const config = parseEventsConfig({});
    const ics = renderScopeCalendar(config, 'scope-topo', 'events', [
      eventFixture({
        id: 'evt-topo',
        scopeId: 'scope-topo',
        calendarId: 'events',
        groupTitle: 'Topo event'
      }),
      eventFixture({
        id: 'evt-testing',
        scopeId: 'scope-testing',
        calendarId: 'events',
        groupTitle: 'Testing event'
      })
    ]);

    expect(ics).toContain('evt-topo@official.community-events.whatsapp-bot-platform');
    expect(ics).not.toContain('evt-testing@official.community-events.whatsapp-bot-platform');
  });

  it('records poll votes whose group poll id omits the sender participant suffix', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });

        await hooks.onPollVote?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-07-01T12:00:00.000Z'),
          vote: pollVote('true_announce@g.us_poll-1', 'bob@lid', "I'm going ✅", 1, undefined, 'identity-bob')
        });
        await hooks.onPollVote?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-07-01T12:01:00.000Z'),
          vote: pollVote(
            'true_announce@g.us_poll-1',
            'bob@c.us',
            "I'm going ✅",
            1,
            undefined,
            'identity-bob',
            {
              sourceWaMsgId: 'vote-bob-pn',
              receivedAt: new Date('2000-01-01T00:00:02.000Z')
            }
          )
        });

        expect(listVotes(db, 'evt-poll-alias')).toEqual([
          expect.objectContaining({
            voterIdentityId: 'identity-bob',
            voterWid: 'bob@c.us',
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

  it('treats Afonso\'s later same-interaction empty revision as an authoritative withdrawal', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-pedro-withdrawal-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const event = eventFixture({
          id: 'evt-2ad4bae7',
          pollWaMsgId: 'poll-pedro-attendance',
          pollCloseCutoffAt: '2026-08-27T23:00:00.000Z'
        });
        insertEvent(db, event);
        const interaction = new Date('2026-08-27T22:59:58.123Z');
        for (const [index, voterWid] of [
          'alice@lid',
          'bruno@lid',
          'carla@lid',
          'diana@lid'
        ].entries()) {
          upsertVote(db, event.id, pollVote(
            event.pollWaMsgId!,
            voterWid,
            "I'm going",
            1,
            'going',
            `identity-${voterWid}`,
            {
              sourceWaMsgId: `vote-going-${index}`,
              interactedAt: interaction,
              receivedAt: new Date(interaction.getTime() + 100 + index)
            }
          ));
        }
        upsertVote(db, event.id, pollVote(
          event.pollWaMsgId!,
          'pedro@lid',
          "I'm going",
          1,
          'going',
          'identity-pedro',
          {
            sourceWaMsgId: 'vote-pedro-selected',
            interactedAt: interaction,
            receivedAt: new Date('2026-08-27T22:59:58.500Z')
          }
        ));
        upsertVote(db, event.id, {
          ...pollVote(
            event.pollWaMsgId!,
            'pedro@lid',
            "I'm going",
            1,
            'going',
            'identity-pedro'
          ),
          sourceWaMsgId: 'vote-pedro-withdrawn',
          selectedOptions: [],
          selectedOptionIds: [],
          selectedOptionNames: [],
          selectedOptionNumbers: [],
          interactedAt: interaction,
          receivedAt: new Date('2026-08-27T22:59:58.700Z')
        });

        const votes = listVotes(db, event.id);
        expect(votes).toHaveLength(5);
        expect(votes).toContainEqual(expect.objectContaining({
          voterIdentityId: 'identity-pedro',
          sourceWaMsgId: 'vote-pedro-withdrawn',
          selectedOptionIds: [],
          selectedOptionNames: [],
          selectedOptionNumbers: []
        }));
        expect(voterWidsForResponseBehavior(
          getEvent(db, event.id)!,
          votes,
          'includeInAttendanceCount'
        )).toEqual(['alice@lid', 'bruno@lid', 'carla@lid', 'diana@lid']);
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
      spanKind: 'day_trip',
      pollPhase: 'poll',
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
    expect(definition.steps['confirm-climbing']).toMatchObject({
      kind: 'choice',
      minSelections: 1,
      maxSelections: 1
    });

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
      spanKind: 'day_trip',
      pollPhase: 'poll',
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
    expect(definition.steps['q-climbing-style']?.prompt).toBe('Climbing style');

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

    const invalidInitialData = eventInitialFlowData([profile], {
      profileId: profile.id,
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        startTime: '09:30',
        style: 'Bouldering'
      },
      spanKind: 'multi_day',
      pollPhase: 'poll',
      endLocalDate: '2026-08-20'
    }, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    const invalidDefinition = createEventFlowDefinition({
      t: eventFlowTestT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: invalidInitialData,
      now: () => now
    });
    expect(resolveFlowStepInput(invalidDefinition, {
      currentStepId: invalidDefinition.initialStepId,
      history: [],
      data: invalidInitialData
    }, '-')).toMatchObject({
      status: 'error',
      reply: 'official.community-events.flow.endInvalid'
    });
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
      spanKind: 'day_trip',
      pollPhase: 'poll',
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
      prompt: 'Climbing style', navigation: { skip: 'unreserved-symbols' }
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
      spanKind: 'day_trip',
      pollPhase: 'poll',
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
    expect(dateDefinition.steps['q-climbing-rainDate']?.prompt).toBe('Backup date (date?)');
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
      spanKind: 'day_trip',
      pollPhase: 'poll',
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
      .toContain('When: Tue, 30-06-26 18:30 Europe/Lisbon');
  });

  it.each(['poll', 'unplanned'] as const)('captures event spans and restores the selected %s phase', (selectedPhase) => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const now = new Date('2026-06-27T00:00:00.000Z');
    const initialData = eventInitialFlowData([profile], {
      profileId: profile.id,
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
    const definition = createEventFlowDefinition({ flowVersion: 1,
      t: eventFlowTestT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData,
      now: () => now
    });

    expect(definition.initialStepId).toBe('event-span');
    const multiDay = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '2');
    expect(multiDay.status).toBe('continue');
    if (multiDay.status !== 'continue') return;
    expect(multiDay.state.currentStepId).toBe('event-poll-phase');
    const pollPhase = resolveFlowStepInput(definition, multiDay.state, selectedPhase === 'poll' ? '1' : '2');
    expect(pollPhase.status).toBe('continue');
    if (pollPhase.status !== 'continue') return;
    expect(pollPhase.state.currentStepId).toBe('end-date-climbing');
    const restored = restoreEventFlowDefinition({ flowVersion: 1,
      flowType: definition.flowType,
      t: eventFlowTestT,
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: JSON.parse(JSON.stringify(pollPhase.state.data))
    });
    expect(restored.initialStepId).toBe('end-date-climbing');

    const withEndDate = resolveFlowStepInput(definition, pollPhase.state, '2026-07-12');
    expect(withEndDate.status).toBe('continue');
    if (withEndDate.status !== 'continue') return;
    const withEndTime = resolveFlowStepInput(definition, withEndDate.state, '09:30');
    expect(withEndTime.status).toBe('continue');
    if (withEndTime.status !== 'continue') return;
    const answers = eventFlowAnswers({ state: withEndTime.state } as any, profile, 'Europe/Lisbon', 'en');
    expect(answers).toMatchObject({
      spanKind: 'multi_day',
      pollPhase: selectedPhase,
      localDate: '2026-07-11',
      endLocalDate: '2026-07-12',
      endLocalTime: '09:30'
    });
    expect(answers?.startsAt.toISOString()).toBe('2026-07-10T23:00:00.000Z');
    expect(answers?.localTime).toBeUndefined();
    expect(answers?.endsAt.toISOString()).toBe('2026-07-12T08:30:00.000Z');

    const materialized = materializeEventLifecycle({
      profile,
      answers: answers!,
      timezone: 'Europe/Lisbon',
      locale: 'en',
      creatorDisplayName: 'Alice'
    });
    expect(materialized.calendarDurationMinutes).toBe(33.5 * 60);
    expect(materialized.cleanupAt.toISOString()).toBe('2026-07-14T23:00:00.000Z');
    expect(parseEventsConfig({
      eventProfiles: [{
        ...profile,
        calendar: { ...profile.calendar, durationMinutes: 24 * 60 }
      }]
    }).eventProfiles[0]?.calendar.durationMinutes).toBe(1439);
  });

  it('lets event creators skip the optional multi-day end time with a symbol-only reply', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        optionalPromptSuffix: 'Use a symbol to skip.'
      }]
    }).eventProfiles[0]!;
    const now = new Date('2026-06-27T00:00:00.000Z');
    const initialData = eventInitialFlowData([profile], {
      profileId: profile.id,
      answers: {
        place: 'Sintra',
        startDate: '2026-07-11',
        startTime: '09:30',
        style: 'Bouldering'
      },
      spanKind: 'multi_day',
      pollPhase: 'poll',
      endLocalDate: '2026-07-12'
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

    expect(definition.initialStepId).toBe('end-time-climbing');
    expect(definition.steps['end-time-climbing']).toMatchObject({
      kind: 'text',
      navigation: { skip: 'unreserved-symbols' },
      prompt: 'official.community-events.flow.endTime'
    });

    const skipped = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId,
      history: [],
      data: initialData
    }, '-');
    expect(skipped.status).toBe('continue');
    if (skipped.status !== 'continue') return;
    expect(skipped.state.currentStepId).toBe('confirm-climbing');
    expect(skipped.state.data['end-time-climbing']).toBeNull();

    const answers = eventFlowAnswers({ state: skipped.state } as any, profile, 'Europe/Lisbon', 'en');
    expect(answers).toMatchObject({
      spanKind: 'multi_day',
      pollPhase: 'poll',
      endLocalDate: '2026-07-12',
      endLocalTime: '23:59'
    });
    expect(answers?.endsAt.toISOString()).toBe('2026-07-12T22:59:00.000Z');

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

  it('hydrates past dates only for updates and binds them to the completion warning', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    const now = new Date('2026-06-27T21:20:00.000Z');
    const prefill = {
      profileId: 'climbing',
      spanKind: 'day_trip' as const,
      answers: {
        place: 'Sintra',
        startDate: '2026-06-20',
        startTime: '18:30',
        style: 'Bouldering'
      }
    };
    const createData = eventInitialFlowData([profile], prefill, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now
    });
    expect(createData['q-climbing-startDate']).toBeUndefined();

    const updateData = eventInitialFlowData([profile], prefill, {
      timezone: 'Europe/Lisbon',
      locale: 'en',
      now,
      allowPast: true
    });
    expect(updateData['q-climbing-startDate']).toMatchObject({
      kind: 'event-date',
      normalized: '2026-06-20'
    });

    const definition = createEventFlowDefinition({
      t: (key, params) => {
        if (key === 'official.community-events.flow.confirmSummary') return `${params?.startsAt}`;
        if (key === 'official.community-events.update.confirm') return `Update?\n${params?.summary}`;
        if (key === 'official.community-events.update.confirmPastCompletion') return `Complete and clean up?\n${params?.summary}`;
        if (key === 'official.community-events.flow.yes') return 'Yes';
        if (key === 'official.community-events.flow.no') return 'No';
        return key;
      },
      profiles: [profile],
      timezone: 'Europe/Lisbon',
      locale: 'en',
      initialData: updateData,
      allowPastStartsAt: true,
      confirmMessageKey: 'official.community-events.update.confirm',
      pastCompletionConfirmMessageKey: 'official.community-events.update.confirmPastCompletion',
      now: () => now
    });
    const confirmState = {
      currentStepId: 'confirm-climbing',
      history: [],
      data: updateData
    };
    expect(definition.steps['confirm-climbing']?.promptForState?.(confirmState))
      .toContain('Complete and clean up?');
    expect(definition.steps['confirm-climbing']?.optionsForState?.(confirmState))
      .toContainEqual({ label: 'Yes', value: 'yes-complete' });

    const confirmed = resolveFlowStepInput(definition, confirmState, '1');
    expect(confirmed.status).toBe('complete');
    if (confirmed.status !== 'complete') return;
    expect(eventFlowPastCompletionConfirmed({ state: confirmed.state } as any, profile)).toBe(true);

    const declined = resolveFlowStepInput(definition, confirmState, '2');
    expect(declined.status).toBe('complete');
    if (declined.status !== 'complete') return;
    expect(eventFlowPastCompletionConfirmed({ state: declined.state } as any, profile)).toBe(false);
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
      spanKind: 'day_trip',
      pollPhase: 'poll',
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
      .toContain('When: Sat, 11-07-26 00:00 Europe/Lisbon');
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
    const definition = createEventFlowDefinition({ flowVersion: 1,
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
    expect(definition.initialStepId).toBe('event-span');
    const dayTrip = resolveFlowStepInput(definition, {
      currentStepId: definition.initialStepId, history: [], data: initialData
    }, '1');
    expect(dayTrip.state.currentStepId).toBe('event-poll-phase');
    expect(resolveFlowStepInput(definition, dayTrip.state, '1').state.currentStepId).toBe('q-climbing-place');
    expect(definition.steps.profile).toMatchObject({
      kind: 'choice',
      minSelections: 1,
      maxSelections: 1
    });
  });

  it('closes events from poll votes, creates subgroups, exports calendars, and cleans up', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          pollWaMsgId: 'poll-1',
          pollQuestion: 'Bouldering in Sintra: Sat, 11-07-26 By: Alice',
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
          cleanupAt: '2026-12-31T08:30:00.000Z',
          groupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          calendarDurationMinutes: 180,
          calendarLocation: 'Sintra',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z'
        });
        const pollArtifact = recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'poll-1',
          createdAt: '2026-07-01T00:00:00.000Z'
        });

        const createSubgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
          const serviceInput = request.input as {
            chatId?: string;
            title: string;
            participantWids?: string[];
            parentCommunityWid: string;
          };
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            return {
              created: testEventSubgroupCandidate(
                'event-group@g.us',
                serviceInput.title,
                serviceInput.parentCommunityWid
              )
            };
          }
          if (
            request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD ||
            request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
          ) {
            return {
              created: testManagedEventSubgroup(
                serviceInput.chatId!,
                serviceInput.title
              )
            };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            const participantWids = serviceInput.participantWids ?? [];
            return {
              created: testManagedEventSubgroup(
                serviceInput.chatId!,
                serviceInput.title,
                Object.fromEntries(participantWids.map((wid) => [
                  wid,
                  {
                    statusCode: 200,
                    message: 'added',
                    isGroupCreator: false,
                    isInviteV4Sent: wid === 'bob@c.us'
                  }
                ]))
              ),
              participantCount: participantWids.length
            };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const services = {
          call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
            createSubgroupServiceCall(request) as Promise<Output>
        };
        const dismantleManagedGroup = vi.fn(async () => ({
          chatId: 'event-group@g.us',
          alreadyAbsent: false,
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
        const deleteMessage = vi.fn().mockResolvedValue({ status: 'confirmed' as const, provider: 'test' });
        const sendText = vi.fn()
          .mockRejectedValueOnce(new Error('planned announcement transport unavailable'))
          .mockResolvedValueOnce({ messageId: 'planned-announcement-1' });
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
            eventGroupHint: {
              ...baseProfile.eventGroupHint,
              sendForPlannedEvents: true
            }
          }]
        });
        const getGroupInviteCode = vi.fn().mockResolvedValue('planned-invite-code');
        const completePollReadback = {
          pollWaMsgId: 'poll-1',
          coverage: 'complete' as const,
          source: 'mock',
          completeThrough: new Date('2099-01-01T00:00:00.000Z'),
          votes: [
            {
              sourceWaMsgId: 'vote-bob-going',
              pollWaMsgId: 'poll-1',
              pollChatId: 'announce@g.us',
              voterWid: 'bob@c.us',
              selectedOptions: [],
              selectedOptionIds: [],
              selectedOptionNames: ["I'm going ✅"],
              selectedOptionNumbers: [1],
              interactedAt: new Date('2026-07-10T08:00:00.000Z'),
              receivedAt: new Date('2026-07-10T08:00:01.000Z')
            },
            {
              sourceWaMsgId: 'vote-carol-not-going',
              pollWaMsgId: 'poll-1',
              pollChatId: 'announce@g.us',
              voterWid: 'carol@c.us',
              selectedOptions: [],
              selectedOptionIds: [],
              selectedOptionNames: ["I can't go"],
              selectedOptionNumbers: [3],
              interactedAt: new Date('2026-07-10T08:00:00.000Z'),
              receivedAt: new Date('2026-07-10T08:00:01.000Z')
            }
          ]
        };
        const pollVoteReadbackFor = vi.fn()
          .mockResolvedValueOnce({
            pollWaMsgId: 'poll-1',
            coverage: 'incomplete',
            source: 'whatsmeow',
            votes: [],
            reason: 'poll_not_registered'
          })
          .mockResolvedValue(completePollReadback);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          resolveIdentityAddress: async (wid: string) => identityAddressResolution(wid),
          pollVoteReadbackFor,
          communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
          getGroupInviteCode,
          sendText,
          deleteMessage,
          ensureChatArchivePolicyForScope,
          setConfig,
          dismantleManagedGroup
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        upsertVote(db, eventId, pollVote('poll-1', 'stale@c.us', "I'm going ✅", 1, 'going'));
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: new Date('2026-07-11T00:30:00.000Z')
        } as const;
        const incompleteActions = await hooks.onPluginJob?.(closeJob);

        expect(incompleteActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.readback_incomplete'
        }));
        expect(incompleteActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.close,
          payload: expect.objectContaining({
            eventId,
            pollGeneration: 1,
            pollWaMsgId: 'poll-1'
          })
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open'
        });
        expect(listVotes(db, eventId)).toEqual([
          expect.objectContaining({ voterWid: 'stale@c.us' })
        ]);

        const closeActions = await hooks.onPluginJob?.(closeJob);

        expect(pollVoteReadbackFor).toHaveBeenCalledTimes(2);
        const frozenCutoff = new Date(getEvent(db, eventId)!.pollCloseCutoffAt!);
        expect(pollVoteReadbackFor).toHaveBeenNthCalledWith(1, 'poll-1', { asOf: frozenCutoff });
        expect(pollVoteReadbackFor).toHaveBeenNthCalledWith(2, 'poll-1', { asOf: frozenCutoff });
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
          method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          scopeId: 'scope-1',
          actorIdentityId: 'identity-alice',
          groupWid: 'community@g.us',
          input: {
            title: 'Bouldering in Sintra: Sat, 11-07-26',
            parentCommunityWid: 'community@g.us'
          }
        }));
        expect(createSubgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(createSubgroupServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({
            chatId: 'event-group@g.us',
            participantWids: ['bob@c.us'],
            parentCommunityWid: 'community@g.us'
          })
        }));
        expect(ensureChatArchivePolicyForScope).toHaveBeenCalledWith('scope-1');
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'event-group@g.us',
          closeAt: '2026-07-10T08:30:00.000Z'
        });
        expect(getGroupInviteCode).toHaveBeenCalledWith('event-group@g.us');
        expect(sendText).toHaveBeenCalledWith(
          'announce@g.us',
          expect.stringContaining('https://chat.whatsapp.com/planned-invite-code'),
          { idempotencyKey: `community-events:event_group_hint:${eventId}:initial` }
        );
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.announcementDelivery,
          payload: {
            eventId,
            kind: 'event_group_hint',
            deliveryKey: 'initial',
            attempt: 1
          }
        }));
        expect(getEventAnnouncementDeliveryClaim(
          db,
          eventId,
          'event_group_hint',
          'initial'
        )).toMatchObject({ status: 'uncertain' });
        await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.announcementDelivery,
          payload: {
            eventId,
            kind: 'event_group_hint',
            deliveryKey: 'initial',
            attempt: 1
          },
          runAt: new Date()
        });
        expect(sendText).toHaveBeenCalledTimes(2);
        const plannedArtifact = listEventAnnouncementMessages(db, eventId)
          .find((message) => message.kind === 'event_group_hint');
        expect(plannedArtifact).toMatchObject({
          chatId: 'announce@g.us',
          messageId: 'planned-announcement-1'
        });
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
        expect(readFileSync(calendarPath, 'utf8')).toContain('SUMMARY:Bouldering in Sintra');

        db.run(
          'UPDATE event_records SET cleanup_at = ? WHERE id = ?',
          '2026-07-13T08:30:00.000Z',
          eventId
        );

        const cleanupActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId },
          runAt: new Date('2026-12-31T08:30:00.000Z')
        });

        expect(dismantleManagedGroup).toHaveBeenCalledWith({
          scopeId: 'scope-1',
          chatId: 'event-group@g.us',
          reason: 'event cleanup'
        });
        expect(deleteMessage).toHaveBeenCalledTimes(2);
        expect(deleteMessage).toHaveBeenCalledWith('poll-1');
        expect(deleteMessage).toHaveBeenCalledWith('planned-announcement-1');
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleaned',
          metadataJson: expect.objectContaining({
            announcementMessageDeletion: {
              requested: true,
              attempted: 2,
              deleted: expect.arrayContaining([
                {
                  id: pollArtifact.id,
                  kind: 'poll',
                  chatId: 'announce@g.us',
                  messageId: 'poll-1'
                },
                {
                  id: plannedArtifact!.id,
                  kind: 'event_group_hint',
                  chatId: 'announce@g.us',
                  messageId: 'planned-announcement-1'
                }
              ]),
              unconfirmed: [],
              failed: []
            }
          })
        }));
        expect(listEventAnnouncementMessages(db, eventId, { includeDeleted: true })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: pollArtifact.id,
              messageId: 'poll-1',
              deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
            }),
            expect.objectContaining({
              id: plannedArtifact!.id,
              messageId: 'planned-announcement-1',
              deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
            })
          ])
        );
        expect(getEvent(registry.open(EVENTS_DATABASE), eventId)).toMatchObject({
          eventStatus: 'completed',
          groupLifecycleStatus: 'cleaned'
        });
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

  it.each([
    { manual: false, spanKind: 'day_trip', edited: false },
    { manual: true, spanKind: 'day_trip', edited: false },
    { manual: true, spanKind: 'day_trip', edited: true },
    { manual: true, spanKind: 'multi_day', edited: true }
  ] as const)('finalizes Poll Assistant attendance (manual=$manual, span=$spanKind, edited=$edited)', async ({ manual, spanKind, edited }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-30T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-pa-attendance-close-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-pa-attendance-close';
        const generation = edited ? 2 : 1;
        const closeAt = manual ? '2026-08-30T12:00:00.000Z' : '2026-08-29T20:00:00.000Z';
        const scheduledCloseAt = manual ? '2026-08-31T20:00:00.000Z' : closeAt;
        const pollOptions = [
          { id: 'going', label: "I'm going", responseClassId: 'event_group_member' },
          { id: 'not-going', label: "I can't go", responseClassId: 'non_event_group_member' }
        ];
        const attendanceRequest = eventAttendanceLifecycleRequest({
          eventId,
          generation,
          groupWid: 'announce@g.us',
          question: 'Bouldering in Sintra?',
          options: pollOptions,
          allowMultipleAnswers: false,
          closeAt: scheduledCloseAt
        });
        insertEvent(db, eventFixture({
          id: eventId,
          spanKind,
          pollGeneration: generation,
          pollWaMsgId: 'pa-attendance-message',
          pollQuestion: 'Bouldering in Sintra?',
          pollOptions,
          responseClasses: [
            {
              id: 'event_group_member',
              label: 'Event group member',
              includeInEventGroup: true,
              includeInAttendanceCount: true
            },
            {
              id: 'non_event_group_member',
              label: 'Non event group member',
              includeInEventGroup: false,
              includeInAttendanceCount: false
            }
          ],
          closeAt: scheduledCloseAt,
          startsAt: '2026-09-01T08:30:00.000Z',
          startsAtUtc: '2026-09-01T08:30:00.000Z',
          calendarDurationMinutes: spanKind === 'multi_day' ? 27 * 60 : 3 * 60,
          endsAt: spanKind === 'multi_day' ? '2026-09-02T11:30:00.000Z' : '2026-09-01T11:30:00.000Z',
          lifecycleCompleteAt: spanKind === 'multi_day' ? '2026-09-02T11:30:00.000Z' : '2026-09-01T11:30:00.000Z',
          cleanupAt: '2026-09-03T08:30:00.000Z',
          attendanceLifecycle: {
            owner: 'poll_assistant',
            generation,
            sourceIdempotencyKey: attendanceRequest.sourceIdempotencyKey,
            request: attendanceRequest,
            pollId: 'pa-attendance-poll',
            roundId: 'pa-attendance-round'
          }
        }));
        if (manual) {
          expect(requestEventPollClose(db, { eventId, scopeId: 'scope-1', actorIdentityId: 'identity-alice', requestedAt: new Date() })?.pollCloseCutoffAt).toBe(closeAt);
        }
        const pollArtifact = recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: edited ? 'edit-operation-1' : 'attendance:1',
          chatId: 'announce@g.us',
          messageId: 'pa-attendance-message',
          createdAt: '2026-08-20T12:00:00.000Z'
        });
        const snapshot = {
          schemaVersion: 1 as const,
          sourcePluginId: EVENTS_PLUGIN_ID,
          sourceIdempotencyKey: attendanceRequest.sourceIdempotencyKey,
          groupWid: 'announce@g.us',
          pollId: 'pa-attendance-poll',
          roundId: 'pa-attendance-round',
          pollWaMessageId: 'pa-attendance-message',
          cutoffAt: closeAt,
          finalizedAt: '2026-08-29T20:00:01.000Z',
          ballots: [
            {
              voterIdentityId: 'identity-bob',
              voterWid: 'bob@c.us',
              selectedOptionIds: ['going'],
              sourceWaMessageId: 'vote-bob-going',
              interactedAt: '2026-08-29T19:00:00.000Z',
              receivedAt: '2026-08-29T19:00:01.000Z'
            },
            {
              voterIdentityId: 'identity-carol',
              voterWid: 'carol@c.us',
              selectedOptionIds: [],
              sourceWaMessageId: 'vote-carol-withdrawal',
              interactedAt: '2026-08-29T19:30:00.000Z',
              receivedAt: '2026-08-29T19:30:01.000Z'
            }
          ]
        };
        const snapshotSha256 = eventAttendanceSnapshotSha256(snapshot);
        const lifecycleEnvelope = {
          sourcePluginId: EVENTS_PLUGIN_ID,
          sourceIdempotencyKey: attendanceRequest.sourceIdempotencyKey,
          organizerIdentityId: 'identity-alice',
          groupWid: 'announce@g.us',
          pollId: 'pa-attendance-poll',
          roundId: 'pa-attendance-round',
          presentationOwner: 'source_plugin' as const,
          question: attendanceRequest.definition.question,
          allowMultipleAnswers: false,
          pollWaMessageId: 'pa-attendance-message',
          closesAt: closeAt,
          options: attendanceRequest.definition.options.map(({ id, label, ordinal }) => ({
            id,
            label,
            ordinal
          }))
        };
        let ensureAttempts = 0;
        let finalizeAttempts = 0;
        const subgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
          const serviceInput = request.input as {
            chatId?: string | undefined;
            title?: string | undefined;
            participantWids?: string[] | undefined;
            parentCommunityWid?: string | undefined;
          };
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            return {
              created: testEventSubgroupCandidate(
                'event-group@g.us',
                serviceInput.title ?? 'Bouldering in Sintra',
                serviceInput.parentCommunityWid ?? 'community@g.us'
              )
            };
          }
          if (
            request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD
            || request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
          ) {
            return {
              created: testManagedEventSubgroup(
                serviceInput.chatId ?? 'event-group@g.us',
                serviceInput.title ?? 'Bouldering in Sintra'
              )
            };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            const participantWids = serviceInput.participantWids ?? [];
            return {
              created: testManagedEventSubgroup(
                serviceInput.chatId ?? 'event-group@g.us',
                serviceInput.title ?? 'Bouldering in Sintra',
                Object.fromEntries(participantWids.map((wid) => [wid, {
                  statusCode: 200,
                  message: 'added',
                  isGroupCreator: false,
                  isInviteV4Sent: false
                }]))
              ),
              participantCount: participantWids.length
            };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.serviceId === POLL_ASSISTANT_LIFECYCLE_SERVICE_ID) {
            if (request.method === POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD) {
              expect(request.input as PollAssistantLifecycleEnsureInput).toEqual(attendanceRequest);
              ensureAttempts += 1;
              if (ensureAttempts === 1) {
                throw new Error('Poll Assistant temporarily unavailable');
              }
              return {
                kind: 'existing',
                ...lifecycleEnvelope,
                pollStatus: 'active',
                roundStatus: 'open',
                snapshot: null,
                snapshotSha256: null
              };
            }
            if (request.method === POLL_ASSISTANT_LIFECYCLE_FINALIZE_METHOD) {
              if (manual) expect(request.input).toMatchObject({ cutoffAt: closeAt });
              finalizeAttempts += 1;
              return finalizeAttempts === 1
                ? {
                    kind: 'queued',
                    ...lifecycleEnvelope,
                    pollStatus: 'active',
                    roundStatus: 'finalizing',
                    snapshot: null,
                    snapshotSha256: null
                  }
                : {
                    kind: 'finalized',
                    ...lifecycleEnvelope,
                    pollStatus: 'resolved',
                    roundStatus: 'finalized',
                    snapshot,
                    snapshotSha256
                  };
            }
          }
          if (request.serviceId === COMMUNITY_SUBGROUPS_SERVICE_ID) {
            return subgroupServiceCall(request);
          }
          throw new Error(`Unexpected service call ${request.serviceId}.${request.method}.`);
        });
        const pollVoteReadbackFor = vi.fn();
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall as never },
            pollVoteReadbackFor,
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid)),
            ensureChatArchivePolicyForScope: vi.fn().mockResolvedValue({ scopeIds: ['scope-1'] }),
            getGroupInviteCode: vi.fn().mockResolvedValue('invite-code'),
            sendText: vi.fn().mockResolvedValue({ messageId: 'event-announcement' })
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const duplicateVote = pollVote(
          'pa-attendance-message',
          'bob@c.us',
          "I'm going",
          1,
          'going',
          'identity-bob'
        );
        await hooks.onPollVote?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-08-29T19:00:01.000Z'),
          vote: duplicateVote
        });
        await hooks.onPollVote?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-08-29T19:00:02.000Z'),
          vote: duplicateVote
        });
        expect(listVotes(db, eventId)).toEqual([]);

        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date('2026-08-30T12:00:00.000Z'),
          jobName: EVENTS_JOBS.close,
          payload: {
            eventId,
            pollGeneration: generation,
            pollWaMsgId: 'pa-attendance-message'
          },
          runAt: new Date(closeAt)
        } as const;
        const pending = await hooks.onPluginJob?.(closeJob);
        expect(pending).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.attendance_lifecycle_pending'
        }));
        expect(subgroupServiceCall).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open'
        });

        const finalizationPending = await hooks.onPluginJob?.(closeJob);
        expect(finalizationPending).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.attendance_lifecycle_pending'
        }));
        expect(subgroupServiceCall).not.toHaveBeenCalled();

        const closed = await hooks.onPluginJob?.(closeJob);
        expect(pollVoteReadbackFor).not.toHaveBeenCalled();
        expect(listVotes(db, eventId)).toEqual([]);
        expect(subgroupServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({ participantWids: ['bob@c.us'] })
        }));
        expect(closed).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.closed',
          metadataJson: expect.objectContaining({ attendeeCount: 1 })
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'pa-attendance-message',
          pollCloseCutoffAt: closeAt,
          attendanceLifecycle: {
            owner: 'poll_assistant',
            generation,
            pollId: 'pa-attendance-poll',
            roundId: 'pa-attendance-round',
            snapshotSha256,
            snapshot
          }
        });
        expect(ensureAttempts).toBe(3);
        expect(finalizeAttempts).toBe(2);
        expect(listEventAnnouncementMessages(db, eventId, { includeDeleted: true }).filter(message => message.kind === 'poll'))
          .toEqual([pollArtifact]);
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps the first close cutoff after a lagging readback and later event-time edit', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-close-cutoff-freeze-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-close-cutoff-freeze';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-close-cutoff-freeze',
          closeAt: '2026-07-10T08:30:00.000Z'
        }));
        upsertVote(db, eventId, pollVote(
          'poll-close-cutoff-freeze',
          'stale@lid',
          "I'm going",
          1,
          'going'
        ));
        const pollVoteReadbackFor = vi.fn().mockResolvedValue({
          pollWaMsgId: 'poll-close-cutoff-freeze',
          coverage: 'complete',
          source: 'mock',
          completeThrough: new Date('2026-07-10T08:29:59.999Z'),
          votes: []
        });
        const hooks = createEventsHooks(eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: { pollVoteReadbackFor }
        }), { recoverJobs: false });
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date('2026-08-29T12:00:00.000Z'),
          jobName: EVENTS_JOBS.close,
          payload: {
            eventId,
            pollGeneration: 1,
            pollWaMsgId: 'poll-close-cutoff-freeze'
          },
          runAt: new Date('2026-08-29T12:00:00.000Z')
        } as const;

        await expect(hooks.onPluginJob?.(closeJob)).resolves.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.readback_incomplete'
        }));
        const firstCutoff = getEvent(db, eventId)!.pollCloseCutoffAt;
        expect(firstCutoff).toBe('2026-07-11T00:30:00.000Z');
        expect(listVotes(db, eventId)).toContainEqual(expect.objectContaining({ voterWid: 'stale@lid' }));

        db.run(
          `UPDATE event_records
              SET starts_at = ?, starts_at_utc = ?, ends_at = ?, close_at = ?, updated_at = ?
            WHERE id = ?`,
          '2027-07-11T08:30:00.000Z',
          '2027-07-11T08:30:00.000Z',
          '2027-07-11T11:30:00.000Z',
          '2027-07-10T08:30:00.000Z',
          '2026-08-29T12:01:00.000Z',
          eventId
        );

        await expect(hooks.onPluginJob?.(closeJob)).resolves.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.readback_incomplete'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          pollCloseCutoffAt: firstCutoff,
          groupLifecycleStatus: 'poll_open'
        });
        expect(pollVoteReadbackFor).toHaveBeenNthCalledWith(1, 'poll-close-cutoff-freeze', {
          asOf: new Date(firstCutoff!)
        });
        expect(pollVoteReadbackFor).toHaveBeenNthCalledWith(2, 'poll-close-cutoff-freeze', {
          asOf: new Date(firstCutoff!)
        });
        expect(listVotes(db, eventId)).toContainEqual(expect.objectContaining({ voterWid: 'stale@lid' }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not let a stale close job adopt a replacement generation after config resolution', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-close-config-generation-race-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-close-config-generation-race';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'old-poll',
          closeAt: '2026-07-10T00:00:00.000Z'
        }));
        let resolveConfig!: (config: ReturnType<typeof parseEventsConfig>) => void;
        let configRequested!: () => void;
        const configRequest = new Promise<void>((resolve) => {
          configRequested = resolve;
        });
        const configResult = new Promise<ReturnType<typeof parseEventsConfig>>((resolve) => {
          resolveConfig = resolve;
        });
        const pollVoteReadbackFor = vi.fn();
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            configFor: vi.fn(async () => {
              configRequested();
              return configResult;
            }),
            pollVoteReadbackFor
          }
        });
        const close = createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId, pollGeneration: 1, pollWaMsgId: 'old-poll' },
          runAt: new Date()
        });

        await configRequest;
        db.run(
          `UPDATE event_records
              SET poll_wa_msg_id = ?, poll_generation = ?, updated_at = ?
            WHERE id = ?`,
          'replacement-poll',
          2,
          '2026-07-01T00:00:01.000Z',
          eventId
        );
        resolveConfig(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' }));

        await expect(close).resolves.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.poll_generation_changed'
        }));
        expect(pollVoteReadbackFor).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'replacement-poll',
          pollGeneration: 2
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps a poll open and schedules close retry when config resolution loses PostgreSQL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-11T00:30:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-close-config-postgres-retry-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-close-config-postgres-retry';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-close-config-postgres-retry',
          closeAt: '2026-07-11T00:30:00.000Z'
        }));
        const databaseError = Object.assign(new Error(
          "Invalid `prisma.chatProfile.findMany()` invocation: Can't reach database server at `postgres:5432`."
        ), { code: 'P1001' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            configFor: vi.fn().mockRejectedValue(databaseError)
          }
        });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: {
            eventId,
            pollGeneration: 1,
            pollWaMsgId: 'poll-close-config-postgres-retry'
          },
          runAt: new Date()
        });

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          pollWaMsgId: 'poll-close-config-postgres-retry'
        });
        expect(getEvent(db, eventId)?.error).toBeUndefined();
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.close,
          runAt: new Date('2026-07-11T00:31:00.000Z'),
          payload: {
            eventId,
            pollGeneration: 1,
            pollWaMsgId: 'poll-close-config-postgres-retry'
          }
        }));
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.infrastructure_retry_scheduled'
        }));
        expect(db.all<{ action: string }>(
          'SELECT action FROM event_logs WHERE event_id = ? ORDER BY created_at ASC',
          eventId
        )).toContainEqual({ action: 'events.close.infrastructure_retry_scheduled' });
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not fail a replacement generation when stale poll readback rejects', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-close-readback-generation-race-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-close-readback-generation-race';
        insertEvent(db, eventFixture({ id: eventId, pollWaMsgId: 'old-poll' }));
        let rejectReadback!: (error: Error) => void;
        let readbackRequested!: () => void;
        const readbackRequest = new Promise<void>((resolve) => {
          readbackRequested = resolve;
        });
        const readbackResult = new Promise<never>((_resolve, reject) => {
          rejectReadback = reject;
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            pollVoteReadbackFor: vi.fn(async () => {
              readbackRequested();
              return readbackResult;
            })
          }
        });
        const close = createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId, pollGeneration: 1, pollWaMsgId: 'old-poll' },
          runAt: new Date()
        });

        await readbackRequest;
        db.run(
          `UPDATE event_records
              SET poll_wa_msg_id = ?, poll_generation = ?, updated_at = ?
            WHERE id = ?`,
          'replacement-poll',
          2,
          '2026-07-01T00:00:01.000Z',
          eventId
        );
        rejectReadback(new Error('readback transport failed'));

        await expect(close).resolves.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.failure_stale'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'replacement-poll',
          pollGeneration: 2
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('error');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not let unresolved migrated calendar ownership suppress planned close side effects', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unresolved-close-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const now = new Date();
        const startsAt = new Date(now.getTime() + 24 * 3_600_000);
        const eventId = 'evt-unresolved-calendar-close';
        insertEvent(db, eventFixture({
          id: eventId,
          origin: 'adopted_poll',
          pollWaMsgId: 'poll-unresolved-calendar-close',
          subgroupChatId: 'legacy-event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          localDate: startsAt.toISOString().slice(0, 10),
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 48 * 3_600_000).toISOString()
        }));
        simulateMigratedUnresolvedCalendarOwnership(db, eventId);
        saveCreatedGroupParticipants(db, eventId, {
          [TEST_REQUIRED_CREATOR.participantWid]: {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, TEST_REQUIRED_CREATOR);

        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const config = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...baseProfile,
            eventGroupHint: {
              ...baseProfile.eventGroupHint,
              sendForPlannedEvents: true
            },
            weather: {
              ...baseProfile.weather,
              enabled: true,
              sendOnPollClose: true
            }
          }]
        });
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (
            request.method !== COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD &&
            request.method !== COMMUNITY_SUBGROUPS_CONFIGURE_METHOD &&
            request.method !== COMMUNITY_SUBGROUPS_COMPLETE_METHOD
          ) {
            throw new Error(`Unexpected subgroup method ${request.method}.`);
          }
          const serviceInput = request.input as {
            chatId: string;
            title: string;
            participants?: Record<string, unknown>;
          };
          return {
            created: testManagedEventSubgroup(
              serviceInput.chatId,
              serviceInput.title,
              (serviceInput.participants ?? {}) as Record<string, CreatedGroupParticipantResult>
            ),
            ...(request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD
              ? { participantCount: 0 }
              : {})
          };
        });
        const sendText = vi.fn().mockResolvedValue({ messageId: 'legacy-planned-announcement' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          config,
          overrides: {
            services: {
              call: serviceCall as never
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            getGroupInviteCode: vi.fn().mockResolvedValue('legacy-event-invite'),
            sendText,
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId: 'poll-unresolved-calendar-close',
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: []
            }),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid))
          }
        });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        });

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarId: null,
          calendarOwnershipStatus: 'unresolved'
        });
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(serviceCall).toHaveBeenLastCalledWith(expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({
            chatId: 'legacy-event-group@g.us',
            participantWids: []
          })
        }));
        expect(sendText).toHaveBeenCalledWith(
          'announce@g.us',
          expect.stringContaining('https://chat.whatsapp.com/legacy-event-invite'),
          { idempotencyKey: `community-events:event_group_hint:${eventId}:initial` }
        );
        expect(listEventAnnouncementMessages(db, eventId)).toContainEqual(expect.objectContaining({
          kind: 'event_group_hint',
          messageId: 'legacy-planned-announcement'
        }));
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 }
        }));
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.closed'
        }));
        expect(actions).not.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.side_effect_failed'
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('provisions and links a new event subgroup when the closed poll has no attendees', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-zero-attendee-close-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-zero-attendee-close';
        const pollWaMsgId = 'poll-zero-attendee-close';
        const subgroupChatId = 'zero-attendee-event@g.us';
        const startsAt = new Date(now.getTime() - 3_600_000);
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          localDate: startsAt.toISOString().slice(0, 10),
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 72 * 3_600_000).toISOString()
        }));
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            return {
              created: testEventSubgroupCandidate(
                subgroupChatId,
                'Bouldering in Sintra'
              )
            };
          }
          if (
            request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD ||
            request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD ||
            request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD
          ) {
            return {
              created: testManagedEventSubgroup(
                subgroupChatId,
                'Bouldering in Sintra'
              ),
              ...(request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD
                ? { participantCount: 0 }
                : {})
            };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall as never },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: []
            }),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid))
          }
        });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        });

        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(serviceCall).toHaveBeenLastCalledWith(expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({ participantWids: [] })
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.closed',
          metadataJson: expect.objectContaining({ eventId, attendeeCount: 0, subgroupChatId })
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('returns the exact cleanup deadline job when a planned creator lease reaches cleanupAt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T11:59:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-planned-creator-deadline-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const now = new Date();
        const eventId = 'evt-planned-creator-deadline';
        const pollWaMsgId = 'poll-planned-creator-deadline';
        const subgroupChatId = 'planned-creator-deadline@g.us';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: '2026-08-20T12:00:00.000Z'
        }));
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            return {
              created: {
                chatId: subgroupChatId,
                title: 'Creator deadline race',
                participants: {},
                intendedParentCommunityJid: 'community@g.us'
              }
            };
          }
          throw new Error(`Provider operation ${request.method} must not run at cleanupAt.`);
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: { call: serviceCall as never },
            communityGroupWidForScope: vi.fn(async () => {
              vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
              return 'community@g.us';
            }),
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: []
            }),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid))
          }
        });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        });

        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
        ]);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          subgroupChatId,
          provisioningRecoveryHaltedAt: '2026-08-20T12:00:00.000Z'
        });
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          runAt: new Date('2026-08-20T12:00:00.000Z'),
          payload: { eventId, attempt: 0 },
          dedupeKey: `${EVENTS_JOBS.cleanup}:${eventId}:deadline:2026-08-20T12:00:00.000Z`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('notifies a planned event creator on initial close and recovery with one stable membership-pause key', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-creator-membership-notice-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-planned-creator-membership-notice';
        const pollWaMsgId = 'poll-planned-creator-membership-notice';
        const subgroupChatId = 'planned-creator-paused@g.us';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 86_400_000).toISOString()
        }));
        const created = testManagedEventSubgroup(
          subgroupChatId,
          'Bouldering in Sintra',
          {
            'alice@c.us': {
              statusCode: 403,
              message: 'private invitation sent',
              isGroupCreator: false,
              isInviteV4Sent: true,
              requiredCreatorMembershipStatus: 'invite_pending' as const
            }
          }
        );
        const membershipFailure = new ManagedCommunitySubgroupProvisioningError(
          'reconcile_creator',
          {
            scopeId: 'scope-1',
            parentCommunityWid: 'community@g.us',
            created,
            standaloneRegistered: true,
            attendeesReconciled: false,
            communityLinkConfirmed: false,
            linkedChildRegistered: false
          },
          new TransportCommunityLinkPreconditionError(
            subgroupChatId,
            'community@g.us',
            'invite_pending',
            'creator must accept the private invitation'
          )
        );
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            return {
              created: testEventSubgroupCandidate(
                subgroupChatId,
                'Bouldering in Sintra'
              )
            };
          }
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            throw membershipFailure;
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const sendText = vi.fn().mockResolvedValue({ messageId: 'creator-notice' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall as never },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: []
            }),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid)),
            resolveStableIdentityById: vi.fn(async (identityId: string) =>
              identityAddressResolution(
                'alice@c.us',
                ['alice@c.us', 'alice@lid'],
                'alice-private@lid',
                'Alice',
                identityId
              )),
            getGroupInviteCode: vi.fn().mockResolvedValue('creator-join-code'),
            sendText
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        await hooks.onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        });

        const firstFailure = getEvent(db, eventId)!;
        expect(firstFailure).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          subgroupChatId,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(listCreatedGroupParticipants(db, eventId)).toEqual([
          expect.objectContaining({
            wid: 'alice@c.us',
            requiredCreatorMembershipStatus: 'invite_pending'
          })
        ]);
        expect(sendText).toHaveBeenCalledWith(
          'alice-private@lid',
          expect.stringContaining('https://chat.whatsapp.com/creator-join-code'),
          {
            idempotencyKey:
              `community-events:creator-membership-paused:${eventId}:${subgroupChatId}:invite_pending`
          }
        );

        const cursor = {
          generation: firstFailure.provisioningRecoveryGeneration!,
          attempt: firstFailure.provisioningRecoveryAttempt!
        };
        await hooks.onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId, ...cursor },
          runAt: new Date(firstFailure.provisioningRecoveryNextRunAt!)
        });

        expect(sendText).toHaveBeenCalledTimes(2);
        expect(sendText.mock.calls[1]?.[2]).toEqual(sendText.mock.calls[0]?.[2]);
        const secondFailure = getEvent(db, eventId)!;
        expect(
          new Date(secondFailure.provisioningRecoveryNextRunAt!).getTime() -
          new Date(secondFailure.updatedAt).getTime()
        ).toBe(120_000);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reconciles an absent creator on a failed poll-closed child without replaying settings', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-poll-closed-creator-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-poll-closed-creator-paused';
        const subgroupChatId = 'praia-event@g.us';
        const generation = 'poll-closed-creator-generation';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'hidden',
          subgroupChatId,
          subgroupTitle: 'Bouldering in Praia',
          cleanupAt: new Date(now.getTime() + 24 * 3_600_000).toISOString(),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: now.toISOString(),
          error: 'creator membership is pending'
        }));
        const participant = {
          statusCode: 403,
          message: 'manual join required',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'outcome_ambiguous' as const
        };
        saveCreatedGroupParticipants(
          db,
          eventId,
          { 'alice@c.us': participant },
          TEST_REQUIRED_CREATOR
        );
        const created = testManagedEventSubgroup(
          subgroupChatId,
          'Bouldering in Praia',
          { 'alice@c.us': participant }
        );
        const membershipFailure = new ManagedCommunitySubgroupProvisioningError(
          'reconcile_creator',
          {
            scopeId: 'scope-1',
            parentCommunityWid: 'community@g.us',
            created,
            standaloneRegistered: true,
            attendeesReconciled: false,
            communityLinkConfirmed: false,
            linkedChildRegistered: false
          },
          new TransportCommunityLinkPreconditionError(
            subgroupChatId,
            'community@g.us',
            'creator_action_required',
            'creator must join the preserved child'
          )
        );
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            throw membershipFailure;
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const sendText = vi.fn().mockResolvedValue({ messageId: 'creator-manual-join-notice' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall as never },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            resolveStableIdentityById: vi.fn(async (identityId: string) =>
              identityAddressResolution(
                'alice@c.us',
                ['alice@c.us', 'alice@lid'],
                'alice-private@lid',
                'Alice',
                identityId
              )),
            getGroupInviteCode: vi.fn().mockResolvedValue('praia-join-code'),
            sendText
          }
        });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId, generation, attempt: 1 },
          runAt: now
        });

        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD
        ]);
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_retry_scheduled',
          metadataJson: expect.objectContaining({
            subgroupChatId,
            recoveryDisposition: 'creator_membership_verify_only'
          })
        }));
        const retriedEvent = getEvent(db, eventId)!;
        expect(retriedEvent).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(
          new Date(retriedEvent.provisioningRecoveryNextRunAt!).getTime() -
          new Date(retriedEvent.updatedAt).getTime()
        ).toBe(60_000);
        expect(sendText).toHaveBeenCalledWith(
          'alice-private@lid',
          expect.stringContaining('https://chat.whatsapp.com/praia-join-code'),
          {
            idempotencyKey:
              `community-events:creator-membership-paused:${eventId}:${subgroupChatId}:outcome_ambiguous`
          }
        );
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('makes an already poll-closed hidden event calendar-visible before linking without replaying settings', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const startsAt = new Date(now.getTime() + 24 * 3_600_000);
        const closeAt = new Date(now.getTime() - 3_600_000);
        const cleanupAt = new Date(now.getTime() + 72 * 3_600_000);
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: 'evt-resume',
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'hidden',
          pollWaMsgId: 'poll-resume',
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          closeAt: closeAt.toISOString(),
          cleanupAt: cleanupAt.toISOString(),
          localDate: startsAt.toISOString().slice(0, 10),
          subgroupChatId: 'existing-event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          provisioningRecoveryGeneration: 'resume-generation',
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: now.toISOString(),
          error: 'subgroup linking failed after standalone creation'
        }));
        upsertVote(db, 'evt-resume', pollVote('poll-resume', 'voter@lid', "I'm going", 1, 'going'));
        saveCreatedGroupParticipants(db, 'evt-resume', {
          [TEST_REQUIRED_CREATOR.participantWid]: {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, TEST_REQUIRED_CREATOR);

        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const profile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...profile,
            eventGroupHint: {
              ...profile.eventGroupHint,
              sendForPlannedEvents: true
            },
            weather: {
              ...profile.weather,
              enabled: true,
              sendOnPollClose: true
            }
          }]
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const sendText = vi.fn().mockResolvedValue({ messageId: 'recovered-hint' });
        let linkedParent: string | undefined;
        let calendarFenceObservedBeforeLink = false;
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            expect(getEvent(db, 'evt-resume')).toMatchObject({
              eventStatus: 'failed',
              groupLifecycleStatus: 'poll_closed',
              calendarStatus: 'included',
              subgroupChatId: 'existing-event-group@g.us'
            });
            const calendarPath = path.join(
              rootDir,
              'profile-1',
              'official.community-events',
              'calendar-exports',
              'calendar',
              'scope-1',
              'events.ics'
            );
            expect(readFileSync(calendarPath, 'utf8')).toContain(
              'UID:evt-resume@official.community-events.whatsapp-bot-platform'
            );
            calendarFenceObservedBeforeLink = true;
          }
          linkedParent = 'community@g.us';
          return {
            created: testManagedEventSubgroup(
              'existing-event-group@g.us',
              'Bouldering in Sintra',
              {
                'voter@lid': {
                  statusCode: 200,
                  isGroupCreator: false,
                  isInviteV4Sent: false
                }
              }
            ),
            participantCount: 2
          };
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          config: currentConfig,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn(async () => linkedParent),
            getGroupParticipants: vi.fn().mockResolvedValue([
              { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: true },
              { wid: '351100000001@c.us', isAdmin: false, isSuperAdmin: false }
            ]),
            resolveIdentityAddress: vi.fn(async (wid: string) => wid === 'bot@c.us'
              ? {
                  originalWid: wid,
                  deliveryChatId: wid,
                  canonicalWid: wid,
                  mentionWid: wid,
                  addressBookWid: wid,
                  phoneWids: [wid],
                  lidWids: [],
                  aliases: [wid],
                  dedupeKey: 'identity:bot',
                  identityId: 'identity-bot'
                }
              : {
                  originalWid: wid,
                  deliveryChatId: 'voter@lid',
                  canonicalWid: '351100000001@c.us',
                  mentionWid: '351100000001@c.us',
                  addressBookWid: '351100000001@c.us',
                  phoneWids: ['351100000001@c.us'],
                  lidWids: ['voter@lid'],
                  aliases: ['voter@lid', '351100000001@c.us'],
                  dedupeKey: 'identity:voter',
                  identityId: 'identity-voter'
                }),
            getGroupInviteCode: vi.fn().mockResolvedValue('resume-invite-code'),
            sendText,
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId: 'poll-resume',
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: [pollVote('poll-resume', 'voter@lid', "I'm going", 1, 'going')]
            })
          }
        });

        const recovery = await resumeEventProvisioning({
          context,
          scopeId: 'scope-1',
          eventId: 'evt-resume',
          subgroupChatId: 'existing-event-group@g.us',
          actorWid: 'operator-console@system',
          actorLabel: 'Operator Console',
          now
        });

        expect(recovery).toMatchObject({
          status: 'completed',
          resumed: true,
          attendeeCount: 1,
          parentCommunityChatId: 'community@g.us',
          event: {
            id: 'evt-resume',
            eventStatus: 'active',
            groupLifecycleStatus: 'poll_closed',
            calendarStatus: 'included',
            subgroupChatId: 'existing-event-group@g.us',
            subgroupTitle: 'Bouldering in Sintra'
          }
        });
        expect(getEvent(db, 'evt-resume')?.error).toBeUndefined();
        expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          scopeId: 'scope-1',
          groupWid: 'community@g.us',
          input: expect.objectContaining({
            chatId: 'existing-event-group@g.us',
            title: 'Bouldering in Sintra',
            participantWids: ['voter@lid'],
            parentCommunityWid: 'community@g.us'
          })
        }));
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(calendarFenceObservedBeforeLink).toBe(true);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.cleanup,
            unitId: 'scope-1',
            payload: { eventId: 'evt-resume', attempt: 0 }
          })
        }, expect.any(Object));
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.weatherForecast,
            unitId: 'scope-1',
            payload: expect.objectContaining({ eventId: 'evt-resume' })
          })
        }, expect.any(Object));
        expect(sendText).toHaveBeenCalledWith(
          'announce@g.us',
          expect.stringContaining('https://chat.whatsapp.com/resume-invite-code'),
          { idempotencyKey: 'event:evt-resume:planned-group-hint' }
        );

        const hooks = createEventsHooks(context, { recoverJobs: false });
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId: 'evt-resume' },
          runAt: now
        } as const;
        const closeActions = await hooks.onPluginJob?.(closeJob);

        expect(serviceCall).toHaveBeenCalledTimes(2);
        expect(getEvent(db, 'evt-resume')).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'existing-event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra'
        });
        expect(closeActions).toEqual([
          expect.objectContaining({
          type: 'audit.record',
            action: 'events.job.skipped'
          })
        ]);
        const calendarPath = path.join(
          rootDir,
          'profile-1',
          'official.community-events',
          'calendar-exports',
          'calendar',
          'scope-1',
          'events.ics'
        );
        expect(readFileSync(calendarPath, 'utf8')).toContain('SUMMARY:Bouldering in Sintra');

        const repeatedActions = await hooks.onPluginJob?.(closeJob);
        expect(repeatedActions).toEqual([
          expect.objectContaining({
            type: 'audit.record',
            action: 'events.job.skipped'
          })
        ]);
        expect(serviceCall).toHaveBeenCalledTimes(2);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('checkpoints a post-create subgroup failure and resumes without creating a duplicate group', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const eventId = 'evt-post-create-checkpoint';
        const pollWaMsgId = 'poll-post-create-checkpoint';
        const subgroupChatId = 'checkpointed-event-group@g.us';
        const subgroupTitle = 'Bouldering in Sintra';
        const now = new Date();
        const startsAt = new Date(now.getTime() + 2 * 3_600_000);
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 72 * 3_600_000).toISOString(),
          localDate: startsAt.toISOString().slice(0, 10)
        }));

        const pendingInvite = {
          statusCode: 403,
          message: 'private invitation sent',
          isGroupCreator: false,
          isInviteV4Sent: true
        };
        const created = testManagedEventSubgroup(
          subgroupChatId,
          subgroupTitle,
          {
            '351100000002@c.us': pendingInvite
          }
        );
        const settingsFailure = new ManagedCommunitySubgroupProvisioningError(
        'reconcile_settings',
          {
            scopeId: 'scope-1',
            parentCommunityWid: 'community@g.us',
            created,
            standaloneRegistered: true,
            attendeesReconciled: false,
            communityLinkConfirmed: false,
            linkedChildRegistered: false
          },
          new Error('child settings failed')
        );
        const resumedCreated = {
          ...created,
          participants: {
            ...created.participants,
            'bob@lid': pendingInvite
          }
        };
        let configureAttempts = 0;
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            return {
              created: testEventSubgroupCandidate(subgroupChatId, subgroupTitle)
            };
          }
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
            configureAttempts += 1;
            if (configureAttempts === 1) {
              throw settingsFailure;
            }
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            return { created: resumedCreated, participantCount: 1 };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const profile = baseConfig.eventProfiles[0]!;
        const currentConfig = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...profile,
            weather: {
              ...profile.weather,
              enabled: true,
              sendOnPollClose: true
            }
          }]
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          config: currentConfig,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: [pollVote(pollWaMsgId, 'bob@lid', "I'm going", 1, 'going')]
            }),
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue(undefined),
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            getGroupParticipants: vi.fn().mockResolvedValue([]),
            resolveIdentityAddress: vi.fn().mockResolvedValue({
              originalWid: 'bob@lid',
              deliveryChatId: 'bob@lid',
              canonicalWid: '351100000002@c.us',
              mentionWid: '351100000002@c.us',
              addressBookWid: '351100000002@c.us',
              phoneWids: ['351100000002@c.us'],
              lidWids: ['bob@lid'],
              aliases: ['bob@lid', '351100000002@c.us'],
              dedupeKey: 'identity:bob',
              identityId: 'identity-bob'
            })
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: new Date()
        } as const;

        const failedActions = await hooks.onPluginJob?.(closeJob);

        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
        ]);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          subgroupChatId,
          subgroupTitle,
          provisioningRecoveryGeneration: expect.any(String),
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryHaltedAt: expect.any(String),
          error: expect.stringContaining('child settings failed')
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(failedActions).not.toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob'
        }));
        const failedRecord = getEvent(db, eventId)!;
        const recoveryGeneration = failedRecord?.provisioningRecoveryGeneration;
        expect(recoveryGeneration).toBeTruthy();
        expect(db.all<{
          wid: string;
          status_code: number;
          message: string;
          is_group_creator: number;
          is_invite_v4_sent: number;
        }>(
          `SELECT wid, status_code, message, is_group_creator, is_invite_v4_sent
             FROM event_group_participants
            WHERE event_id = ?
            ORDER BY wid ASC`,
          eventId
        )).toEqual([
          {
            wid: '351100000002@c.us',
            status_code: 403,
            message: 'private invitation sent',
            is_group_creator: 0,
            is_invite_v4_sent: 1
          },
          {
            wid: 'alice@c.us',
            status_code: 200,
            message: 'creator membership confirmed',
            is_group_creator: 0,
            is_invite_v4_sent: 0
          }
        ]);
        const firstRecovery = await resumeEventProvisioning({
          context,
          scopeId: 'scope-1',
          eventId,
          subgroupChatId,
          actorWid: 'operator@system',
          actorLabel: 'Operator'
        });

        expect(firstRecovery).toMatchObject({ status: 'completed' });
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId,
          subgroupTitle
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryAttempt');
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(db.all<{ wid: string; is_invite_v4_sent: number }>(
          `SELECT wid, is_invite_v4_sent
             FROM event_group_participants
            WHERE event_id = ?
            ORDER BY wid ASC`,
          eventId
        )).toEqual([
          { wid: '351100000002@c.us', is_invite_v4_sent: 1 },
          { wid: 'alice@c.us', is_invite_v4_sent: 0 },
          { wid: 'bob@lid', is_invite_v4_sent: 1 }
        ]);
        expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({
            chatId: subgroupChatId,
            participantWids: ['bob@lid'],
            participants: created.participants
          })
        }));
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('leaves failed events untouched when the authoritative subgroup service is unavailable', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          id: 'evt-recovery-rejected',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          pollWaMsgId: 'poll-recovery-rejected',
          subgroupChatId: 'existing-event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          cleanupAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString(),
          provisioningRecoveryGeneration: 'rejected-generation',
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: new Date().toISOString(),
          error: 'partial subgroup provisioning'
        }));
        upsertVote(
          db,
          'evt-recovery-rejected',
          pollVote('poll-recovery-rejected', 'missing@lid', "I'm going", 1, 'going')
        );
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue('other-community@g.us'),
            getGroupParticipants: vi.fn().mockResolvedValue([])
          }
        });

        const rejectedRecovery = await resumeEventProvisioning({
          context,
          scopeId: 'scope-1',
          eventId: 'evt-recovery-rejected',
          subgroupChatId: 'existing-event-group@g.us'
        });

        expect(rejectedRecovery).toMatchObject({
          status: 'rejected',
          reason: expect.stringContaining('official community subgroup service')
        });
        expect(queueAdd).not.toHaveBeenCalled();
        expect(getEvent(db, 'evt-recovery-rejected')).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'partial subgroup provisioning'
        });
        expect(getEvent(db, 'evt-recovery-rejected')?.subgroupChatId).toBe('existing-event-group@g.us');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each(['day_trip', 'multi_day'] as const)('schedules all forecast checkpoints for distant %s events', (spanKind) => {
    const event = eventFixture({
      spanKind,
      startsAt: '2026-10-21T08:00:00.000Z',
      localDate: '2026-10-21',
      calendarDurationMinutes: spanKind === 'multi_day' ? 7 * 24 * 60 : 180,
      cleanupAt: '2026-11-01T00:00:00.000Z',
      closedAt: '2026-09-11T18:00:00.000Z',
      subgroupChatId: 'event-group@g.us',
      groupLifecycleStatus: 'poll_closed'
    });
    const profile = parseEventsConfig({ eventProfiles: [{
      ...parseEventsConfig({}).eventProfiles[0]!,
      weather: { enabled: true, sendDaily: false, sendOnPollClose: false, sendAtLocalTime: '07:00' }
    }] }).eventProfiles[0]!;
    const jobs = eventWeatherForecastJobRequests({ event, profile, now: new Date('2026-09-11T18:00:00.000Z') });
    expect(jobs.slice(0, 6).map((job) => job.runAt?.toISOString())).toEqual([
      '2026-10-06T06:00:00.000Z', '2026-10-09T06:00:00.000Z', '2026-10-14T06:00:00.000Z',
      '2026-10-19T06:00:00.000Z', '2026-10-20T06:00:00.000Z', '2026-10-21T06:00:00.000Z'
    ]);
    if (spanKind === 'multi_day') {
      expect(jobs.slice(6).map((job) => job.runAt?.toISOString())).toEqual([
        '2026-10-22T06:00:00.000Z', '2026-10-23T06:00:00.000Z', '2026-10-24T06:00:00.000Z',
        '2026-10-25T07:00:00.000Z', '2026-10-26T07:00:00.000Z', '2026-10-27T07:00:00.000Z',
        '2026-10-28T07:00:00.000Z'
      ]);
    } else {
      expect(jobs).toHaveLength(6);
    }
  });

  it.each(['day_trip', 'multi_day'] as const)('sends immediately for a %s group created between checkpoints', (spanKind) => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    profile.weather.enabled = true;
    const event = eventFixture({
      spanKind,
      startsAt: '2026-10-21T08:00:00.000Z',
      localDate: '2026-10-21',
      closedAt: '2026-10-16T11:00:00.000Z',
      subgroupChatId: 'event-group@g.us',
      cleanupAt: '2026-10-25T00:00:00.000Z'
    });
    const requests = eventWeatherForecastJobRequests({ event, profile, now: new Date(event.closedAt!) });
    expect(requests.map((request) => request.payload.deliveryKind)).toEqual([
      'forecast.poll-close', 'forecast.daily.2026-10-19', 'forecast.daily.2026-10-20', 'forecast.daily.2026-10-21'
    ]);
    expect(requests[0]?.runAt).toBeUndefined();
    const onCheckpoint = { ...event, closedAt: '2026-10-19T05:00:00.000Z' };
    expect(eventWeatherForecastJobRequests({ event: onCheckpoint, profile, now: new Date(onCheckpoint.closedAt) })
      .map((request) => request.payload.deliveryKind)).toEqual([
      'forecast.poll-close', 'forecast.daily.2026-10-20', 'forecast.daily.2026-10-21'
    ]);
  });

  it('includes only remaining occupied event days, capped by the provider window', () => {
    const event = eventFixture({
      spanKind: 'multi_day', startsAt: '2026-10-21T08:00:00.000Z', localDate: '2026-10-21',
      endsAt: '2026-10-29T00:00:00.000Z', cleanupAt: '2026-11-01T00:00:00.000Z'
    });
    expect(eventWeatherForecastDaySelection(event, new Date('2026-10-06T06:00:00.000Z'))).toEqual({ startDay: 15, endDay: 15 });
    expect(eventWeatherForecastDaySelection(event, new Date('2026-10-09T06:00:00.000Z'))).toEqual({ startDay: 12, endDay: 15 });
    expect(eventWeatherForecastDaySelection(event, new Date('2026-10-20T06:00:00.000Z'))).toEqual({ startDay: 1, endDay: 8 });
    const report: WeatherForecastOutput = {
      provider: 'open-meteo', fetchedAt: '2026-10-22T06:00:00.000Z',
      location: { label: 'Sintra', latitude: 38.8029, longitude: -9.3817, timezone: 'Europe/Lisbon' },
      units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
      days: Array.from({ length: 10 }, (_, index) => ({
        date: `2026-10-${20 + index}`, temperatureMax: { value: 20 + index, unit: '°C' },
        marine: { requested: ['wave'], unavailable: [], tideEvents: [], waveHeightMax: { value: 1, unit: 'm' } }
      }))
    };
    const i18n = new I18nService();
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), weatherManifest.messageNamespace, weatherManifest.defaultMessages);
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    profile.weather.template = 'Forecast {weatherDate}: {weekday}, {dd}-{mm}-{yy}\n{weatherSummary}';
    for (let day = 21; day <= 28; day += 1) {
      const now = new Date(`2026-10-${day}T07:00:00.000Z`);
      expect(eventWeatherForecastDaySelection(event, now)).toEqual({ startDay: 0, endDay: 28 - day });
      const days = selectEventWeatherForecastDays(report, event, now);
      expect(days.map((entry) => entry.date)).toEqual(Array.from({ length: 29 - day }, (_, index) => `2026-10-${day + index}`));
      const rendered = renderEventWeatherForecastDays({ event, profile, report, forecastDays: days, t: i18n.translator('en'), locale: 'en' });
      for (let remaining = day; remaining <= 28; remaining += 1) {
        expect(rendered.meteorologicalText).toContain(`2026-10-${remaining}`);
        expect(rendered.meteorologicalText).toContain(`${remaining}-10-26`);
        expect(rendered.marineText).toContain(`${remaining}-10-2026`);
      }
      expect(rendered.meteorologicalText).not.toContain(`2026-10-${day - 1}`);
      expect(rendered.meteorologicalText).not.toContain('2026-10-29');
      expect(rendered.marineText).not.toContain(`${day - 1}-10-2026`);
    }
  });

  it('schedules early event-day forecasts before the end and drops elapsed checkpoints', () => {
    const profile = parseEventsConfig({}).eventProfiles[0]!;
    profile.weather.enabled = true;
    const event = eventFixture({
      startsAt: '2026-10-21T00:00:00.000Z', localDate: '2026-10-21', localTime: '01:00',
      closedAt: '2026-09-11T18:00:00.000Z', subgroupChatId: 'event-group@g.us', cleanupAt: '2026-10-23T00:00:00.000Z'
    });
    const requests = eventWeatherForecastJobRequests({ event, profile, now: new Date('2026-10-20T12:00:00.000Z') });
    expect(requests.map((request) => request.payload.scheduledAt)).toEqual([
      '2026-10-20T06:00:00.000Z', '2026-10-20T23:00:00.000Z'
    ]);
  });

  it('retires distant legacy weather retries and defers checkpoints without calling the provider', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-11T18:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-weather-cadence-'));
    try {
      await migratePluginDatabases({ rootDir, whatsAppAccountId: 'profile-1', pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases, packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src') });
      const registry = createPluginDatabaseRegistry({ rootDir, whatsAppAccountId: 'profile-1', pluginId: EVENTS_PLUGIN_ID, declarations: eventsDatabases });
      try {
        const db = eventsDatabase(registry);
        const event = eventFixture({
          id: 'evt-distant-weather', startsAt: '2026-10-21T08:00:00.000Z', localDate: '2026-10-21',
          closedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          groupLifecycleStatus: 'poll_closed', subgroupChatId: 'event-group@g.us', cleanupAt: '2026-10-25T00:00:00.000Z'
        });
        insertEvent(db, event);
        deferEventWeatherDelivery(db, { eventId: event.id, eventUpdatedAt: event.updatedAt,
          kind: 'forecast.poll-close', scheduleKind: 'poll-close', scheduledAt: event.closedAt!,
          nextRunAt: new Date(Date.now() + 60_000).toISOString(), reason: 'event_day_forecast_unavailable' });
        const profile = parseEventsConfig({}).eventProfiles[0]!;
        profile.weather.enabled = true;
        const config = parseEventsConfig({ enabled: true, eventProfiles: [profile] });
        const call = vi.fn().mockRejectedValue(new Error('temporary provider outage'));
        const sendText = vi.fn().mockResolvedValue({ messageId: 'forecast-confirmed' });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({ rootDir, registry, config, queueAdd, overrides: { services: { call }, sendText } });
        vi.spyOn(context.i18n, 'resolveScopeLocale').mockResolvedValue({
          locale: 'pt-PT', source: 'SCOPE', subjectId: event.scopeId, languagePackScopes: []
        });
        profile.weather.template = '{weekday} {weatherDate}: {weatherSummary}';
        config.eventProfiles[0]!.weather.template = profile.weather.template;
        expect(await recoverEventWeatherForecastJobs(context)).toBe(6);
        expect(getEventWeatherDelivery(db, event.id, 'forecast.poll-close', event.updatedAt)).toMatchObject({
          status: 'skipped', attempt: 1, error: 'forecast_schedule_changed'
        });
        expect(call).not.toHaveBeenCalled();
        const requests = eventWeatherForecastJobRequests({ event, profile });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const request = requests[0]!;
        const job = { ...request, pluginId: EVENTS_PLUGIN_ID, receivedAt: new Date(), runAt: request.runAt! };
        const earlyActions = await hooks.onPluginJob?.(job);
        expect(earlyActions).toContainEqual(expect.objectContaining({ action: 'events.weather_forecast.deferred' }));
        expect(call).not.toHaveBeenCalled();
        expect(getEventWeatherDelivery(db, event.id, request.payload.deliveryKind, event.updatedAt)).toBeUndefined();
        vi.setSystemTime(request.runAt!);
        await hooks.onPluginJob?.(job);
        const pending = getEventWeatherDelivery(db, event.id, request.payload.deliveryKind, event.updatedAt)!;
        expect(pending).toMatchObject({ status: 'pending', attempt: 1, error: 'temporary provider outage' });
        expect(call).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ selection: { startDay: 15, endDay: 15 } }) }));
        call.mockResolvedValue({ kind: 'forecast', report: {
          provider: 'open-meteo', fetchedAt: new Date().toISOString(), location: { label: 'Sintra' },
          days: [{ date: '2026-10-21', temperatureMax: { value: 20, unit: '°C' } }]
        } });
        vi.setSystemTime(new Date(pending.nextRunAt!));
        await hooks.onPluginJob?.(job);
        expect(sendText).toHaveBeenCalledOnce();
        expect(sendText.mock.calls[0]?.[1]).toContain('2026-10-21');
        expect(sendText.mock.calls[0]?.[1]).toContain('qua 2026-10-21');
        expect(sendText.mock.calls[0]?.[1]).not.toContain('2026-10-06');
        await hooks.onPluginJob?.(job);
        expect(sendText).toHaveBeenCalledOnce();
        vi.setSystemTime(new Date('2026-10-15T12:00:00.000Z'));
        const missed = requests[2]!;
        await hooks.onPluginJob?.({ ...missed, pluginId: EVENTS_PLUGIN_ID, receivedAt: new Date(), runAt: missed.runAt! });
        expect(call).toHaveBeenCalledTimes(2);
        expect(getEventWeatherDelivery(db, event.id, missed.payload.deliveryKind, event.updatedAt)).toMatchObject({ status: 'skipped', error: 'forecast_date_passed' });
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('queues a configured weather forecast for an event subgroup once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-11T10:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          location: { label: 'Sintra', latitude: 38.8029, longitude: -9.3817, timezone: 'Europe/Lisbon' },
          units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
          days: [{
            date: localDate,
            temperatureMax: { value: 28, unit: '°C' },
            temperatureMin: { value: 18, unit: '°C' },
            precipitationSum: { value: 0, unit: 'mm' },
            windSpeedMax: { value: 14, unit: 'km/h' },
            weatherCode: 1,
            marine: {
              requested: ['tide'],
              unavailable: [],
              tideEvents: [
                { type: 'high', time: `${localDate}T02:08`, height: { value: 2.73, unit: 'm' } },
                { type: 'low', time: `${localDate}T08:08`, height: { value: 1.21, unit: 'm' } },
                { type: 'high', time: `${localDate}T14:23`, height: { value: 2.99, unit: 'm' } },
                { type: 'low', time: `${localDate}T20:42`, height: { value: 1.07, unit: 'm' } }
              ]
            }
          }]
        };
        const weatherServiceCall = vi.fn(async (_request: PluginServiceCallInput) => ({
          kind: 'forecast' as const,
          selection: { startDay: 0, endDay: 0 },
          report: forecast
        }));
        const sendText = vi.fn(async (_chatId: string, _text: string, options?: { idempotencyKey?: string }) => ({
          messageId: options?.idempotencyKey?.endsWith(':marine') ? 'weather-marine-1' : 'weather-meteorological-1'
        }));
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), weatherManifest.messageNamespace, weatherManifest.defaultMessages);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          sendText,
          configFor: vi.fn().mockResolvedValue(config),
          enabledFor: vi.fn().mockResolvedValue(true)
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const pollClosePayload = {
          eventId,
          eventUpdatedAt: getEvent(db, eventId)!.updatedAt,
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
          method: WEATHER_QUERY_METHOD,
          scopeId: 'scope-1',
          input: {
            selection: { startDay: 0, endDay: 0 },
            includeMarine: true,
            location: {
              label: 'Sintra',
              latitude: 38.8029,
              longitude: -9.3817,
              timezone: 'Europe/Lisbon'
            }
          }
        }));
        expect(sendText).toHaveBeenCalledTimes(2);
        expect(sendText).toHaveBeenNthCalledWith(
          1,
          'event-group@g.us',
          expect.stringContaining(`Forecast ${localDate} Sintra`),
          {
            idempotencyKey: `community-events:weather:${eventId}:${getEvent(db, eventId)!.updatedAt}:forecast.poll-close:meteorological`
          }
        );
        const [year, month, day] = localDate.split('-');
        expect(sendText).toHaveBeenNthCalledWith(
          2,
          'event-group@g.us',
          [
            `Tide times for Sintra, ${day}-${month}-${year}:`,
            'High Tide 02h08 (2.73 m)',
            'Low Tide 08h08 (1.21 m)',
            'High Tide 14h23 (2.99 m)',
            'Low Tide 20h42 (1.07 m)'
          ].join('\n'),
          {
            idempotencyKey: `community-events:weather:${eventId}:${getEvent(db, eventId)!.updatedAt}:forecast.poll-close:marine`
          }
        );
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.weather_forecast.sent'
        }));
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          getEvent(db, eventId)!.updatedAt
        )).toMatchObject({
          status: 'sent',
          meteorologicalMessageId: 'weather-meteorological-1',
          marineMessageId: 'weather-marine-1'
        });
        expect(sendText).toHaveBeenCalledTimes(2);
        expect(duplicateActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          metadataJson: expect.objectContaining({ reason: 'event_date_already_sent' })
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers a persisted weather intent when the send and retry enqueue both fail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-06T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-weather-durable-retry';
        const closeAt = '2026-08-06T11:59:00.000Z';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt: '2026-08-06T14:00:00.000Z',
          startsAtUtc: '2026-08-06T14:00:00.000Z',
          localDate: '2026-08-06',
          localTime: '15:00',
          closeAt,
          cleanupAt: '2026-08-07T14:00:00.000Z',
          closedAt: closeAt,
          updatedAt: closeAt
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
              template: 'Forecast {weatherDate} {weatherLocation}: {weatherSummary}'
            }
          }]
        });
        const weatherServiceCall = vi.fn(async () => ({
          kind: 'forecast' as const,
          selection: { startDay: 0, endDay: 0 },
          report: {
            provider: 'open-meteo',
            fetchedAt: '2026-08-06T12:00:00.000Z',
            location: {
              label: 'Sintra',
              latitude: 38.8029,
              longitude: -9.3817,
              timezone: 'Europe/Lisbon'
            },
            units: {
              temperatureUnit: 'celsius' as const,
              windSpeedUnit: 'kmh' as const,
              precipitationUnit: 'mm' as const
            },
            days: [{
              date: '2026-08-06',
              temperatureMax: { value: 25, unit: '°C' }
            }]
          }
        }));
        const sendText = vi.fn()
          .mockRejectedValueOnce(new Error('transport disconnected after submit'))
          .mockResolvedValue({ messageId: 'weather-retry-confirmed' });
        const queueAdd = vi.fn().mockRejectedValueOnce(new Error('redis unavailable'));
        const configFor = vi.fn().mockResolvedValue(config);
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
            call: <Output = unknown>(): Promise<Output> => weatherServiceCall() as Promise<Output>
          },
          queue: { add: queueAdd } as never,
          i18n,
          sendText,
          configFor,
          enabledFor: vi.fn().mockResolvedValue(true)
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const job = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.weatherForecast,
          payload: {
            eventId,
            eventUpdatedAt: getEvent(db, eventId)!.updatedAt,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            scheduleKind: 'poll-close',
            scheduledAt: closeAt
          },
          runAt: new Date()
        } as const;

        const wrongScopeActions = await hooks.onPluginJob?.({
          ...job,
          scopeId: 'scope-other'
        });
        expect(wrongScopeActions).toEqual([{
          type: 'audit.record',
          action: 'events.weather_forecast.skipped',
          metadataJson: {
            jobName: EVENTS_JOBS.weatherForecast,
            eventId,
            eventScopeId: 'scope-1',
            jobScopeId: 'scope-other',
            reason: 'scope_mismatch'
          }
        }]);
        expect(configFor).not.toHaveBeenCalled();
        expect(weatherServiceCall).not.toHaveBeenCalled();
        expect(sendText).not.toHaveBeenCalled();
        expect(queueAdd).not.toHaveBeenCalled();
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          getEvent(db, eventId)!.updatedAt
        )).toBeUndefined();

        await expect(hooks.onPluginJob?.(job)).rejects.toThrow('redis unavailable');
        const pending = getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          getEvent(db, eventId)!.updatedAt
        );
        expect(pending).toMatchObject({
          status: 'pending',
          attempt: 1,
          chatId: 'event-group@g.us',
          meteorologicalText: expect.stringContaining('Forecast 2026-08-06 Sintra'),
          meteorologicalIdempotencyKey: `community-events:weather:${eventId}:${getEvent(db, eventId)!.updatedAt}:forecast.poll-close:meteorological`,
          error: 'transport disconnected after submit'
        });

        const currentJobRetryActions = await hooks.onPluginJob?.({
          ...job,
          receivedAt: new Date(),
          runAt: new Date()
        });
        const persistedRetryAction = currentJobRetryActions?.find(
          (action) => action.type === 'plugin.enqueueJob'
        );
        expect(persistedRetryAction).toMatchObject({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.weatherForecast,
          runAt: new Date(pending!.nextRunAt!),
          dedupeKey: [
            EVENTS_JOBS.weatherForecast,
            eventId,
            getEvent(db, eventId)!.updatedAt,
            EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            closeAt,
            'retry',
            '1',
            pending!.nextRunAt
          ].join(':')
        });
        expect(persistedRetryAction).not.toMatchObject({
          dedupeKey: `${EVENTS_JOBS.weatherForecast}:${eventId}:${getEvent(db, eventId)!.updatedAt}:${EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND}:${closeAt}`
        });

        queueAdd.mockResolvedValue(undefined);
        queueAdd.mockClear();
        expect(await recoverEventWeatherForecastJobs(context)).toBe(1);
        expect(queueAdd).toHaveBeenCalledOnce();
        expect(queueAdd).toHaveBeenCalledWith(
          'plugin.job',
          expect.objectContaining({
            type: 'plugin.job',
            payload: expect.objectContaining({
              pluginId: EVENTS_PLUGIN_ID,
              jobName: EVENTS_JOBS.weatherForecast,
              payload: expect.objectContaining({ eventId })
            })
          }),
          expect.any(Object)
        );

        vi.setSystemTime(new Date(pending!.nextRunAt!));
        const retryActions = await hooks.onPluginJob?.({ ...job, receivedAt: new Date(), runAt: new Date() });
        expect(weatherServiceCall).toHaveBeenCalledOnce();
        expect(sendText).toHaveBeenCalledTimes(2);
        expect(sendText.mock.calls[0]?.[2]).toEqual(sendText.mock.calls[1]?.[2]);
        expect(retryActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.weather_forecast.sent'
        }));
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          getEvent(db, eventId)!.updatedAt
        )).toMatchObject({
          status: 'sent',
          attempt: 1,
          meteorologicalMessageId: 'weather-retry-confirmed'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('fences an edited event between multipart weather sends and allows its new version', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-weather-cleanup-race';
        const localDate = todayInTimezone('Europe/Lisbon');
        const closeAt = new Date(Date.now() - 60_000).toISOString();
        const startsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt,
          startsAtUtc: startsAt,
          localDate,
          localTime: '18:30',
          closeAt,
          cleanupAt: new Date(Date.now() + 48 * 3_600_000).toISOString(),
          closedAt: closeAt,
          updatedAt: closeAt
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
              template: 'Forecast {weatherDate} {weatherLocation}: {weatherSummary}'
            }
          }]
        });
        const forecast: WeatherForecastOutput = {
          provider: 'open-meteo',
          fetchedAt: new Date().toISOString(),
          location: { label: 'Sintra', latitude: 38.8029, longitude: -9.3817, timezone: 'Europe/Lisbon' },
          units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
          days: [{
            date: localDate,
            temperatureMax: { value: 28, unit: '°C' },
            marine: {
              requested: ['tide'],
              unavailable: [],
              tideEvents: [
                { type: 'high', time: `${localDate}T02:08`, height: { value: 2.73, unit: 'm' } },
                { type: 'low', time: `${localDate}T08:08`, height: { value: 1.21, unit: 'm' } }
              ]
            }
          }]
        };
        const weatherServiceCall = vi.fn(async (_request: PluginServiceCallInput) => ({
          kind: 'forecast' as const,
          selection: { startDay: 0, endDay: 0 },
          report: forecast
        }));
        let markFirstSendStarted!: () => void;
        let releaseFirstSend!: () => void;
        const firstSendStarted = new Promise<void>((resolve) => {
          markFirstSendStarted = resolve;
        });
        const firstSendReleased = new Promise<void>((resolve) => {
          releaseFirstSend = resolve;
        });
        const sendText = vi.fn(async (
          _chatId: string,
          _text: string,
          _options?: { idempotencyKey?: string }
        ) => {
          markFirstSendStarted();
          await firstSendReleased;
          return { messageId: 'weather-meteorological-before-edit' };
        });
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          sendText,
          configFor: vi.fn().mockResolvedValue(config),
          enabledFor: vi.fn().mockResolvedValue(true)
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const pendingActions = hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.weatherForecast,
          payload: {
            eventId,
            eventUpdatedAt: getEvent(db, eventId)!.updatedAt,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            scheduleKind: 'poll-close',
            scheduledAt: closeAt
          },
          runAt: new Date()
        });
        await firstSendStarted;

        const editedAt = new Date(Date.now() + 1_000).toISOString();
        db.run(
          'UPDATE event_records SET group_title = ?, updated_at = ? WHERE id = ?',
          'Edited while weather was loading',
          editedAt,
          eventId
        );
        releaseFirstSend();
        const actions = await pendingActions;

        expect(weatherServiceCall).toHaveBeenCalledOnce();
        expect(sendText).toHaveBeenCalledOnce();
        expect(actions).toEqual([{
          type: 'audit.record',
          action: 'events.weather_forecast.skipped',
          metadataJson: {
            eventId,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            eventUpdatedAt: closeAt,
            reason: 'event_version_changed'
          }
        }]);
        expect(actions).not.toContainEqual(expect.objectContaining({ type: 'message.sendText' }));
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          closeAt
        )).toMatchObject({
          eventUpdatedAt: closeAt,
          status: 'skipped',
          error: 'event_version_changed'
        });
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          closeAt
        )).not.toHaveProperty('meteorologicalMessageId');
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          closeAt
        )).not.toHaveProperty('marineMessageId');
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          getEvent(db, eventId)!.updatedAt
        )).toBeUndefined();

        sendText.mockReset();
        sendText.mockImplementation(async (
          _chatId: string,
          _text: string,
          options?: { idempotencyKey?: string }
        ) => ({
          messageId: options?.idempotencyKey?.endsWith(':marine')
            ? 'weather-marine-after-edit'
            : 'weather-meteorological-after-edit'
        }));
        const editedActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.weatherForecast,
          payload: {
            eventId,
            eventUpdatedAt: editedAt,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            scheduleKind: 'poll-close',
            scheduledAt: closeAt
          },
          runAt: new Date()
        });

        expect(editedActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.weather_forecast.sent'
        }));
        expect(sendText).toHaveBeenCalledTimes(2);
        expect(sendText.mock.calls.map((call) => call[2])).toEqual([
          {
            idempotencyKey: `community-events:weather:${eventId}:${editedAt}:forecast.poll-close:meteorological`
          },
          {
            idempotencyKey: `community-events:weather:${eventId}:${editedAt}:forecast.poll-close:marine`
          }
        ]);
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          editedAt
        )).toMatchObject({
          eventUpdatedAt: editedAt,
          status: 'sent',
          meteorologicalMessageId: 'weather-meteorological-after-edit',
          marineMessageId: 'weather-marine-after-edit'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('terminally fences a prepared weather delivery when the event is cancelled before the job', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-weather-cancel-race';
        const eventUpdatedAt = '2026-08-06T11:59:00.000Z';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          updatedAt: eventUpdatedAt
        }));
        prepareEventWeatherDelivery(db, {
          eventId,
          eventUpdatedAt,
          kind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          scheduleKind: 'poll-close',
          scheduledAt: eventUpdatedAt,
          chatId: 'event-group@g.us',
          meteorologicalText: 'Must not be sent after cancellation',
          meteorologicalIdempotencyKey: `community-events:weather:${eventId}:${eventUpdatedAt}:forecast.poll-close:meteorological`,
          preparedAt: eventUpdatedAt
        });
        const cancelledAt = '2026-08-06T12:00:00.000Z';
        db.run(
          `UPDATE event_records
              SET event_status = 'cancelled', updated_at = ?
            WHERE id = ?`,
          cancelledAt,
          eventId
        );

        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const profile = baseConfig.eventProfiles[0]!;
        const config = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [{
            ...profile,
            weather: { ...profile.weather, enabled: true }
          }]
        });
        const weatherServiceCall = vi.fn();
        const sendText = vi.fn();
        const queueAdd = vi.fn();
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(
          i18n.getDefaultLocale(),
          eventsManifest.messageNamespace,
          eventsManifest.defaultMessages
        );
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          services: { call: weatherServiceCall },
          queue: { add: queueAdd } as never,
          i18n,
          sendText,
          configFor: vi.fn().mockResolvedValue(config),
          enabledFor: vi.fn().mockResolvedValue(true)
        });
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
            eventUpdatedAt,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            scheduleKind: 'poll-close',
            scheduledAt: eventUpdatedAt
          },
          runAt: new Date()
        });

        expect(actions).toEqual([{
          type: 'audit.record',
          action: 'events.weather_forecast.skipped',
          metadataJson: {
            jobName: EVENTS_JOBS.weatherForecast,
            eventId,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            expectedEventUpdatedAt: eventUpdatedAt,
            currentEventUpdatedAt: cancelledAt,
            reason: 'event_version_changed'
          }
        }]);
        expect(weatherServiceCall).not.toHaveBeenCalled();
        expect(sendText).not.toHaveBeenCalled();
        expect(queueAdd).not.toHaveBeenCalled();
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          eventUpdatedAt
        )).toMatchObject({
          eventUpdatedAt,
          status: 'skipped',
          error: 'event_version_changed'
        });
        expect(getEventWeatherDelivery(
          db,
          eventId,
          EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          cancelledAt
        )).toBeUndefined();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('schedules event-day weather after the immediate creation forecast', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T09:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const weatherServiceCall = vi.fn(async (_request: PluginServiceCallInput) => ({
          kind: 'forecast' as const,
          selection: { startDay: 0, endDay: 1 },
          report: forecast
        }));
        const sendText = vi.fn().mockResolvedValue({ messageId: 'weather-daily-source-1' });
        const i18n = new I18nService();
        i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          sendText,
          configFor: vi.fn().mockResolvedValue(config),
          enabledFor: vi.fn().mockResolvedValue(true)
        });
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
            eventUpdatedAt: getEvent(db, eventId)!.updatedAt,
            deliveryKind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
            scheduleKind: 'poll-close',
            scheduledAt: '2026-07-10T08:30:00.000Z'
          },
          runAt: new Date()
        });

        expect(weatherServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          input: expect.objectContaining({
            selection: { startDay: 1, endDay: 1 },
            includeMarine: true
          })
        }));
        expect(sendText).toHaveBeenCalledWith(
          'event-group@g.us',
          expect.stringContaining('Forecast 2026-07-11 Lisbon'),
          {
            idempotencyKey: `community-events:weather:${eventId}:${getEvent(db, eventId)!.updatedAt}:forecast.poll-close:meteorological`
          }
        );
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.weatherForecast,
          runAt: new Date('2026-07-11T11:00:00.000Z'),
          payload: expect.objectContaining({
            eventId,
            deliveryKind: 'forecast.daily.2026-07-11',
            scheduleKind: 'daily',
            scheduledAt: '2026-07-11T11:00:00.000Z'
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-11T00:30:00.000Z'
        }));
        const pollArtifact = recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'external-cleanup-order',
          chatId: 'announce@g.us',
          messageId: 'external-cleanup-poll'
        });
        const deleteMessage = vi.fn(async () => {
          expect(getEvent(db, eventId)?.groupLifecycleStatus).toBe('cleaned');
          return { status: 'confirmed' as const, provider: 'test' };
        });
        const setConfig = vi.fn().mockResolvedValue(undefined);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          deleteMessage
        });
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
            alreadyAbsent: false,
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
          eventStatus: 'completed',
          groupLifecycleStatus: 'cleaned',
          cleanedAt: '2026-07-12T00:00:00.000Z',
          subgroupChatId: 'event-group@g.us'
        });
        expect(deleteMessage).toHaveBeenCalledWith('external-cleanup-poll');
        expect(listEventAnnouncementMessages(db, eventId, { includeDeleted: true })).toContainEqual(
          expect.objectContaining({ id: pollArtifact.id, deletedAt: expect.any(String) })
        );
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

  it('defers an external dismantle behind an in-flight announcement and cleans immediately after its lease', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-external-clean-delivery-fence-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-external-clean-delivery-fence';
        insertEvent(db, eventFixture({
          id: eventId,
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'external-delivery-fence@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          cleanupAt: '2026-12-31T08:30:00.000Z',
          closedAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-11T00:30:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'external-delivery-fence-poll'
        });
        expect(claimEventAnnouncementDelivery(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'event_edit',
          deliveryKey: 'in-flight-edit',
          chatId: 'announce@g.us',
          text: 'Edit in flight',
          idempotencyKey: 'event-edit:in-flight',
          expectedEventUpdatedAt: '2026-07-11T00:30:00.000Z',
          claimedAt: '2026-07-12T00:00:00.000Z',
          leaseExpiresAt: '2026-07-12T00:02:00.000Z'
        })).toBe('claimed');
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const deleteMessage = vi.fn().mockResolvedValue(undefined);
        const configFor = vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true }));
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          configFor,
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig: vi.fn().mockResolvedValue(undefined),
          deleteMessage
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });

        await hooks.onGroupDismantled?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'external-delivery-fence@g.us',
          managementMode: 'MANAGE',
          receivedAt: new Date('2026-07-12T00:00:00.000Z'),
          chatId: 'external-delivery-fence@g.us',
          source: { kind: 'native_control', controlId: 'group.dismantle' },
          result: {
            chatId: 'external-delivery-fence@g.us',
            alreadyAbsent: false,
            steps: [],
            removedParticipantWids: [],
            failedParticipantRemovals: [],
            communityUnlinked: false,
            left: true,
            chatDeleted: true,
            managementMarkedLeft: true
          }
        });

        expect(getEvent(db, eventId)?.groupLifecycleStatus).toBe('poll_closed');
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(queueAdd).toHaveBeenCalled();

        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-12T00:02:00.001Z'));
        let releaseConfig!: () => void;
        let configStarted!: () => void;
        const configGate = new Promise<void>((resolve) => { releaseConfig = resolve; });
        const started = new Promise<void>((resolve) => { configStarted = resolve; });
        configFor.mockImplementationOnce(async () => {
          configStarted();
          await configGate;
          return parseEventsConfig({ enabled: true });
        });
        const externalCleanupJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: {
            eventId,
            attempt: 0,
            externalDismantledChatId: 'external-delivery-fence@g.us'
          },
          runAt: new Date()
        } as const;
        const racedCleanup = hooks.onPluginJob!(externalCleanupJob);
        await started;
        db.run(
          'UPDATE event_records SET group_title = ?, cleanup_at = ?, updated_at = ? WHERE id = ?',
          'Concurrent closed edit',
          '2027-12-31T08:30:00.000Z',
          '2026-07-12T00:02:00.002Z',
          eventId
        );
        releaseConfig();
        const racedActions = await racedCleanup;
        expect(racedActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          payload: expect.objectContaining({
            eventId,
            externalDismantledChatId: 'external-delivery-fence@g.us'
          })
        }));
        expect(getEvent(db, eventId)?.groupLifecycleStatus).toBe('poll_closed');
        expect(deleteMessage).not.toHaveBeenCalled();

        vi.setSystemTime(new Date('2026-07-12T00:02:01.001Z'));
        const actions = await hooks.onPluginJob?.({
          ...externalCleanupJob,
          receivedAt: new Date(),
          runAt: new Date()
        });

        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleaned'
        }));
        expect(getEvent(db, eventId)?.groupLifecycleStatus).toBe('cleaned');
        expect(deleteMessage).toHaveBeenCalledWith('external-delivery-fence-poll');
        expect(getEventAnnouncementDeliveryClaim(
          db,
          eventId,
          'event_edit',
          'in-flight-edit'
        )).toMatchObject({ status: 'superseded' });
      } finally {
        vi.useRealTimers();
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('requeues scheduled cleanup at an in-flight announcement lease and completes after expiry', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cleanup-delivery-fence-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-14T00:00:00.000Z'));
        const db = eventsDatabase(registry);
        const eventId = 'evt-cleanup-delivery-fence';
        insertEvent(db, eventFixture({
          id: eventId,
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: undefined,
          subgroupTitle: undefined,
          cleanupAt: '2026-07-13T08:30:00.000Z',
          closedAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-11T00:30:00.000Z'
        }));
        expect(claimEventAnnouncementDelivery(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'event_edit',
          deliveryKey: 'scheduled-in-flight',
          chatId: 'announce@g.us',
          text: 'Edit in flight',
          idempotencyKey: 'event-edit:scheduled-in-flight',
          expectedEventUpdatedAt: '2026-07-11T00:30:00.000Z',
          claimedAt: '2026-07-14T00:00:00.000Z',
          leaseExpiresAt: '2026-07-14T00:02:00.000Z'
        })).toBe('claimed');
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true })),
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig: vi.fn().mockResolvedValue(undefined)
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const job = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 },
          runAt: new Date()
        } as const;

        const deferred = await hooks.onPluginJob?.(job);
        expect(deferred).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          runAt: new Date('2026-07-14T00:02:00.001Z'),
          payload: { eventId, attempt: 0 }
        }));
        expect(getEvent(db, eventId)?.groupLifecycleStatus).toBe('poll_closed');

        vi.setSystemTime(new Date('2026-07-14T00:02:00.001Z'));
        const completed = await hooks.onPluginJob?.({ ...job, receivedAt: new Date(), runAt: new Date() });
        expect(completed).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleaned'
        }));
        expect(getEvent(db, eventId)?.groupLifecycleStatus).toBe('cleaned');
        expect(getEventAnnouncementDeliveryClaim(
          db,
          eventId,
          'event_edit',
          'scheduled-in-flight'
        )).toMatchObject({ status: 'superseded' });
      } finally {
        vi.useRealTimers();
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('contains scheduled cleanup heartbeat database errors before terminal cleanup or deletion', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cleanup-heartbeat-error-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-14T00:00:00.000Z'));
        const db = eventsDatabase(registry);
        const eventId = 'evt-cleanup-heartbeat-error';
        insertEvent(db, eventFixture({
          id: eventId,
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'cleanup-heartbeat-error@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          closedAt: '2026-07-11T00:30:00.000Z',
          updatedAt: '2026-07-11T00:30:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'cleanup-heartbeat-error-poll'
        });
        let releaseDismantle!: () => void;
        let dismantleStarted!: () => void;
        const dismantleGate = new Promise<void>((resolve) => { releaseDismantle = resolve; });
        const started = new Promise<void>((resolve) => { dismantleStarted = resolve; });
        const dismantleManagedGroup = vi.fn(async () => {
          dismantleStarted();
          await dismantleGate;
          return successfulDismantleResult('cleanup-heartbeat-error@g.us');
        });
        const originalRun = db.run.bind(db);
        let rejectRenewals = false;
        vi.spyOn(db, 'run').mockImplementation(((sql: string, ...params: PluginDatabaseValue[]) => {
          if (rejectRenewals && sql.includes('UPDATE event_cleanup_claims')) {
            throw new Error('scheduled cleanup claim database unavailable');
          }
          return originalRun(sql, ...params);
        }) as typeof db.run);
        const deleteMessage = vi.fn().mockResolvedValue(undefined);
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true })),
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig: vi.fn().mockResolvedValue(undefined),
          dismantleManagedGroup,
          deleteMessage
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const cleanup = hooks.onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 },
          runAt: new Date()
        });
        await started;
        rejectRenewals = true;
        await vi.advanceTimersByTimeAsync(Math.floor(EVENT_CLEANUP_CLAIM_LEASE_MS / 3));
        releaseDismantle();

        await expect(cleanup).resolves.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleanup.failed',
          metadataJson: expect.objectContaining({
            reason: expect.stringContaining('scheduled cleanup claim database unavailable')
          })
        }));
        expect(getEvent(db, eventId)).toMatchObject({ groupLifecycleStatus: 'cleanup_failed' });
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(listEventAnnouncementMessages(db, eventId)[0]?.deletedAt).toBeUndefined();
      } finally {
        vi.useRealTimers();
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps a calendar-failed closed event monotonic through external subgroup dismantling', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-calendar-failure';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-calendar-failure',
          closeAt: '2026-07-10T00:30:00.000Z',
          cleanupAt: '2026-12-31T08:30:00.000Z'
        }));
        const invalidPluginDatabaseDir = path.join(rootDir, 'calendar-root-is-a-file');
        writeFileSync(invalidPluginDatabaseDir, 'not a directory', 'utf8');
        const createSubgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => ({
          created: request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
            ? testEventSubgroupCandidate('event-group@g.us', 'Bouldering in Sintra')
            : testManagedEventSubgroup(
                'event-group@g.us',
                'Bouldering in Sintra',
                request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD
                  ? {
                  'bob@c.us': {
                    statusCode: 200,
                    message: 'added',
                    isGroupCreator: false,
                    isInviteV4Sent: false
                  }
                    }
                  : {}
              ),
          ...(request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD
            ? { participantCount: 1 }
            : {})
        }));
        const services = {
          call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
            createSubgroupServiceCall(request) as Promise<Output>
        };
        const contextLogger = {
          warn: vi.fn(),
          error: vi.fn()
        };
        const context: PluginRuntimeContext = bindHostPluginJobs({
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: invalidPluginDatabaseDir
          } as never,
          logger: contextLogger as never,
          audit: { record: vi.fn().mockResolvedValue(undefined) },
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          services,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: new I18nService(),
          configFor: vi.fn().mockResolvedValue(parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })),
          enabledFor: vi.fn().mockResolvedValue(true),
          resolveIdentityAddress: async (wid: string) => identityAddressResolution(wid),
          pollVoteReadbackFor: vi.fn().mockResolvedValue({
            pollWaMsgId: 'poll-calendar-failure',
            coverage: 'complete',
            source: 'mock',
            completeThrough: new Date('2099-01-01T00:00:00.000Z'),
            votes: [pollVote('poll-calendar-failure', 'bob@c.us', "I'm going", 1, 'going')]
          }),
          communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
          ensureChatArchivePolicyForScope: vi.fn().mockResolvedValue({ scopeIds: ['scope-1'] })
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date('2026-07-10T00:30:00.000Z'),
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: new Date('2026-07-10T00:30:00.000Z')
        } as const;

        const closeActions = await hooks.onPluginJob?.(closeJob);

        expect(createSubgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us'
        });
        expect(getEvent(db, eventId)?.error).toBeUndefined();
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 }
        }));
        expect(closeActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.calendar.publication.failed'
        }));
        expect(closeActions).not.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.close.failed'
        }));
        expect(contextLogger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ eventId, scopeId: 'scope-1' }),
          'Event calendar publication failed after poll closure was persisted'
        );
        expect(db.all<{ action: string }>(
          'SELECT action FROM event_logs WHERE event_id = ? ORDER BY created_at ASC',
          eventId
        )).toContainEqual({ action: 'events.calendar.publication.failed' });

        await hooks.onGroupDismantled?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'event-group@g.us',
          managementMode: 'MANAGE',
          receivedAt: new Date('2026-07-10T01:00:00.000Z'),
          chatId: 'event-group@g.us',
          source: { kind: 'native_control', controlId: 'group.dismantle' },
          result: {
            chatId: 'event-group@g.us',
            alreadyAbsent: false,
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
          eventStatus: 'completed',
          groupLifecycleStatus: 'cleaned',
          subgroupChatId: 'event-group@g.us'
        });
        expect(getEvent(db, eventId)?.error).toBeUndefined();

        const cleanupActions = await hooks.onPluginJob?.({
          ...closeJob,
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 },
          runAt: new Date('2026-07-13T08:30:00.000Z')
        });
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.job.skipped'
        }));
        expect(cleanupActions).not.toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob'
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('checkpoints an exact atomic candidate failure and resumes that child without creating again', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-atomic-candidate-recovery-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const eventId = 'evt-atomic-candidate-recovery';
        const pollWaMsgId = 'poll-atomic-candidate-recovery';
        const childChatId = 'atomic-event@g.us';
        const subgroupTitle = 'Bouldering in Arrábida';
        const now = new Date();
        const startsAt = new Date(now.getTime() + 2 * 3_600_000);
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          groupTitle: subgroupTitle,
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 72 * 3_600_000).toISOString(),
          localDate: startsAt.toISOString().slice(0, 10)
        }));
        const candidate = testEventSubgroupCandidate(childChatId, subgroupTitle);
        const created = testManagedEventSubgroup(childChatId, subgroupTitle, {
          'bob@lid': {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false
          }
        });
        const candidateFailure = new ManagedCommunitySubgroupProvisioningError(
          'create_candidate',
          {
            scopeId: 'scope-1',
            parentCommunityWid: 'community@g.us',
            created: candidate,
            standaloneRegistered: true,
            attendeesReconciled: false,
            communityLinkConfirmed: false,
            linkedChildRegistered: false
          },
          new TransportCommunityLinkError(
            'link',
            'baileys',
            childChatId,
            'community@g.us',
            'not_attempted',
            [],
            new Error('Atomic parent relationship is not readable yet.'),
            'verify_only'
          )
        );
        let candidateAttempts = 0;
        let configureAttempts = 0;
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            candidateAttempts += 1;
            throw candidateFailure;
          }
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            expect(request.input).toMatchObject({ chatId: childChatId });
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
            configureAttempts += 1;
            expect(request.input).toMatchObject({ chatId: childChatId });
            expect(getEvent(db, eventId)).toMatchObject({
              eventStatus: 'failed',
              groupLifecycleStatus: 'none',
              subgroupChatId: childChatId,
              subgroupTitle
            });
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            expect(request.input).toMatchObject({ chatId: childChatId });
            return { created, participantCount: 1 };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: [pollVote(pollWaMsgId, 'bob@lid', "I'm going", 1, 'going')]
            }),
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue('community@g.us'),
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            resolveIdentityAddress: vi.fn().mockResolvedValue({
              originalWid: 'bob@lid',
              deliveryChatId: 'bob@lid',
              canonicalWid: '351100000002@c.us',
              mentionWid: '351100000002@c.us',
              addressBookWid: '351100000002@c.us',
              phoneWids: ['351100000002@c.us'],
              lidWids: ['bob@lid'],
              aliases: ['bob@lid', '351100000002@c.us'],
              dedupeKey: 'identity:bob',
              identityId: 'identity-bob'
            })
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        } as const;

        const failedActions = await hooks.onPluginJob?.(closeJob);
        const failedRecord = getEvent(db, eventId);
        const generation = failedRecord?.provisioningRecoveryGeneration;

        expect(generation).toBeTruthy();
        expect(failedRecord).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          subgroupChatId: childChatId,
          subgroupTitle,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(failedActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId: childChatId, generation, attempt: 2 }
        }));
        expect(candidateAttempts).toBe(1);

        const recoveryActions = await hooks.onPluginJob?.({
          ...closeJob,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId: childChatId, generation, attempt: 2 }
        });

        expect(recoveryActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_completed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: childChatId,
          subgroupTitle
        });
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(candidateAttempts).toBe(1);
        expect(configureAttempts).toBe(1);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('switches a pre-create retry to the exact child and does not reconfigure after the atomic link fence', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const eventId = 'evt-pre-create-recovery';
        const pollWaMsgId = 'poll-pre-create-recovery';
        const childChatId = 'sesimbra-event@g.us';
        const now = new Date();
        const startsAt = new Date(now.getTime() + 2 * 3_600_000);
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          groupTitle: 'Bouldering in Sesimbra',
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 72 * 3_600_000).toISOString(),
          localDate: startsAt.toISOString().slice(0, 10)
        }));
        const noChildFailure = new ManagedCommunitySubgroupPreCreateError({
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          title: 'Bouldering in Sesimbra',
          creatorIdentityId: 'identity-alice',
          providerId: 'baileys',
          certainty: 'not_created',
          details: {
            phase: 'group_create',
            title: 'Bouldering in Sesimbra',
            participantCount: 1,
            statusCode: 400,
            serverError: 'bad-request'
          }
        }, new Error('bad-request'));
        const created = testManagedEventSubgroup(
          childChatId,
          'Bouldering in Sesimbra',
          {
            'bob@lid': {
              statusCode: 200,
              isGroupCreator: false,
              isInviteV4Sent: false
            }
          }
        );
        const postCreateFailure = new ManagedCommunitySubgroupProvisioningError(
          'link_parent',
          {
            scopeId: 'scope-1',
            parentCommunityWid: 'community@g.us',
            created,
            standaloneRegistered: true,
            attendeesReconciled: true,
            communityLinkConfirmed: false,
            linkedChildRegistered: false
          },
          new TransportCommunityLinkError(
            'link',
            'baileys',
            childChatId,
            'community@g.us',
            'not_attempted',
            [],
            new Error('atomic parent readback timed out'),
            'verify_only'
          )
        );
        let candidateAttempts = 0;
        let completeAttempts = 0;
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            candidateAttempts += 1;
            if (candidateAttempts === 1) {
              throw noChildFailure;
            }
            return {
              created: testEventSubgroupCandidate(
                childChatId,
                'Bouldering in Sesimbra'
              )
            };
          }
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
            expect(request.input).toMatchObject({ chatId: childChatId });
            expect(getEvent(db, eventId)).toMatchObject({
              eventStatus: 'failed',
              groupLifecycleStatus: 'none',
              subgroupChatId: childChatId,
              subgroupTitle: created.title
            });
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            completeAttempts += 1;
            if (completeAttempts === 1) {
              throw postCreateFailure;
            }
            return { created, participantCount: 1 };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: [pollVote(pollWaMsgId, 'bob@lid', "I'm going", 1, 'going')]
            }),
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue('community@g.us'),
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            resolveIdentityAddress: vi.fn().mockResolvedValue({
              originalWid: 'bob@lid',
              deliveryChatId: 'bob@lid',
              canonicalWid: '351100000002@c.us',
              mentionWid: '351100000002@c.us',
              addressBookWid: '351100000002@c.us',
              phoneWids: ['351100000002@c.us'],
              lidWids: ['bob@lid'],
              aliases: ['bob@lid', '351100000002@c.us'],
              dedupeKey: 'identity:bob',
              identityId: 'identity-bob'
            })
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const closeJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        } as const;

        const failedActions = await hooks.onPluginJob?.(closeJob);
        const failedRecord = getEvent(db, eventId);
        const generation = failedRecord?.provisioningRecoveryGeneration;

        expect(generation).toBeTruthy();
        expect(failedRecord).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'included',
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(failedRecord?.subgroupChatId).toBeUndefined();
        expect(failedActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt: 2 }
        }));

        queueAdd.mockClear();
        const firstRecoveryActions = await hooks.onPluginJob?.({
          ...closeJob,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt: 2 }
        });

        expect(firstRecoveryActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_retry_scheduled',
          metadataJson: expect.objectContaining({ subgroupChatId: childChatId })
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: childChatId,
          subgroupTitle: created.title,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 3,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(readFileSync(path.join(
          rootDir,
          'profile-1',
          'official.community-events',
          'calendar-exports',
          'calendar',
          'scope-1',
          'events.ics'
        ), 'utf8')).toContain(
          `UID:${eventId}@official.community-events.whatsapp-bot-platform`
        );
        expect(firstRecoveryActions).not.toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup
        }));
        expect(firstRecoveryActions).not.toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.weatherForecast
        }));
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            jobName: EVENTS_JOBS.provisioningRecovery,
            payload: {
              eventId,
              subgroupChatId: childChatId,
              generation,
              attempt: 3
            }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(`${childChatId}:${generation}:3`)
        }));

        const secondRecoveryActions = await hooks.onPluginJob?.({
          ...closeJob,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId: childChatId, generation, attempt: 3 }
        });

        expect(secondRecoveryActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_completed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: childChatId
        });
        expect(serviceCall).toHaveBeenNthCalledWith(1, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
        }));
        expect(serviceCall).toHaveBeenNthCalledWith(2, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
        }));
        expect(serviceCall).toHaveBeenNthCalledWith(3, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          input: expect.objectContaining({ chatId: childChatId })
        }));
        expect(serviceCall).toHaveBeenNthCalledWith(4, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          input: expect.objectContaining({ chatId: childChatId })
        }));
        expect(serviceCall).toHaveBeenNthCalledWith(5, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({ chatId: childChatId })
        }));
        expect(serviceCall).toHaveBeenNthCalledWith(6, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          input: expect.objectContaining({ chatId: childChatId })
        }));
        expect(serviceCall).toHaveBeenNthCalledWith(7, expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({ chatId: childChatId })
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('defers repeated Baileys health outages without consuming the current creation attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-baileys-health-deferral-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const eventId = 'evt-baileys-health-deferral';
        const pollWaMsgId = 'poll-baileys-health-deferral';
        const generation = 'baileys-health-generation';
        const attempt = 5;
        const initialRunAt = new Date('2026-08-20T10:00:00.000Z');
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          cleanupAt: '2026-08-21T10:00:00.000Z',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt,
          provisioningRecoveryNextRunAt: initialRunAt.toISOString()
        }));
        upsertVote(db, eventId, pollVote(
          pollWaMsgId,
          'bob@lid',
          "I'm going",
          1,
          'going'
        ));
        const unavailable = new TransportProviderUnavailableError(
          'baileys',
          'Baileys feature provider is reconnecting.'
        );
        const transportFailure = new TransportCommunitySubgroupPreCreateError(
          'baileys',
          'community@g.us',
          'not_created',
          {
            phase: 'require_provider',
            title: 'Bouldering in Sintra',
            participantCount: 1
          },
          unavailable
        );
        const providerHealthFailure = new ManagedCommunitySubgroupPreCreateError({
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          title: 'Bouldering in Sintra',
          creatorIdentityId: 'identity-alice',
          providerId: 'baileys',
          certainty: 'not_created',
          details: transportFailure.details
        }, transportFailure);
        const childChatId = 'baileys-health-child@g.us';
        const created = testManagedEventSubgroup(childChatId, 'Bouldering in Sintra');
        let candidateAttempts = 0;
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
            candidateAttempts += 1;
            if (candidateAttempts <= 2) {
              throw providerHealthFailure;
            }
            return { created: testEventSubgroupCandidate(childChatId, created.title) };
          }
          if (
            request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD ||
            request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
          ) {
            return { created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            return { created, participantCount: 1 };
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue('community@g.us'),
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities())
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const job = (receivedAt: Date) => ({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt },
          runAt: receivedAt
        } as const);

        const firstActions = await hooks.onPluginJob!(job(initialRunAt));
        const firstDeferred = getEvent(db, eventId)!;
        expect(firstActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_retry_scheduled',
          metadataJson: expect.objectContaining({
            failedAttempt: attempt,
            attempt
          })
        }));
        expect(firstDeferred).toMatchObject({
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt,
          provisioningRecoveryNextRunAt: new Date(
            initialRunAt.getTime() + 60_000
          ).toISOString()
        });

        queueAdd.mockClear();
        await recoverEventProvisioningJobs(context, { now: initialRunAt });
        await recoverEventProvisioningJobs(context, { now: initialRunAt });
        const replayJobIds = queueAdd.mock.calls.map((call) => call[2]?.jobId);
        expect(replayJobIds).toHaveLength(2);
        expect(replayJobIds[0]).toBe(replayJobIds[1]);

        queueAdd.mockClear();
        const secondRunAt = new Date(firstDeferred.provisioningRecoveryNextRunAt!);
        vi.setSystemTime(secondRunAt);
        await hooks.onPluginJob!(job(secondRunAt));
        const secondDeferred = getEvent(db, eventId)!;
        expect(secondDeferred).toMatchObject({
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt,
          provisioningRecoveryNextRunAt: new Date(
            secondRunAt.getTime() + 60_000
          ).toISOString()
        });
        const secondDeferralJobId = queueAdd.mock.calls.find((call) =>
          call[1]?.payload?.jobName === EVENTS_JOBS.provisioningRecovery
        )?.[2]?.jobId;
        // Job ids are stored as given (DBOS); BullMQ needed them URL-encoded.
        expect(secondDeferralJobId).toContain(secondDeferred.provisioningRecoveryNextRunAt!);

        const recoveredAt = new Date(secondDeferred.provisioningRecoveryNextRunAt!);
        vi.setSystemTime(recoveredAt);
        const recoveredActions = await hooks.onPluginJob!(job(recoveredAt));
        expect(recoveredActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_completed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: childChatId
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryAttempt');
        expect(candidateAttempts).toBe(3);
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('explicitly bootstraps old no-child failures with an exact revision and idempotent cursor', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const eventId = 'evt-explicit-pre-create-bootstrap';
        const expectedUpdatedAt = '2026-08-08T23:00:01.449Z';
        const runAt = new Date('2026-08-09T12:00:00.000Z');
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-explicit-pre-create-bootstrap',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'historical untyped bad-request',
          cleanupAt: '2026-08-10T12:00:00.000Z',
          updatedAt: expectedUpdatedAt
        }));
        insertEvent(db, eventFixture({
          id: 'evt-explicit-pre-create-stale',
          pollWaMsgId: 'poll-explicit-pre-create-stale',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'historical untyped bad-request',
          cleanupAt: '2026-08-10T12:00:00.000Z',
          updatedAt: expectedUpdatedAt
        }));
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const auditRecord = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: { audit: { record: auditRecord } as never }
        });

        const first = await enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId,
          expectedUpdatedAt,
          now: runAt
        });
        const second = await enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId,
          expectedUpdatedAt,
          now: new Date('2026-08-09T13:00:00.000Z')
        });
        const stale = await enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId: 'evt-explicit-pre-create-stale',
          expectedUpdatedAt: '2026-08-08T23:00:01.448Z',
          now: runAt
        });

        expect(first).toMatchObject({
          status: 'enqueued',
          cursor: { attempt: 1, nextRunAt: runAt.toISOString() }
        });
        expect(second).toMatchObject({
          status: 'rejected',
          reason: expect.stringContaining('changed after revision')
        });
        expect(stale).toMatchObject({
          status: 'rejected',
          reason: expect.stringContaining('changed after revision')
        });
        expect(getEvent(db, 'evt-explicit-pre-create-stale')).not.toHaveProperty(
          'provisioningRecoveryGeneration'
        );
        const initialized = getEvent(db, eventId);
        expect(initialized).toMatchObject({
          provisioningRecoveryGeneration: first.status === 'enqueued'
            ? first.cursor.generation
            : undefined,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: runAt.toISOString()
        });
        const queueJobIds = queueAdd.mock.calls.map((call) => call[2]?.jobId);
        expect(queueJobIds).toHaveLength(1);
        expect(queueAdd).toHaveBeenNthCalledWith(1, 'plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            jobName: EVENTS_JOBS.provisioningRecovery,
            payload: {
              eventId,
              generation: first.status === 'enqueued' ? first.cursor.generation : undefined,
              attempt: 1
            }
          })
        }, expect.any(Object));
        expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
          action: 'official.community-events.provisioning.precreate_recovery_requested',
          scopeId: 'scope-1',
          targetJson: { eventId },
          metadataJson: expect.objectContaining({
            expectedUpdatedAt,
            status: 'enqueued',
            attempt: 1
          })
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('safely rearms an exact halted no-child record only while Baileys is ready', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-precreate-manual-rearm-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const expectedUpdatedAt = '2026-08-20T09:00:00.000Z';
        const requestedAt = new Date('2026-08-20T10:00:00.000Z');
        const db = eventsDatabase(registry);
        for (const id of [
          'evt-manual-rearm-ready',
          'evt-manual-rearm-stale',
          'evt-manual-rearm-unhealthy'
        ]) {
          insertEvent(db, eventFixture({
            id,
            pollWaMsgId: `poll-${id}`,
            eventStatus: 'failed',
            groupLifecycleStatus: 'none',
            calendarStatus: 'hidden',
            cleanupAt: '2026-08-21T10:00:00.000Z',
            updatedAt: expectedUpdatedAt,
            provisioningRecoveryGeneration: `old-${id}`,
            provisioningRecoveryAttempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS,
            provisioningRecoveryHaltedAt: expectedUpdatedAt,
            error: 'deterministic attempts exhausted'
          }));
        }
        const providerReady = vi.fn()
          .mockResolvedValueOnce(true)
          .mockResolvedValue(false);
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: { transportProviderReady: providerReady }
        });

        const rearmed = await enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId: 'evt-manual-rearm-ready',
          expectedUpdatedAt,
          now: requestedAt
        });
        const stale = await enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId: 'evt-manual-rearm-stale',
          expectedUpdatedAt: '2026-08-20T08:59:59.999Z',
          now: requestedAt
        });
        const unhealthy = await enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId: 'evt-manual-rearm-unhealthy',
          expectedUpdatedAt,
          now: requestedAt
        });

        expect(rearmed).toMatchObject({
          status: 'enqueued',
          cursor: { attempt: 1, nextRunAt: requestedAt.toISOString() }
        });
        expect(rearmed.status === 'enqueued' && rearmed.cursor.generation)
          .not.toBe('old-evt-manual-rearm-ready');
        expect(getEvent(db, 'evt-manual-rearm-ready')).toMatchObject({
          provisioningRecoveryGeneration: rearmed.status === 'enqueued'
            ? rearmed.cursor.generation
            : undefined,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: requestedAt.toISOString()
        });
        expect(getEvent(db, 'evt-manual-rearm-ready'))
          .not.toHaveProperty('provisioningRecoveryHaltedAt');
        expect(stale).toMatchObject({
          status: 'rejected',
          reason: expect.stringContaining('changed after revision')
        });
        expect(unhealthy).toMatchObject({
          status: 'rejected',
          reason: expect.stringContaining('Baileys feature provider is not ready')
        });
        expect(getEvent(db, 'evt-manual-rearm-stale')).toMatchObject({
          provisioningRecoveryGeneration: 'old-evt-manual-rearm-stale',
          provisioningRecoveryHaltedAt: expectedUpdatedAt
        });
        expect(getEvent(db, 'evt-manual-rearm-unhealthy')).toMatchObject({
          provisioningRecoveryGeneration: 'old-evt-manual-rearm-unhealthy',
          provisioningRecoveryHaltedAt: expectedUpdatedAt
        });
        expect(queueAdd).toHaveBeenCalledTimes(1);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('stops no-child retries when a later group-create result is uncertain', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const eventId = 'evt-pre-create-uncertain';
        const pollWaMsgId = 'poll-pre-create-uncertain';
        const generation = 'uncertain-generation';
        const cleanupAt = new Date(Date.now() + 86_400_000).toISOString();
        const recoveryRunAt = new Date(Date.now() - 86_400_000).toISOString();
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'definitive first rejection',
          cleanupAt,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: recoveryRunAt
        }));
        upsertVote(
          db,
          eventId,
          pollVote(pollWaMsgId, 'bob@lid', "I'm going", 1, 'going')
        );
        const unknownFailure = new ManagedCommunitySubgroupPreCreateError({
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          title: 'Bouldering in Sintra',
          creatorIdentityId: 'identity-alice',
          providerId: 'baileys',
          certainty: 'unknown',
          details: {
            phase: 'group_create',
            title: 'Bouldering in Sintra',
            participantCount: 1,
            serverError: 'Timed out waiting for group create response'
          }
        }, new Error('Timed out waiting for group create response'));
        const serviceCall = vi.fn().mockRejectedValue(unknownFailure);
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });

        const actions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt: 1 },
          runAt: new Date()
        });

        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_failed',
          metadataJson: expect.objectContaining({ eventId })
        }));
        expect(queueAdd).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: expect.stringContaining('Timed out waiting for group create response')
        });
        expect(getEvent(db, eventId)).toMatchObject({
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 1
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(await recoverEventProvisioningJobs(context)).toBe(0);
        expect(serviceCall).toHaveBeenCalledTimes(1);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('halts a deterministic no-child retry at the exact attempt cap and fences replay', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-precreate-attempt-cap-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-precreate-attempt-cap';
        const pollWaMsgId = 'poll-precreate-attempt-cap';
        const generation = 'generation-precreate-attempt-cap';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          cleanupAt: new Date(now.getTime() + 3_600_000).toISOString(),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS,
          provisioningRecoveryNextRunAt: new Date(now.getTime() - 1_000).toISOString()
        }));
        upsertVote(db, eventId, pollVote(
          pollWaMsgId,
          'bob@lid',
          "I'm going",
          1,
          'going'
        ));
        const definitiveFailure = new ManagedCommunitySubgroupPreCreateError({
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          title: 'Bouldering in Sintra',
          creatorIdentityId: 'identity-alice',
          providerId: 'baileys',
          certainty: 'not_created',
          details: {
            phase: 'group_create',
            title: 'Bouldering in Sintra',
            participantCount: 1,
            statusCode: 400,
            serverError: 'bad-request'
          }
        }, new Error('bad-request'));
        const serviceCall = vi.fn().mockRejectedValue(definitiveFailure);
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const sendText = vi.fn().mockResolvedValue({ messageId: 'terminal-notice' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            resolveStableIdentityById: vi.fn().mockResolvedValue(identityAddressResolution(
              'alice@c.us',
              ['alice@c.us', 'alice@lid'],
              'alice@lid',
              'Alice',
              'identity-alice'
            )),
            sendText
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const job = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: {
            eventId,
            generation,
            attempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS
          },
          runAt: now
        } as const;

        const actions = await hooks.onPluginJob!(job);

        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_failed'
        }));
        expect(queueAdd).not.toHaveBeenCalled();
        expect(serviceCall).toHaveBeenCalledTimes(1);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: expect.stringContaining(
            `reached the maximum of ${EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS} deterministic attempts`
          ),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(sendText).toHaveBeenCalledOnce();
        expect(sendText).toHaveBeenCalledWith(
          'alice@lid',
          expect.stringContaining('after all automatic attempts'),
          { idempotencyKey: `community-events:precreate-terminal:${eventId}` }
        );
        const failureLog = db.get<{ metadata_json: string }>(
          `SELECT metadata_json
             FROM event_logs
            WHERE event_id = ? AND action = 'events.provisioning.recovery_failed'
            ORDER BY created_at DESC
            LIMIT 1`,
          eventId
        );
        expect(JSON.parse(failureLog!.metadata_json)).toMatchObject({
          retryable: false,
          retryLimitReached: true,
          maxAttempts: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS
        });
        expect(haltClaimedEventPreCreateProvisioning(db, {
          eventId,
          scopeId: 'scope-1',
          generation,
          expectedAttempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS - 1,
          reason: 'stale CAS loser must not overwrite the terminal reason',
          haltedAt: new Date(now.getTime() + 1_000).toISOString()
        })).toBe(false);

        const replay = await hooks.onPluginJob!(job);

        expect(replay).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_skipped'
        }));
        expect(serviceCall).toHaveBeenCalledTimes(1);
        expect(queueAdd).not.toHaveBeenCalled();
        expect(sendText).toHaveBeenCalledOnce();
        expect(getEvent(db, eventId)?.error).toContain(
          `reached the maximum of ${EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS} deterministic attempts`
        );
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('halts persisted over-cap no-child cursors before any provider call or recovery enqueue', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-precreate-over-cap-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const attempt = EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS + 1;
        const generation = 'generation-precreate-over-cap';
        const eventId = 'evt-precreate-over-cap-job';
        const scanEventId = 'evt-precreate-over-cap-scan';
        const nextRunAt = new Date(now.getTime() - 1_000).toISOString();
        const db = eventsDatabase(registry);
        for (const id of [eventId, scanEventId]) {
          insertEvent(db, eventFixture({
            id,
            pollWaMsgId: `poll-${id}`,
            eventStatus: 'failed',
            groupLifecycleStatus: 'none',
            calendarStatus: 'hidden',
            cleanupAt: new Date(now.getTime() + 3_600_000).toISOString(),
            provisioningRecoveryGeneration: generation,
            provisioningRecoveryAttempt: attempt,
            provisioningRecoveryNextRunAt: nextRunAt
          }));
          upsertVote(db, id, pollVote(`poll-${id}`, 'bob@lid', "I'm going", 1, 'going'));
        }
        const serviceCall = vi.fn();
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: { call: serviceCall },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
          }
        });

        await expect(enqueueEventPreCreateProvisioningRecovery({
          context,
          scopeId: 'scope-1',
          eventId,
          expectedUpdatedAt: getEvent(db, eventId)!.updatedAt,
          now
        })).resolves.toMatchObject({
          status: 'rejected',
          reason: expect.stringContaining(`exhausted its ${EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS}`)
        });
        expect(queueAdd).not.toHaveBeenCalled();

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt },
          runAt: now
        });

        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.precreate_retry_limit_reached'
        }));
        expect(serviceCall).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt,
          error: expect.stringContaining(`maximum of ${EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS}`)
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');

        expect(await recoverEventProvisioningJobs(context, { now })).toBe(0);
        expect(queueAdd).not.toHaveBeenCalled();
        expect(serviceCall).not.toHaveBeenCalled();
        expect(getEvent(db, scanEventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt,
          error: expect.stringContaining(`maximum of ${EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS}`)
        });
        expect(getEvent(db, scanEventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('marks a capped deterministic retry missed when its next retry crosses cleanup', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-precreate-cap-cleanup-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-precreate-cap-cleanup';
        const pollWaMsgId = 'poll-precreate-cap-cleanup';
        const generation = 'generation-precreate-cap-cleanup';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          cleanupAt: new Date(now.getTime() + 10_000).toISOString(),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS,
          provisioningRecoveryNextRunAt: new Date(now.getTime() - 1_000).toISOString()
        }));
        upsertVote(db, eventId, pollVote(
          pollWaMsgId,
          'bob@lid',
          "I'm going",
          1,
          'going'
        ));
        const definitiveFailure = new ManagedCommunitySubgroupPreCreateError({
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          title: 'Bouldering in Sintra',
          creatorIdentityId: 'identity-alice',
          providerId: 'baileys',
          certainty: 'not_created',
          details: {
            phase: 'group_create',
            title: 'Bouldering in Sintra',
            participantCount: 1,
            statusCode: 400,
            serverError: 'bad-request'
          }
        }, new Error('bad-request'));
        const serviceCall = vi.fn().mockRejectedValue(definitiveFailure);
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const sendText = vi.fn().mockResolvedValue({ messageId: 'terminal-notice' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            resolveStableIdentityById: vi.fn().mockResolvedValue(identityAddressResolution(
              'alice@c.us',
              ['alice@c.us', 'alice@lid'],
              'alice@lid',
              'Alice',
              'identity-alice'
            )),
            sendText
          }
        });
        const job = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: {
            eventId,
            generation,
            attempt: EVENT_PROVISIONING_PRECREATE_MAX_ATTEMPTS
          },
          runAt: now
        } as const;

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob!(job);

        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_failed'
        }));
        expect(serviceCall).toHaveBeenCalledTimes(1);
        expect(queueAdd).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'missed',
          calendarStatus: 'hidden',
          error: 'Event subgroup creation retries reached the cleanup deadline.'
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryAttempt');
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(sendText).toHaveBeenCalledOnce();
        expect(sendText).toHaveBeenCalledWith(
          'alice@lid',
          expect.stringContaining('before the event cleanup deadline'),
          { idempotencyKey: `community-events:precreate-terminal:${eventId}` }
        );

        await createEventsHooks(context, { recoverJobs: false }).onPluginJob!(job);
        expect(serviceCall).toHaveBeenCalledTimes(1);
        expect(queueAdd).not.toHaveBeenCalled();
        expect(sendText).toHaveBeenCalledOnce();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('claims a scheduled no-child retry once across concurrent job delivery', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-precreate-claim-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-precreate-concurrent';
        const generation = 'concurrent-generation';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-precreate-concurrent',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          cleanupAt: new Date(now.getTime() + 86_400_000).toISOString(),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: now.toISOString()
        }));
        upsertVote(db, eventId, pollVote(
          'poll-precreate-concurrent',
          'bob@lid',
          "I'm going",
          1,
          'going'
        ));
        const unknownFailure = new ManagedCommunitySubgroupPreCreateError({
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          title: 'Bouldering in Sintra',
          creatorIdentityId: 'identity-alice',
          providerId: 'baileys',
          certainty: 'unknown',
          details: { phase: 'group_create', title: 'Bouldering in Sintra', participantCount: 1 }
        }, new Error('ambiguous provider outcome'));
        let startAttempt!: () => void;
        const started = new Promise<void>((resolve) => { startAttempt = resolve; });
        let rejectAttempt!: (reason: unknown) => void;
        const pending = new Promise<never>((_resolve, reject) => { rejectAttempt = reject; });
        const serviceCall = vi.fn((_request: PluginServiceCallInput) => {
          startAttempt();
          return pending;
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const job = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt: 1 },
          runAt: now
        } as const;

        const first = hooks.onPluginJob!(job);
        await started;
        const replay = await hooks.onPluginJob!(job);
        rejectAttempt(unknownFailure);
        const firstActions = await first;

        expect(serviceCall).toHaveBeenCalledTimes(1);
        expect(replay).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_skipped'
        }));
        expect(firstActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_failed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 1
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('configures a claimed child once, then creator-gates link retries without replaying settings', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-known-child-claim-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-known-child-claim';
        const pollWaMsgId = 'poll-known-child-claim';
        const subgroupChatId = 'known-child@g.us';
        const generation = 'known-child-generation';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          subgroupChatId,
          subgroupTitle: 'Known child',
          cleanupAt: new Date(now.getTime() + 86_400_000).toISOString(),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 4,
          provisioningRecoveryNextRunAt: now.toISOString()
        }));
        upsertVote(db, eventId, pollVote(
          pollWaMsgId,
          'bob@lid',
          "I'm going",
          1,
          'going'
        ));
        saveCreatedGroupParticipants(db, eventId, {
          [TEST_REQUIRED_CREATOR.participantWid]: {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, TEST_REQUIRED_CREATOR);
        const created = testManagedEventSubgroup(
          subgroupChatId,
          'Known child',
          {
            'bob@lid': {
              statusCode: 200,
              isGroupCreator: false,
              isInviteV4Sent: false
            }
          }
        );
        const provisioning = {
          scopeId: 'scope-1',
          parentCommunityWid: 'community@g.us',
          created,
          standaloneRegistered: true,
          attendeesReconciled: true,
          communityLinkConfirmed: false,
          linkedChildRegistered: false
        };
        const verifyOnlyFailure = new ManagedCommunitySubgroupProvisioningError(
          'link_parent',
          provisioning,
          new TransportCommunityLinkError(
            'link',
            'baileys',
            subgroupChatId,
            'community@g.us',
            'acknowledged',
            [],
            new Error('link readback remains incomplete'),
            'verify_only'
          )
        );
        const operatorRequiredFailure = new ManagedCommunitySubgroupProvisioningError(
          'link_parent',
          provisioning,
          new TransportCommunityLinkError(
            'link',
            'baileys',
            subgroupChatId,
            'community@g.us',
            'acknowledged',
            [],
            new Error('bounded link observation exhausted'),
            'operator_required'
          )
        );
        const mutationAllowedFailure = new ManagedCommunitySubgroupProvisioningError(
          'link_parent',
          provisioning,
          new TransportCommunityLinkError(
            'link',
            'baileys',
            subgroupChatId,
            'community@g.us',
            'not_attempted',
            [],
            new Error('stable negative readback permits a later mutation epoch'),
            'mutation_allowed'
          )
        );
        let startedFirst!: () => void;
        const firstStarted = new Promise<void>((resolve) => { startedFirst = resolve; });
        let rejectFirst!: (reason: unknown) => void;
        const firstPending = new Promise<never>((_resolve, reject) => { rejectFirst = reject; });
        let completeAttempts = 0;
        const serviceCall = vi.fn((request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            return Promise.resolve({ created });
          }
          if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
            return Promise.resolve({ created });
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            completeAttempts += 1;
            if (completeAttempts === 1) {
              startedFirst();
              return firstPending;
            }
            return completeAttempts === 2
              ? Promise.reject(mutationAllowedFailure)
              : Promise.reject(operatorRequiredFailure);
          }
          return Promise.reject(new Error(`Unexpected subgroup method ${request.method}.`));
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue(undefined),
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities())
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const firstJob = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId, generation, attempt: 4 },
          runAt: now
        } as const;

        const first = hooks.onPluginJob!(firstJob);
        await firstStarted;
        const replay = await hooks.onPluginJob!(firstJob);
        rejectFirst(verifyOnlyFailure);
        const firstActions = await first;

        expect(completeAttempts).toBe(1);
        expect(serviceCall).toHaveBeenCalledTimes(3);
        expect(replay).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_skipped'
        }));
        expect(firstActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_retry_scheduled',
          metadataJson: expect.objectContaining({ recoveryDisposition: 'verify_only' })
        }));
        const verificationRecord = getEvent(db, eventId)!;
        expect(verificationRecord).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 5,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(
          new Date(verificationRecord.provisioningRecoveryNextRunAt!).getTime() -
          new Date(verificationRecord.updatedAt).getTime()
        ).toBe(EVENT_PROVISIONING_LINK_VERIFY_ONLY_DELAY_MS);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            jobName: EVENTS_JOBS.provisioningRecovery,
            payload: {
              eventId,
              subgroupChatId,
              generation,
              attempt: 5
            }
          })
        }, expect.any(Object));

        queueAdd.mockClear();
        const mutationTransitionActions = await hooks.onPluginJob!({
          ...firstJob,
          payload: { eventId, subgroupChatId, generation, attempt: 5 }
        });

        expect(serviceCall).toHaveBeenCalledTimes(5);
        expect(mutationTransitionActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_retry_scheduled',
          metadataJson: expect.objectContaining({ recoveryDisposition: 'mutation_allowed' })
        }));
        const mutationRecord = getEvent(db, eventId)!;
        expect(mutationRecord).toMatchObject({
          subgroupChatId,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 6,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(
          new Date(mutationRecord.provisioningRecoveryNextRunAt!).getTime() -
          new Date(mutationRecord.updatedAt).getTime()
        ).toBe(EVENT_PROVISIONING_LINK_MUTATION_ALLOWED_DELAY_MS);

        queueAdd.mockClear();
        const finalActions = await hooks.onPluginJob!({
          ...firstJob,
          payload: { eventId, subgroupChatId, generation, attempt: 6 }
        });

        expect(serviceCall).toHaveBeenCalledTimes(7);
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(queueAdd.mock.calls.filter(([, queued]) =>
          (queued as { payload?: { jobName?: string } }).payload?.jobName === EVENTS_JOBS.provisioningRecovery
        )).toHaveLength(0);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', expect.objectContaining({
          payload: expect.objectContaining({
            jobName: EVENTS_JOBS.cleanup,
            payload: { eventId, attempt: 0 }
          })
        }), expect.any(Object));
        expect(finalActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_failed',
          metadataJson: expect.objectContaining({
            recoveryDisposition: 'operator_required',
            automaticRetryHalted: true,
            retryable: false
          })
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 6,
          provisioningRecoveryHaltedAt: expect.any(String),
          error: expect.stringContaining('bounded link observation exhausted')
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(await recoverEventProvisioningJobs(context)).toBe(0);
        expect(db.get<{ action: string }>(
          `SELECT action
             FROM event_logs
            WHERE event_id = ? AND action = 'events.provisioning.operator_required'`,
          eventId
        )).toEqual({ action: 'events.provisioning.operator_required' });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rearms an interrupted known-child claim after restart without rearming a durable halt', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-known-child-restart-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const scheduledAt = new Date(now.getTime() - 1_000).toISOString();
        const restartedAt = new Date(now.getTime() + 1_000);
        const generation = 'known-child-crash-generation';
        const subgroupChatId = 'known-child-crash@g.us';
        const interruptedEventId = 'evt-known-child-crash';
        const haltedEventId = 'evt-known-child-halted';
        const cursorlessPollClosedEventId = 'evt-known-child-poll-closed-cursorless';
        const db = eventsDatabase(registry);
        for (const eventId of [interruptedEventId, haltedEventId]) {
          insertEvent(db, eventFixture({
            id: eventId,
            pollWaMsgId: `poll-${eventId}`,
            eventStatus: 'failed',
            groupLifecycleStatus: 'none',
            calendarStatus: 'hidden',
            subgroupChatId,
            subgroupTitle: 'Known child',
            cleanupAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
            provisioningRecoveryGeneration: generation,
            provisioningRecoveryAttempt: 3,
            provisioningRecoveryNextRunAt: scheduledAt
          }));
        }
        insertEvent(db, eventFixture({
          id: cursorlessPollClosedEventId,
          pollWaMsgId: `poll-${cursorlessPollClosedEventId}`,
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'hidden',
          subgroupChatId: 'known-child-poll-closed@g.us',
          subgroupTitle: 'Known poll-closed child',
          cleanupAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000).toISOString()
        }));
        expect(claimScheduledKnownChildEventProvisioningAttempt(db, {
          eventId: interruptedEventId,
          scopeId: 'scope-1',
          subgroupChatId,
          generation,
          attempt: 3,
          expectedNextRunAt: scheduledAt,
          claimedAt: now.toISOString()
        })).toBe(true);
        expect(claimScheduledKnownChildEventProvisioningAttempt(db, {
          eventId: haltedEventId,
          scopeId: 'scope-1',
          subgroupChatId,
          generation,
          attempt: 3,
          expectedNextRunAt: scheduledAt,
          claimedAt: now.toISOString()
        })).toBe(true);
        db.run(
          `UPDATE event_records
              SET provisioning_recovery_halted_at = ?
            WHERE id = ?`,
          now.toISOString(),
          haltedEventId
        );

        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({ rootDir, registry, queueAdd });

        expect(await recoverEventProvisioningJobs(context, { now: restartedAt })).toBe(2);
        expect(getEvent(db, interruptedEventId)).toMatchObject({
          subgroupChatId,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 3,
          provisioningRecoveryNextRunAt: restartedAt.toISOString()
        });
        expect(getEvent(db, interruptedEventId)).not.toHaveProperty(
          'provisioningRecoveryHaltedAt'
        );
        expect(getEvent(db, haltedEventId)).toMatchObject({
          subgroupChatId,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 3,
          provisioningRecoveryHaltedAt: now.toISOString()
        });
        expect(getEvent(db, haltedEventId)).not.toHaveProperty(
          'provisioningRecoveryNextRunAt'
        );
        expect(getEvent(db, cursorlessPollClosedEventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'known-child-poll-closed@g.us',
          provisioningRecoveryGeneration: expect.any(String),
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: restartedAt.toISOString()
        });
        expect(queueAdd).toHaveBeenCalledTimes(5);
        expect(queueAdd.mock.calls.filter(([, queued]) =>
          (queued as { payload?: { jobName?: string } }).payload?.jobName === EVENTS_JOBS.provisioningRecovery
        )).toHaveLength(2);
        expect(queueAdd.mock.calls.filter(([, queued]) =>
          (queued as { payload?: { jobName?: string } }).payload?.jobName === EVENTS_JOBS.cleanup
        )).toHaveLength(3);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            jobName: EVENTS_JOBS.cleanup,
            payload: { eventId: haltedEventId, attempt: 0 }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(
            `${EVENTS_JOBS.cleanup}:${haltedEventId}:deadline:`
          )
        }));
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            jobName: EVENTS_JOBS.provisioningRecovery,
            payload: {
              eventId: interruptedEventId,
              subgroupChatId,
              generation,
              attempt: 3
            }
          })
        }, expect.any(Object));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('terminally misses an expired no-child retry without calling the provider', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-precreate-expired-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-precreate-expired';
        const generation = 'expired-generation';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-precreate-expired',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          cleanupAt: new Date(now.getTime() - 1_000).toISOString(),
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: new Date(now.getTime() - 2_000).toISOString()
        }));
        const serviceCall = vi.fn();
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
          }
        });
        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, generation, attempt: 1 },
          runAt: now
        });

        expect(serviceCall).not.toHaveBeenCalled();
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.precreate_missed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'missed',
          calendarStatus: 'hidden'
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not recreate a planned subgroup after an initial pre-create claim was interrupted', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-close-claim-replay-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const now = new Date();
        const eventId = 'evt-close-claimed';
        const db = eventsDatabase(registry);
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-close-claimed',
          closeAt: new Date(now.getTime() - 1_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 86_400_000).toISOString(),
          provisioningRecoveryGeneration: 'initial-claim',
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: undefined
        }));
        const serviceCall = vi.fn();
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall },
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId: 'poll-close-claimed',
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: [pollVote('poll-close-claimed', 'bob@lid', "I'm going", 1, 'going')]
            }),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid))
          }
        });
        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        });

        expect(serviceCall).not.toHaveBeenCalled();
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.precreate_skipped'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          provisioningRecoveryGeneration: 'initial-claim',
          provisioningRecoveryAttempt: 1
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          closedAt: '2026-07-11T00:30:00.000Z'
        }));
        insertEvent(db, eventFixture({
          id: 'evt-already-cleaned',
          pollWaMsgId: 'poll-already-cleaned',
          eventStatus: 'completed',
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

        const enqueued = await recoverEventCleanupJobs(bindHostPluginJobs({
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
        }));

        expect(enqueued).toBe(1);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.cleanup,
            unitId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'source@g.us',
            payload: { eventId: 'evt-pending-cleanup', attempt: 0 }
          })
        }, expect.objectContaining({
          jobId: `${EVENTS_JOBS.cleanup}:evt-pending-cleanup:startup:2026-07-13T08:30:00.000Z:2026-07-01T00:00:00.000Z`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers a failed event with a persisted subgroup and never marks its close retry missed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-12T00:00:01.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          id: 'evt-failed-provisioning',
          pollWaMsgId: 'poll-failed-provisioning',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          subgroupChatId: 'persisted-event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          localDate: '2026-07-11',
          closeAt: '2026-07-10T08:30:00.000Z',
          cleanupAt: '2026-07-13T08:30:00.000Z',
          error: 'linking failed after group creation'
        }));
        upsertVote(
          db,
          'evt-failed-provisioning',
          pollVote('poll-failed-provisioning', 'bob@c.us', "I'm going", 1, 'going')
        );
        saveCreatedGroupParticipants(db, 'evt-failed-provisioning', {
          [TEST_REQUIRED_CREATOR.participantWid]: {
            statusCode: 200,
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }
        }, TEST_REQUIRED_CREATOR);
        expect(getEvent(db, 'evt-failed-provisioning')).not.toHaveProperty(
          'provisioningRecoveryGeneration'
        );
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const serviceCall = vi.fn().mockResolvedValue({
          created: testManagedEventSubgroup(
            'persisted-event-group@g.us',
            'Bouldering in Sintra',
            {
              'bob@c.us': {
                statusCode: 200,
                isGroupCreator: false,
                isInviteV4Sent: false
              }
            }
          ),
          participantCount: 1
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue('community@g.us'),
            getGroupParticipants: vi.fn().mockResolvedValue([
              { wid: 'bob@c.us', isAdmin: false, isSuperAdmin: false }
            ]),
            registerManagedGroup: vi.fn().mockResolvedValue(undefined)
          }
        });

        const recovered = await recoverEventProvisioningJobs(context, {
          now: new Date('2026-07-12T00:00:00.000Z')
        });
        const initializedRecord = getEvent(db, 'evt-failed-provisioning');
        const recoveryGeneration = initializedRecord?.provisioningRecoveryGeneration;

        expect(recovered).toBe(1);
        expect(recoveryGeneration).toBeTruthy();
        expect(serviceCall).not.toHaveBeenCalled();
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.provisioningRecovery,
            payload: {
              eventId: 'evt-failed-provisioning',
              subgroupChatId: 'persisted-event-group@g.us',
              generation: recoveryGeneration,
              attempt: 1
            }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(
            `event.provisioningRecovery:scope-1:evt-failed-provisioning:persisted-event-group@g.us:${recoveryGeneration}:1`
          )
        }));
        expect(initializedRecord).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          subgroupChatId: 'persisted-event-group@g.us',
          provisioningRecoveryGeneration: recoveryGeneration,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: '2026-07-12T00:00:00.000Z'
        });

        const hooks = createEventsHooks(context, { recoverJobs: false });
        const recoveryActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date('2026-07-12T00:00:01.000Z'),
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: {
            eventId: 'evt-failed-provisioning',
            subgroupChatId: 'persisted-event-group@g.us',
            generation: recoveryGeneration,
            attempt: 1
          },
          runAt: new Date('2026-07-12T00:00:00.000Z')
        });

        expect(recoveryActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_completed'
        }));
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(getEvent(db, 'evt-failed-provisioning')).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'persisted-event-group@g.us'
        });
        expect(getEvent(db, 'evt-failed-provisioning')?.error).toBeUndefined();
        expect(getEvent(db, 'evt-failed-provisioning')).not.toHaveProperty(
          'provisioningRecoveryGeneration'
        );
        expect(await recoverEventProvisioningJobs(context, {
          now: new Date('2026-07-12T00:00:00.000Z')
        })).toBe(0);

        queueAdd.mockClear();
        const closeJobs = await recoverEventCloseJobs(context, {
          now: new Date('2026-07-12T00:00:00.000Z')
        });

        expect(closeJobs).toBe(0);
        expect(getEvent(db, 'evt-failed-provisioning')).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'persisted-event-group@g.us'
        });
        expect(queueAdd).not.toHaveBeenCalled();
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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

        const enqueued = await recoverEventCloseJobs(bindHostPluginJobs({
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
        }), { now: new Date('2026-07-09T00:00:00.000Z') });

        expect(enqueued).toBe(1);
        expect(getEvent(db, 'evt-open-poll')).toMatchObject({
          closeAt: '2026-07-10T08:30:00.000Z'
        });
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            unitId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'source@g.us',
            payload: expect.objectContaining({
              eventId: 'evt-open-poll',
              pollGeneration: 1,
              pollWaMsgId: 'poll-open'
            })
          })
        }, expect.objectContaining({
          jobId: `${EVENTS_JOBS.close}:evt-open-poll:startup:2026-07-10T08:30:00.000Z:2026-07-09T00:00:00.000Z`
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rearms only stranded close failures caused by retryable database outages', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-close-database-rearm-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const retryableEventId = 'evt-close-database-rearm';
        const terminalEventId = 'evt-close-permanent-failure';
        const failedAt = '2026-07-09T00:00:00.000Z';
        insertEvent(db, eventFixture({
          id: retryableEventId,
          pollWaMsgId: 'poll-close-database-rearm',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: "Invalid `prisma.chatProfile.findMany()` invocation: Can't reach database server at `postgres:5432`.",
          updatedAt: failedAt
        }));
        insertEvent(db, eventFixture({
          id: terminalEventId,
          pollWaMsgId: 'poll-close-permanent-failure',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'Event configuration is permanently invalid.',
          updatedAt: failedAt
        }));
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({ rootDir, registry, queueAdd });
        const recoveredAt = new Date('2026-07-09T01:00:00.000Z');

        const enqueued = await recoverEventCloseJobs(context, { now: recoveredAt });

        expect(enqueued).toBe(1);
        expect(getEvent(db, retryableEventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          updatedAt: recoveredAt.toISOString()
        });
        expect(getEvent(db, retryableEventId)?.error).toBeUndefined();
        expect(getEvent(db, terminalEventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'Event configuration is permanently invalid.',
          updatedAt: failedAt
        });
        expect(queueAdd).toHaveBeenCalledTimes(1);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            unitId: 'scope-1',
            payload: {
              eventId: retryableEventId,
              pollGeneration: 1,
              pollWaMsgId: 'poll-close-database-rearm'
            }
          })
        }, expect.any(Object));
        expect(db.all<{ action: string }>(
          'SELECT action FROM event_logs WHERE event_id = ? ORDER BY created_at ASC',
          retryableEventId
        )).toContainEqual({ action: 'events.close.infrastructure_failure_rearmed' });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rejects cancellation and structured edits while an exact pre-create claim is active', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-claimed-mutation-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-active-precreate-claim';
        const generation = 'generation-active-precreate-claim';
        const attempt = 7;
        const claimedAt = '2026-07-02T00:00:00.000Z';
        const initial = eventFixture({ id: eventId });
        insertEvent(db, initial);
        expect(claimInitialEventPreCreateProvisioningAttempt(db, {
          eventId,
          scopeId: initial.scopeId,
          expectedUpdatedAt: initial.updatedAt,
          generation,
          attempt,
          claimedAt
        })).toBe(true);
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: initial.scopeId,
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'claimed-poll-message',
          createdAt: initial.createdAt
        });
        const deleteMessage = vi.fn().mockResolvedValue(undefined);
        const dismantleManagedGroup = vi.fn().mockResolvedValue(undefined);
        const claimed = getEvent(db, eventId)!;

        await expect(cancelEventLifecycle({
          context: {
            ...adoptionContext({ rootDir, registry }),
            dismantleManagedGroup
          },
          runtime: eventsRuntime({ rootDir, registry }),
          db,
          event: claimed,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          deleteAnnouncementMessages: true,
          deleteMessage
        })).resolves.toEqual({
          status: 'not_cancellable',
          reason: 'event subgroup provisioning is in progress'
        });

        expect(updateEventStructuredData(db, {
          eventId: claimed.id,
          profileRevision: claimed.profileRevision,
          pollQuestion: 'Edited while claimed',
          pollOptions: claimed.pollOptions,
          responseClasses: claimed.responseClasses,
          answers: claimed.answers,
          ...(claimed.eventLocation ? { eventLocation: claimed.eventLocation } : {}),
          startsAt: claimed.startsAt,
          startsAtUtc: claimed.startsAtUtc ?? claimed.startsAt,
          timezone: claimed.timezone,
          localDate: claimed.localDate ?? claimed.answers.startDate ?? '2026-07-11',
          ...(claimed.localTime ? { localTime: claimed.localTime } : {}),
          ...(claimed.place ? { place: claimed.place } : {}),
          closeAt: claimed.closeAt,
          cleanupAt: claimed.cleanupAt,
          groupTitle: 'Edited while claimed',
          calendarDurationMinutes: claimed.calendarDurationMinutes,
          ...(claimed.calendarLocation ? { calendarLocation: claimed.calendarLocation } : {}),
          ...(claimed.calendarDescription ? { calendarDescription: claimed.calendarDescription } : {}),
          expectedUpdatedAt: claimed.updatedAt,
          updatedAt: '2026-07-02T00:00:01.000Z'
        })).toBe(false);

        expect(deleteMessage).not.toHaveBeenCalled();
        expect(dismantleManagedGroup).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          pollQuestion: initial.pollQuestion,
          groupTitle: initial.groupTitle,
          updatedAt: claimedAt,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt
        });
        expect(db.get<{
          generation: string | null;
          attempt: number | null;
          nextRunAt: string | null;
        }>(
          `SELECT provisioning_recovery_generation AS generation,
                  provisioning_recovery_attempt AS attempt,
                  provisioning_recovery_next_run_at AS nextRunAt
             FROM event_records
            WHERE id = ?`,
          eventId
        )).toEqual({ generation, attempt, nextRunAt: null });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers a bound planned pre-create claim after restart and closes without provisioning again', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-bound-claim-restart-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const now = new Date();
        const startsAt = new Date(now.getTime() + 24 * 3_600_000);
        const eventId = 'evt-bound-precreate-restart';
        const pollWaMsgId = 'poll-bound-precreate-restart';
        const subgroupChatId = 'bound-event-group@g.us';
        const attendeeWid = '351900000123@c.us';
        const generation = 'generation-bound-precreate-restart';
        const attempt = 3;
        const initial = eventFixture({
          id: eventId,
          pollWaMsgId,
          startsAt: startsAt.toISOString(),
          startsAtUtc: startsAt.toISOString(),
          localDate: startsAt.toISOString().slice(0, 10),
          closeAt: new Date(now.getTime() - 3_600_000).toISOString(),
          cleanupAt: new Date(now.getTime() + 72 * 3_600_000).toISOString()
        });
        insertEvent(db, initial);
        const claimedAt = new Date(now.getTime() - 2_000).toISOString();
        expect(claimInitialEventPreCreateProvisioningAttempt(db, {
          eventId,
          scopeId: initial.scopeId,
          expectedUpdatedAt: initial.updatedAt,
          generation,
          attempt,
          claimedAt
        })).toBe(true);
        const boundAt = new Date(now.getTime() - 1_000).toISOString();
        expect(bindClaimedInitialPlannedEventProvisioningChild(db, {
          eventId,
          scopeId: initial.scopeId,
          generation,
          expectedAttempt: attempt,
          subgroupChatId,
          subgroupTitle: initial.groupTitle,
          participants: {
            [TEST_REQUIRED_CREATOR.participantWid]: {
              statusCode: 200,
              isGroupCreator: false,
              isInviteV4Sent: false,
              requiredCreatorMembershipStatus: 'membership_confirmed'
            },
            [attendeeWid]: {
              statusCode: 200,
              isGroupCreator: false,
              isInviteV4Sent: false
            }
          },
          creator: TEST_REQUIRED_CREATOR,
          boundAt
        })).toBe(true);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          subgroupChatId,
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');

        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (
            request.method !== COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD &&
            request.method !== COMMUNITY_SUBGROUPS_CONFIGURE_METHOD &&
            request.method !== COMMUNITY_SUBGROUPS_COMPLETE_METHOD
          ) {
            throw new Error(`Unexpected subgroup method ${request.method}.`);
          }
          return {
            created: testManagedEventSubgroup(
              subgroupChatId,
              initial.groupTitle,
              {
                [attendeeWid]: {
                  statusCode: 200,
                  isGroupCreator: false,
                  isInviteV4Sent: false
                }
              }
            ),
            ...(request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD
              ? { participantCount: 1 }
              : {})
          };
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: {
              call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
                serviceCall(request) as Promise<Output>
            },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
            pollVoteReadbackFor: vi.fn().mockResolvedValue({
              pollWaMsgId,
              coverage: 'complete',
              source: 'mock',
              completeThrough: new Date('2099-01-01T00:00:00.000Z'),
              votes: [pollVote(pollWaMsgId, attendeeWid, "I'm going", 1, 'going')]
            }),
            getGroupParticipants: vi.fn().mockResolvedValue([
              { wid: attendeeWid, isAdmin: false, isSuperAdmin: false }
            ]),
            resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid))
          }
        });

        expect(await recoverEventCloseJobs(context, { now })).toBe(1);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            payload: expect.objectContaining({
              eventId,
              pollGeneration: 1,
              pollWaMsgId: 'poll-bound-precreate-restart'
            })
          })
        }, expect.objectContaining({
          jobId: `${EVENTS_JOBS.close}:${eventId}:resume:${subgroupChatId}`
        }));

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: initial.scopeId,
          groupId: initial.groupId,
          groupWid: initial.groupWid,
          receivedAt: now,
          jobName: EVENTS_JOBS.close,
          payload: { eventId },
          runAt: now
        });

        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.closed',
          metadataJson: expect.objectContaining({ eventId, subgroupChatId })
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryAttempt');
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(db.get<{
          generation: string | null;
          attempt: number | null;
          nextRunAt: string | null;
        }>(
          `SELECT provisioning_recovery_generation AS generation,
                  provisioning_recovery_attempt AS attempt,
                  provisioning_recovery_next_run_at AS nextRunAt
             FROM event_records
            WHERE id = ?`,
          eventId
        )).toEqual({ generation: null, attempt: null, nextRunAt: null });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('halts an interrupted no-child pre-create claim only during startup-before-worker recovery', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-interrupted-claim-startup-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-interrupted-precreate-startup';
        const generation = 'generation-interrupted-precreate-startup';
        const attempt = 4;
        const claimedAt = '2026-07-01T00:00:01.000Z';
        const recoveryAt = new Date('2026-07-02T00:00:00.000Z');
        const initial = eventFixture({
          id: eventId,
          startsAt: '2026-07-11T08:30:00.000Z',
          startsAtUtc: '2026-07-11T08:30:00.000Z',
          localDate: '2026-07-11',
          closeAt: '2026-07-10T08:30:00.000Z',
          cleanupAt: '2026-07-13T08:30:00.000Z'
        });
        insertEvent(db, initial);
        expect(claimInitialEventPreCreateProvisioningAttempt(db, {
          eventId,
          scopeId: initial.scopeId,
          expectedUpdatedAt: initial.updatedAt,
          generation,
          attempt,
          claimedAt
        })).toBe(true);
        const failedRetryEventId = 'evt-interrupted-failed-retry';
        const failedRetryGeneration = 'generation-interrupted-failed-retry';
        insertEvent(db, eventFixture({
          id: failedRetryEventId,
          pollWaMsgId: 'poll-interrupted-failed-retry',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          error: 'retry claimed before process exit',
          updatedAt: claimedAt,
          provisioningRecoveryGeneration: failedRetryGeneration,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: undefined
        }));
        const unplannedEventId = 'evt-interrupted-unplanned-create';
        const unplannedGeneration = 'generation-interrupted-unplanned-create';
        insertEvent(db, eventFixture({
          id: unplannedEventId,
          origin: 'unplanned',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          pollWaMsgId: undefined,
          pollQuestion: undefined,
          pollOptions: [],
          error: 'initial unplanned create claimed before process exit',
          updatedAt: claimedAt,
          provisioningRecoveryGeneration: unplannedGeneration,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: undefined
        }));
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const auditRecord = vi.fn().mockResolvedValue(undefined);
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: { audit: { record: auditRecord } }
        });
        const exactClaim = () => db.get<{
          eventStatus: string;
          groupLifecycleStatus: string;
          calendarStatus: string;
          generation: string | null;
          attempt: number | null;
          nextRunAt: string | null;
          haltedAt: string | null;
          updatedAt: string;
        }>(
          `SELECT event_status AS eventStatus,
                  group_lifecycle_status AS groupLifecycleStatus,
                  calendar_status AS calendarStatus,
                  provisioning_recovery_generation AS generation,
                  provisioning_recovery_attempt AS attempt,
                  provisioning_recovery_next_run_at AS nextRunAt,
                  provisioning_recovery_halted_at AS haltedAt,
                  updated_at AS updatedAt
             FROM event_records
            WHERE id = ?`,
          eventId
        );

        expect(await recoverEventCloseJobs(context, { now: recoveryAt })).toBe(0);
        expect(await recoverEventJobs(context, { now: recoveryAt })).toBe(1);
        expect(queueAdd).toHaveBeenCalledWith(
          'plugin.job',
          expect.objectContaining({
            payload: expect.objectContaining({
              jobName: EVENTS_JOBS.complete,
              payload: { eventId }
            })
          }),
          expect.any(Object)
        );
        queueAdd.mockClear();
        expect(auditRecord).not.toHaveBeenCalled();
        expect(exactClaim()).toEqual({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          generation,
          attempt,
          nextRunAt: null,
          haltedAt: null,
          updatedAt: claimedAt
        });

        expect(await recoverEventJobs(context, {
          now: recoveryAt,
          startupBeforeWorker: true
        })).toBe(0);
        expect(queueAdd).not.toHaveBeenCalled();
        expect(exactClaim()).toEqual({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'included',
          generation,
          attempt,
          nextRunAt: null,
          haltedAt: recoveryAt.toISOString(),
          updatedAt: recoveryAt.toISOString()
        });
        expect(getEvent(db, failedRetryEventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          provisioningRecoveryGeneration: failedRetryGeneration,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryHaltedAt: recoveryAt.toISOString(),
          error: expect.stringContaining('unknown outcome')
        });
        expect(getEvent(db, unplannedEventId)).toMatchObject({
          origin: 'unplanned',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          provisioningRecoveryGeneration: unplannedGeneration,
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryHaltedAt: recoveryAt.toISOString(),
          error: expect.stringContaining('unknown outcome')
        });
        expect(auditRecord).toHaveBeenCalledTimes(3);
        expect(markClaimedEventPreCreateProvisioningMissed(db, {
          eventId,
          scopeId: initial.scopeId,
          generation,
          expectedAttempt: attempt,
          expectedCleanupAt: initial.cleanupAt,
          reason: 'stale deadline worker',
          missedAt: new Date(recoveryAt.getTime() + 1_000).toISOString()
        })).toBe(false);
        expect(getEvent(db, eventId)).toMatchObject({
          groupLifecycleStatus: 'none',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: attempt,
          provisioningRecoveryHaltedAt: recoveryAt.toISOString()
        });
        expect(auditRecord).toHaveBeenCalledWith({
          scopeId: initial.scopeId,
          groupId: initial.groupId,
          action: 'official.community-events.provisioning.precreate_interrupted_at_startup',
          targetJson: { eventId },
          metadataJson: {
            expectedUpdatedAt: claimedAt,
            generation,
            attempt,
            status: 'halted_ambiguous',
            automaticRetry: false
          }
        });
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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

        const enqueued = await recoverEventCloseJobs(bindHostPluginJobs({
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
        }), { now: new Date('2026-07-10T12:00:00.000Z') });

        expect(enqueued).toBe(1);
        expect(getEvent(db, 'evt-due-open-poll')).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          closeAt: '2026-07-10T08:30:00.000Z'
        });
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            payload: expect.objectContaining({
              eventId: 'evt-due-open-poll',
              pollGeneration: 1,
              pollWaMsgId: 'poll-due'
            })
          })
        }, expect.not.objectContaining({
          delay: expect.any(Number)
        }));
        expect(queueAdd.mock.calls[0]?.[2]).toMatchObject({
          jobId: `${EVENTS_JOBS.close}:evt-due-open-poll:startup-due:2026-07-10T08:30:00.000Z:2026-07-01T00:00:00.000Z`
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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

        const enqueued = await recoverEventCloseJobs(bindHostPluginJobs({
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
        }), { now: new Date('2026-07-12T00:00:00.000Z') });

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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const pollVoteReadbackFor = vi.fn().mockResolvedValue({
          pollWaMsgId: 'poll-adopt',
          coverage: 'complete',
          source: 'mock',
          completeThrough: new Date('2099-01-01T00:00:00.000Z'),
          votes: [pollVote('poll-adopt', 'bob@c.us', "I'm going ✅", 1, 'going')]
        });
        const botCapabilitiesFor = vi.fn().mockResolvedValue(groupCapabilities());
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const resolveStableIdentityById = vi.fn(async (identityId: string) =>
          identityAddressResolution(
            '100000000000001:12@lid',
            ['100000000000001@lid', '351920123456@c.us'],
            '100000000000001@lid',
            'Operator',
            identityId
          )
        );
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
            pollVoteReadbackFor,
            botCapabilitiesFor,
            enqueuePluginJob,
            resolveStableIdentityById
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
            actorIdentityId: 'identity-operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(result.snapshotVoteCount).toBe(1);
        expect(result.event).toMatchObject({
          origin: 'adopted_poll',
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_open',
          calendarStatus: 'included',
          actorIdentityId: 'identity-operator',
          actorWid: '351920123456@c.us',
          actorLabel: 'Operator',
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
        expect(pollVoteReadbackFor).toHaveBeenCalledWith('poll-adopt');
        expect(resolveStableIdentityById).toHaveBeenCalledWith('identity-operator');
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

  it('keeps poll adoption durable when its initial calendar export fails', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const pollVoteReadbackFor = vi.fn().mockResolvedValue({
          pollWaMsgId: 'poll-adopt',
          coverage: 'complete',
          source: 'mock',
          completeThrough: new Date('2099-01-01T00:00:00.000Z'),
          votes: [pollVote('poll-adopt', 'bob@c.us', "I'm going ✅", 1, 'going')]
        });
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const blockedCalendarDirectory = path.join(
          rootDir,
          'profile-1',
          'official.community-events',
          'calendar-exports',
          'blocked-calendar'
        );
        mkdirSync(path.dirname(blockedCalendarDirectory), { recursive: true });
        writeFileSync(blockedCalendarDirectory, 'not a directory', 'utf8');

        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            config: {
              ...baseConfig,
              calendars: [{
                ...baseConfig.calendars[0]!,
                directory: 'blocked-calendar'
              }],
              eventProfiles: [{
                ...baseConfig.eventProfiles[0]!,
                announcementGroupWid: 'announce@g.us'
              }]
            },
            pollVoteReadbackFor,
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
            actorIdentityId: 'identity-operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(getEventByPoll(db, 'poll-adopt')).toMatchObject({
          id: result.event.id,
          origin: 'adopted_poll',
          calendarId: 'events',
          calendarOwnershipStatus: 'assigned'
        });
        const failureLog = db.get<{ metadata_json: string }>(
          `SELECT metadata_json
             FROM event_logs
            WHERE event_id = ? AND action = ?`,
          result.event.id,
          'events.adopted.calendar_failed'
        );
        expect(JSON.parse(failureLog?.metadata_json ?? '{}')).toMatchObject({
          reason: expect.stringMatching(/ENOTDIR|not a directory/i)
        });
        expect(pollVoteReadbackFor).toHaveBeenCalledWith('poll-adopt');
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.close,
          scopeId: 'scope-1',
          payload: { eventId: result.event.id }
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not publish an intentionally calendar-less adopted event', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('calendar publisher must not be called')
    );
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const profile = baseConfig.eventProfiles[0]!;
        const pollVoteReadbackFor = vi.fn().mockResolvedValue({
          pollWaMsgId: 'poll-no-calendar',
          coverage: 'complete',
          source: 'mock',
          completeThrough: new Date('2099-01-01T00:00:00.000Z'),
          votes: [pollVote('poll-no-calendar', 'bob@c.us', "I'm going ✅", 1, 'going')]
        });
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            config: {
              ...baseConfig,
              calendars: baseConfig.calendars.map((calendar) => ({
                ...calendar,
                publication: {
                  ...calendar.publication,
                  enabled: true,
                  endpointUrl: 'https://calendar.example/publish'
                }
              })),
              eventProfiles: [{
                ...profile,
                announcementGroupWid: 'announce@g.us',
                calendar: {
                  ...profile.calendar,
                  calendarId: ''
                }
              }]
            },
            pollVoteReadbackFor,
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
            pollWaMsgId: 'poll-no-calendar',
            actorIdentityId: 'identity-operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(result.event).toMatchObject({
          calendarId: null,
          calendarOwnershipStatus: 'none'
        });
        expect(getEvent(db, result.event.id)).toMatchObject({
          calendarId: null,
          calendarOwnershipStatus: 'none'
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(db.get(
          `SELECT scope_id
             FROM event_calendar_publication_status
            WHERE scope_id = ?`,
          'scope-1'
        )).toBeUndefined();
        const calendarPath = path.join(
          rootDir,
          'profile-1',
          'official.community-events',
          'calendar-exports',
          'calendar',
          'scope-1',
          'events.ics'
        );
        expect(existsSync(calendarPath)).toBe(false);
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.close,
          scopeId: 'scope-1',
          payload: { eventId: result.event.id }
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      fetchMock.mockRestore();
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const pollVoteReadbackFor = vi.fn().mockResolvedValue({
          pollWaMsgId: 'unused',
          coverage: 'complete',
          source: 'mock',
          completeThrough: new Date('2099-01-01T00:00:00.000Z'),
          votes: []
        });
        const registerManagedGroup = vi.fn().mockResolvedValue(undefined);
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            pollVoteReadbackFor,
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
            actorIdentityId: 'identity-operator'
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
          displayName: 'Bouldering in Sintra'
        });
        expect(pollVoteReadbackFor).not.toHaveBeenCalled();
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

  it('preserves a resolved location and schedules weather when adopting an event group', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const baseConfig = parseEventsConfig({});
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const eventLocation = {
          source: 'question' as const,
          displayLabel: 'Sintra',
          resolvedLabel: 'Sintra, Lisbon, Portugal',
          latitude: 38.8029,
          longitude: -9.3817,
          timezone: 'Europe/Lisbon',
          query: 'Sintra',
          provider: 'nominatim',
          providerRef: 'relation:5400847'
        };
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            enqueuePluginJob,
            config: {
              ...baseConfig,
              eventProfiles: [{
                ...baseConfig.eventProfiles[0]!,
                weather: {
                  ...baseConfig.eventProfiles[0]!.weather,
                  enabled: true,
                  sendOnPollClose: true
                }
              }]
            },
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
            eventLocation,
            actorIdentityId: 'identity-operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(result.event.eventLocation).toEqual(eventLocation);
        expect(getEvent(eventsDatabase(registry), result.event.id)?.eventLocation).toEqual(eventLocation);
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.weatherForecast,
          scopeId: 'scope-1',
          payload: expect.objectContaining({ eventId: result.event.id })
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('sends the configured event group hint after adopting an existing event group', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const baseConfig = parseEventsConfig({});
        const baseProfile = baseConfig.eventProfiles[0]!;
        const getGroupInviteCode = vi.fn().mockResolvedValue('adopted-invite-code');
        const activeTransport = {
          sendText: vi.fn().mockResolvedValue({ messageId: 'announcement-1' })
        };
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            config: {
              ...baseConfig,
              eventProfiles: [{
                ...baseProfile,
                announcementGroupWid: 'announce@g.us',
                eventGroupHint: {
                  ...baseProfile.eventGroupHint,
                  sendForAdoptedEvents: true
                }
              }]
            },
            getGroupInviteCode,
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities())
          }),
          activeTransport,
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
            actorIdentityId: 'identity-operator'
          }
        });

        expect(result.status).toBe('adopted');
        if (result.status !== 'adopted') {
          throw new Error(result.reason);
        }
        expect(getGroupInviteCode).toHaveBeenCalledWith('event-group@g.us');
        expect(activeTransport.sendText).toHaveBeenCalledWith(
          'announce@g.us',
          expect.stringContaining('https://chat.whatsapp.com/adopted-invite-code'),
          { idempotencyKey: `community-events:event_group_hint:${result.event.id}:initial` }
        );
        expect(activeTransport.sendText).toHaveBeenCalledWith(
          'announce@g.us',
          expect.stringContaining('Bouldering in Sintra'),
          { idempotencyKey: `community-events:event_group_hint:${result.event.id}:initial` }
        );
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps adopted hints uncertain while calendar hints retry through transport idempotency', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const baseProfile = baseConfig.eventProfiles[0]!;
        const baseCalendar = baseConfig.calendars[0]!;
        const profile = {
          ...baseProfile,
          announcementGroupWid: 'announce@g.us',
          eventGroupHint: {
            ...baseProfile.eventGroupHint,
            sendForAdoptedEvents: true
          },
          calendar: {
            ...baseProfile.calendar,
            hint: {
              ...baseProfile.calendar.hint,
              enabled: true,
              template: 'Subscribe to {calendarDisplayName}: {calendarSubscriptionUrl}'
            }
          }
        };
        const config = {
          ...baseConfig,
          calendars: [{
            ...baseCalendar,
            subscriptionToken: 'calendar-token',
            publication: {
              ...baseCalendar.publication,
              enabled: true,
              endpointUrl: 'https://calendar.example/publish'
            }
          }],
          eventProfiles: [profile]
        };
        const event = eventFixture({
          id: 'evt-no-provider-message-id',
          origin: 'adopted_group',
          groupLifecycleStatus: 'poll_closed',
          announcementGroupWid: 'announce@g.us',
          pollWaMsgId: undefined,
          pollQuestion: undefined,
          pollOptions: [],
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra'
        });
        insertEvent(db, event);
        const context = adoptionContext({
          rootDir,
          registry,
          config,
          getGroupInviteCode: vi.fn().mockResolvedValue('invite-code')
        });
        const activeTransport = {
          sendText: vi.fn().mockResolvedValue({})
        };

        const groupHintInput = {
          context,
          db,
          activeTransport,
          event,
          profile,
          announcementGroupWid: 'announce@g.us',
          locale: 'en',
          creatorDisplayName: 'Alice'
        };
        const calendarHintInput = {
          context,
          runtime: eventsRuntime({ rootDir, registry, config }),
          activeTransport,
          trigger: 'unplanned_recovery' as const,
          scopeId: event.scopeId,
          announcementGroupWid: 'announce@g.us',
          event,
          profile,
          calendars: config.calendars,
          timezone: event.timezone,
          locale: 'en',
          creatorDisplayName: 'Alice',
          subgroupChatId: 'event-group@g.us'
        };

        await expect(sendAdoptedEventGroupHint(groupHintInput)).resolves.not.toBe('sent');
        await expect(sendEventCalendarHint(calendarHintInput)).resolves.not.toBe('sent');
        expect(listEventAnnouncementMessages(db, event.id)).toEqual([]);
        expect(getEventAnnouncementDeliveryClaim(db, event.id, 'event_group_hint', 'initial')).toMatchObject({
          status: 'uncertain'
        });
        expect(getEventAnnouncementDeliveryClaim(db, event.id, 'calendar_hint', 'initial')).toMatchObject({
          status: 'uncertain'
        });

        await expect(sendAdoptedEventGroupHint(groupHintInput)).resolves.toBe('already_claimed');
        await expect(sendEventCalendarHint(calendarHintInput)).resolves.toBe('failed');
        expect(listEventAnnouncementMessages(db, event.id)).toEqual([]);
        expect(activeTransport.sendText).toHaveBeenCalledTimes(3);
        expect(activeTransport.sendText).toHaveBeenLastCalledWith(
          'announce@g.us',
          expect.stringContaining('Subscribe to'),
          { requiredProviderId: 'whatsmeow', idempotencyKey: `community-events:calendar_hint:${event.id}:initial` }
        );
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('completes unplanned non-calendar effects while migrated calendar ownership awaits repair', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unresolved-unplanned-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const now = new Date('2026-08-07T08:00:00.000Z');
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = baseConfig.eventProfiles[0]!;
        const profile = {
          ...baseProfile,
          eventGroupHint: {
            ...baseProfile.eventGroupHint,
            sendForUnplannedEvents: true
          },
          calendar: {
            ...baseProfile.calendar,
            hint: {
              ...baseProfile.calendar.hint,
              enabled: false
            }
          },
          weather: {
            ...baseProfile.weather,
            enabled: true,
            sendOnPollClose: true
          }
        };
        const config = parseEventsConfig({
          ...baseConfig,
          eventProfiles: [profile]
        });
        const location = eventFixture().eventLocation;
        const initialEvent = pendingUnplannedEvent(db, {
          id: 'evt-unresolved-calendar-unplanned',
          startsAt: '2026-08-08T09:00:00.000Z',
          startsAtUtc: '2026-08-08T09:00:00.000Z',
          localDate: '2026-08-08',
          closeAt: '2026-08-07T08:00:00.000Z',
          cleanupAt: '2026-08-10T09:00:00.000Z',
          ...(location ? { eventLocation: location } : {})
        });
        simulateMigratedUnresolvedCalendarOwnership(db, initialEvent.id);
        const event = getEvent(db, initialEvent.id)!;
        const context = adoptionContext({
          rootDir,
          registry,
          config,
          getGroupInviteCode: vi.fn().mockResolvedValue('unplanned-invite')
        });
        const runtime = eventsRuntime({ rootDir, registry, config });
        const activeTransport = {
          sendText: vi.fn().mockResolvedValue({ messageId: 'unplanned-group-hint' })
        };

        await expect(attemptUnplannedEventFinalization({
          context,
          runtime,
          activeTransport,
          event,
          profile,
          config,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          trigger: 'unplanned_recovery',
          now
        })).resolves.toMatchObject({ status: 'retry_scheduled' });

        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({
          status: 'pending',
          attempt: 2
        });
        expect(runtime.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cleanup,
          scopeId: event.scopeId,
          payload: { eventId: event.id, attempt: 0 }
        }));
        expect(runtime.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.weatherForecast,
          scopeId: event.scopeId,
          payload: expect.objectContaining({ eventId: event.id })
        }));
        expect(activeTransport.sendText).toHaveBeenCalledWith(
          'announce@g.us',
          expect.stringContaining('https://chat.whatsapp.com/unplanned-invite'),
          { idempotencyKey: `community-events:event_group_hint:${event.id}:initial` }
        );
        expect(getEvent(db, event.id)).toMatchObject({
          calendarId: null,
          calendarOwnershipStatus: 'unresolved'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not advertise a scoped calendar while any event ownership remains unresolved', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unresolved-calendar-hint-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const base = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = base.eventProfiles[0]!;
        const profile = {
          ...baseProfile,
          calendar: {
            ...baseProfile.calendar,
            hint: {
              ...baseProfile.calendar.hint,
              enabled: true,
              template: 'Subscribe: {calendarSubscriptionUrl}'
            }
          }
        };
        const config = {
          ...base,
          calendars: [{ ...base.calendars[0]!, subscriptionToken: 'calendar-token' }],
          eventProfiles: [profile]
        };
        const event = eventFixture({
          id: 'evt-calendar-hint-assigned',
          pollWaMsgId: 'poll-calendar-hint-assigned'
        });
        const unresolved = eventFixture({
          id: 'evt-calendar-hint-unresolved',
          pollWaMsgId: 'poll-calendar-hint-unresolved'
        });
        insertEvent(db, event);
        insertEvent(db, unresolved);
        simulateMigratedUnresolvedCalendarOwnership(db, unresolved.id);
        const activeTransport = {
          sendText: vi.fn().mockResolvedValue({ messageId: 'stale-calendar-hint' })
        };

        await expect(sendEventCalendarHint({
          context: adoptionContext({ rootDir, registry, config }),
          runtime: eventsRuntime({ rootDir, registry, config }),
          activeTransport,
          trigger: 'poll_published',
          scopeId: event.scopeId,
          announcementGroupWid: event.announcementGroupWid!,
          event,
          profile,
          calendars: config.calendars,
          timezone: event.timezone,
          locale: 'en',
          creatorDisplayName: event.actorLabel
        })).resolves.toBe('failed');
        expect(activeTransport.sendText).not.toHaveBeenCalled();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('notifies the recovered event creator once while unrelated calendar publication retries', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-recovery-notice-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const base = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseCalendar = base.calendars[0]!;
        const config = parseEventsConfig({
          ...base,
          calendars: [{
            ...baseCalendar,
            publication: {
              ...baseCalendar.publication,
              enabled: true,
              endpointUrl: 'https://calendar.example/publish'
            }
          }]
        });
        const profile = config.eventProfiles[0]!;
        const event = pendingUnplannedEvent(db, { id: 'evt-recovery-notice-calendar-pending' });
        const context = adoptionContext({ rootDir, registry, config });
        const configuredRuntime = eventsRuntime({ rootDir, registry, config });
        const runtime = {
          ...configuredRuntime,
          config: {
            ...configuredRuntime.config,
            piwigoCalendarPublicationSecret: ''
          }
        };
        const activeTransport = {
          sendText: vi.fn().mockResolvedValue({ messageId: 'recovery-notice' })
        };
        const firstNow = new Date('2026-08-06T20:01:00.000Z');

        await expect(attemptUnplannedEventFinalization({
          context,
          runtime,
          activeTransport,
          event,
          profile,
          config,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          trigger: 'unplanned_recovery',
          notifyRecoveryCreator: true,
          now: firstNow
        })).resolves.toMatchObject({ status: 'retry_scheduled' });

        expect(activeTransport.sendText).toHaveBeenCalledWith(
          'operator@c.us',
          expect.stringContaining(event.groupTitle),
          { idempotencyKey: `community-events:unplanned-provisioning-recovered:${event.id}` }
        );
        expect(db.all(
          `SELECT action FROM event_logs
            WHERE event_id = ?
              AND action = 'events.unplanned.recovery_creator_notified'`,
          event.id
        )).toHaveLength(1);
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({
          status: 'pending',
          attempt: 2,
          lastError: expect.stringContaining('PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE is not configured')
        });

        const retry = getUnplannedEventFinalization(db, event.id)!;
        await expect(attemptUnplannedEventFinalization({
          context,
          runtime,
          activeTransport,
          event,
          profile,
          config,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          trigger: 'unplanned_recovery',
          notifyRecoveryCreator: true,
          expected: retry,
          now: new Date('2026-08-06T20:02:00.000Z')
        })).resolves.toMatchObject({ status: 'retry_scheduled' });

        expect(activeTransport.sendText).toHaveBeenCalledOnce();
        expect(db.all(
          `SELECT action FROM event_logs
            WHERE event_id = ?
              AND action = 'events.unplanned.recovery_creator_notified'`,
          event.id
        )).toHaveLength(1);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps finalization pending behind an active calendar-hint lease and completes after reacquisition', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const base = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseProfile = base.eventProfiles[0]!;
        const profile = {
          ...baseProfile,
          eventGroupHint: { ...baseProfile.eventGroupHint, sendForUnplannedEvents: false },
          calendar: {
            ...baseProfile.calendar,
            hint: {
              ...baseProfile.calendar.hint,
              enabled: true,
              template: 'Subscribe: {calendarSubscriptionUrl}'
            }
          }
        };
        const config = {
          ...base,
          calendars: [{ ...base.calendars[0]!, subscriptionToken: 'calendar-token' }],
          eventProfiles: [profile]
        };
        const event = pendingUnplannedEvent(db);
        const context = adoptionContext({ rootDir, registry, config });
        const runtime = eventsRuntime({ rootDir, registry, config });
        let releaseSend!: () => void;
        let markSendStarted!: () => void;
        const sendStarted = new Promise<void>((resolve) => { markSendStarted = resolve; });
        const sendReleased = new Promise<void>((resolve) => { releaseSend = resolve; });
        const activeTransport = {
          sendText: vi.fn(async () => {
            markSendStarted();
            await sendReleased;
            return { messageId: 'calendar-hint-message' };
          })
        };
        const hint = sendEventCalendarHint({
          context,
          runtime,
          activeTransport,
          trigger: 'unplanned_recovery',
          scopeId: event.scopeId,
          announcementGroupWid: event.announcementGroupWid!,
          event,
          profile,
          calendars: config.calendars,
          timezone: event.timezone,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          subgroupChatId: event.subgroupChatId
        });
        await sendStarted;

        await expect(attemptUnplannedEventFinalization({
          context,
          runtime,
          activeTransport,
          event,
          profile,
          config,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          trigger: 'unplanned_recovery',
          now: new Date('2026-08-06T20:01:00.000Z')
        })).resolves.toMatchObject({ status: 'retry_scheduled' });
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({
          status: 'pending',
          attempt: 2
        });
        expect(activeTransport.sendText).toHaveBeenCalledOnce();

        releaseSend();
        await expect(hint).resolves.toBe('sent');
        const retry = getUnplannedEventFinalization(db, event.id)!;
        await expect(attemptUnplannedEventFinalization({
          context,
          runtime,
          activeTransport,
          event,
          profile,
          config,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          trigger: 'unplanned_recovery',
          expected: retry,
          now: new Date('2026-08-06T20:02:00.000Z')
        })).resolves.toMatchObject({ status: 'completed' });
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({ status: 'completed' });
        expect(activeTransport.sendText).toHaveBeenCalledOnce();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['edit', `UPDATE event_records SET group_title = 'Edited title', updated_at = ? WHERE id = ?`],
    ['cancellation', `UPDATE event_records SET event_status = 'cancelled', calendar_status = 'cancelled', updated_at = ? WHERE id = ?`]
  ])('fences stale creation effects after concurrent event %s', async (_kind, mutationSql) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const baseCalendar = baseConfig.calendars[0]!;
        const config = _kind === 'cancellation'
          ? {
              ...baseConfig,
              calendars: [{
                ...baseCalendar,
                publication: {
                  ...baseCalendar.publication,
                  enabled: true,
                  endpointUrl: 'https://calendar.example/publish'
                }
              }]
            }
          : baseConfig;
        const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          const requestBody = init?.body as URLSearchParams;
          return new Response(JSON.stringify({
            ok: true,
            scope_id: 'scope-1',
            calendar_id: baseCalendar.id,
            generation: Number(requestBody.get('generation')),
            body_sha256: requestBody.get('body_sha256'),
            updated_on: '2026-08-06 20:01:00'
          }));
        });
        if (_kind === 'cancellation') {
          vi.stubGlobal('fetch', fetchMock);
        }
        const profile = config.eventProfiles[0]!;
        const event = pendingUnplannedEvent(db, { id: `evt-fenced-${_kind}` });
        const context = adoptionContext({
          rootDir,
          registry,
          config,
          getGroupInviteCode: vi.fn().mockResolvedValue('invite-code')
        });
        const activeTransport = { sendText: vi.fn().mockResolvedValue({ messageId: 'stale-message' }) };
        let lifecycleChanged = _kind === 'edit';
        if (_kind === 'edit') {
          db.run(
            `UPDATE unplanned_event_finalizations
                SET attempt = 2, next_run_at = ?, updated_at = ?
              WHERE event_id = ?`,
            '2026-08-06T20:00:30.000Z',
            '2026-08-06T20:00:30.000Z',
            event.id
          );
          db.run(mutationSql, '2026-08-06T20:01:00.000Z', event.id);
        }
        const runtime = {
          ...eventsRuntime({ rootDir, registry, config }),
          enqueuePluginJob: vi.fn(async (request: { jobName: string }) => {
            if (!lifecycleChanged && request.jobName === EVENTS_JOBS.cleanup) {
              lifecycleChanged = true;
              db.run(mutationSql, '2026-08-06T20:01:00.000Z', event.id);
            }
          })
        };

        await expect(attemptUnplannedEventFinalization({
          context,
          runtime,
          activeTransport,
          event: getEvent(db, event.id)!,
          profile,
          config,
          locale: 'en',
          creatorDisplayName: event.actorLabel,
          trigger: 'unplanned_recovery',
          now: new Date('2026-08-06T20:00:30.000Z')
        })).resolves.toMatchObject({ status: 'superseded' });
        expect(activeTransport.sendText).not.toHaveBeenCalled();
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({ status: 'completed' });
        if (_kind === 'cancellation') {
          expect(fetchMock).toHaveBeenCalledTimes(2);
        }
      } finally {
        vi.unstubAllGlobals();
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('durably resolves pending finalization when its event profile was removed', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const event = pendingUnplannedEvent(db, {
          id: 'evt-removed-profile-finalization',
          profileId: 'removed-profile'
        });
        const finalization = getUnplannedEventFinalization(db, event.id)!;
        const context = eventRecoveryRuntimeContext({ rootDir, registry });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: event.scopeId,
          receivedAt: new Date(),
          runAt: new Date(),
          jobName: EVENTS_JOBS.unplannedFinalization,
          payload: {
            eventId: event.id,
            generation: finalization.generation,
            attempt: finalization.attempt
          }
        });

        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.unplanned.finalization_completed',
          metadataJson: expect.objectContaining({ status: 'resolved_profile_removed' })
        }));
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({ status: 'completed' });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps the current finalization cursor valid when retry enqueue fails', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const base = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        const profile = base.eventProfiles[0]!;
        const config = {
          ...base,
          eventProfiles: [{
            ...profile,
            eventGroupHint: { ...profile.eventGroupHint, sendForUnplannedEvents: false }
          }]
        };
        const event = pendingUnplannedEvent(db, { id: 'evt-finalization-enqueue-failure' });
        const finalization = getUnplannedEventFinalization(db, event.id)!;
        const queueAdd = vi.fn().mockRejectedValue(new Error('redis unavailable'));
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          config,
          queueAdd,
          overrides: {
            resolveStableIdentityById: vi.fn(async (identityId: string) =>
              identityAddressResolution(
                'creator@c.us',
                ['creator@c.us'],
                'creator@c.us',
                'Creator',
                identityId
              )),
            sendText: vi.fn().mockResolvedValue({ messageId: 'recovery-notice' })
          }
        });
        const job = {
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: event.scopeId,
          receivedAt: new Date(),
          runAt: new Date(),
          jobName: EVENTS_JOBS.unplannedFinalization,
          payload: {
            eventId: event.id,
            generation: finalization.generation,
            attempt: finalization.attempt
          }
        };
        const hooks = createEventsHooks(context, { recoverJobs: false });

        await expect(hooks.onPluginJob?.(job)).rejects.toThrow('redis unavailable');
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({
          status: 'pending',
          attempt: finalization.attempt
        });

        queueAdd.mockResolvedValue(undefined);
        await expect(hooks.onPluginJob?.(job)).resolves.toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.unplanned.finalization_completed'
        }));
        expect(getUnplannedEventFinalization(db, event.id)).toMatchObject({ status: 'completed' });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers an uncertain planned group announcement with its original delivery key after startup', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-planned-announcement-recovery-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const event = eventFixture({
          id: 'evt-planned-announcement-recovery',
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z'
        });
        insertEvent(db, event);
        const idempotencyKey = `community-events:event_group_hint:${event.id}:initial`;
        await expect(sendClaimedEventAnnouncement({
          db,
          eventId: event.id,
          scopeId: event.scopeId,
          kind: 'event_group_hint',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          text: 'Join https://chat.whatsapp.com/example',
          idempotencyKey,
          sender: { sendText: vi.fn().mockRejectedValue(new Error('transport response lost')) }
        })).rejects.toThrow('transport response lost');
        expect(getEventAnnouncementDeliveryClaim(
          db,
          event.id,
          'event_group_hint',
          'initial'
        )).toMatchObject({ status: 'uncertain', idempotencyKey });

        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const sendText = vi.fn().mockResolvedValue({ messageId: 'recovered-planned-announcement' });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: { sendText }
        });
        expect(await recoverEventAnnouncementDeliveryJobs(context, {
          now: new Date()
        })).toBe(1);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.announcementDelivery,
            unitId: event.scopeId,
            payload: {
              eventId: event.id,
              kind: 'event_group_hint',
              deliveryKey: 'initial',
              attempt: 0
            }
          })
        }, expect.any(Object));

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob!({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: event.scopeId,
          groupId: event.groupId,
          groupWid: event.groupWid,
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.announcementDelivery,
          payload: {
            eventId: event.id,
            kind: 'event_group_hint',
            deliveryKey: 'initial',
            attempt: 0
          },
          runAt: new Date()
        });

        expect(sendText).toHaveBeenCalledOnce();
        expect(sendText).toHaveBeenCalledWith(
          'announce@g.us',
          'Join https://chat.whatsapp.com/example',
          { idempotencyKey }
        );
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.announcement_delivery.settled'
        }));
        expect(listEventAnnouncementMessages(db, event.id)).toContainEqual(expect.objectContaining({
          kind: 'event_group_hint',
          messageId: 'recovered-planned-announcement'
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent event hint delivery around one durable claim', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const event = eventFixture({ id: 'evt-concurrent-hint' });
        insertEvent(db, event);

        let releaseSend!: () => void;
        let markSendStarted!: () => void;
        const sendStarted = new Promise<void>((resolve) => {
          markSendStarted = resolve;
        });
        const sendReleased = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        const transport = {
          sendText: vi.fn(async () => {
            markSendStarted();
            await sendReleased;
            return { messageId: 'concurrent-hint-message' };
          })
        };
        const delivery = () => sendClaimedEventAnnouncement({
          db,
          eventId: event.id,
          scopeId: event.scopeId,
          kind: 'calendar_hint',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          text: 'Subscribe',
          sender: transport
        });

        const first = delivery();
        await sendStarted;
        await expect(delivery()).resolves.toEqual({ status: 'already_claimed' });
        expect(transport.sendText).toHaveBeenCalledOnce();

        releaseSend();
        await expect(first).resolves.toEqual({
          status: 'sent',
          messageId: 'concurrent-hint-message'
        });
        await expect(delivery()).resolves.toEqual({ status: 'already_sent' });
        expect(transport.sendText).toHaveBeenCalledOnce();
        expect(listEventAnnouncementMessages(db, event.id)).toEqual([
          expect.objectContaining({
            kind: 'calendar_hint',
            messageId: 'concurrent-hint-message'
          })
        ]);
        const message = listEventAnnouncementMessages(db, event.id)[0]!;
        markEventAnnouncementMessageDeleted(db, message.id, '2026-07-31T16:00:00.000Z');
        await expect(delivery()).resolves.toEqual({ status: 'already_sent' });
        expect(transport.sendText).toHaveBeenCalledOnce();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reconciles an exact adopted group without duplicating completed side effects', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const baseProfile = baseConfig.eventProfiles[0]!;
        const baseCalendar = baseConfig.calendars[0]!;
        const config = {
          ...baseConfig,
          calendars: [{
            ...baseCalendar,
            subscriptionToken: 'calendar-token',
            publication: {
              ...baseCalendar.publication,
              enabled: true,
              endpointUrl: 'https://calendar.example/publish'
            }
          }],
          eventProfiles: [{
            ...baseProfile,
            announcementGroupWid: 'announce@g.us',
            eventGroupHint: {
              ...baseProfile.eventGroupHint,
              sendForAdoptedEvents: true
            },
            calendar: {
              ...baseProfile.calendar,
              hint: {
                ...baseProfile.calendar.hint,
                enabled: true,
                template: '{creatorDisplayName}: subscribe to {calendarDisplayName}: {calendarSubscriptionUrl}'
              }
            }
          }]
        };
        const eventId = 'evt-reconcile-adoption';
        insertEvent(db, eventFixture({
          id: eventId,
          origin: 'adopted_group',
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: undefined,
          pollQuestion: undefined,
          pollOptions: [],
          announcementGroupWid: 'announce@g.us',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: undefined,
          closedAt: '2026-07-01T00:00:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'event_group_hint',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'group-hint-existing'
        });
        recordCalendarPublicationStatus(db, {
          scopeId: 'scope-1',
          calendarId: baseProfile.calendar.calendarId,
          generation: 1,
          generatedAt: '2026-07-31T14:00:00.000Z',
          generatedEventCount: 1,
          publication: {
            enabled: true,
            generation: 1,
            attempted: true,
            ok: true,
            endpointUrl: 'https://operator.example/publish',
            feedId: 'events',
            label: 'Events',
            subscriptionUrl: 'https://operator.example/events.ics?token=calendar-token',
            updatedAt: '2026-07-31T14:00:00.000Z'
          }
        });
        const weatherEventUpdatedAt = getEvent(db, eventId)!.updatedAt;
        prepareEventWeatherDelivery(db, {
          eventId,
          eventUpdatedAt: weatherEventUpdatedAt,
          kind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          scheduleKind: 'poll-close',
          scheduledAt: '2026-07-29T23:00:00.000Z',
          chatId: 'event-group@g.us',
          meteorologicalText: 'Already delivered forecast',
          meteorologicalIdempotencyKey: `community-events:weather:${eventId}:${weatherEventUpdatedAt}:forecast.poll-close:meteorological`,
          preparedAt: '2026-07-31T14:00:01.000Z'
        });
        const weatherClaim = claimEventWeatherDelivery(db, {
          eventId,
          eventUpdatedAt: weatherEventUpdatedAt,
          kind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          claimedAt: '2026-07-31T14:00:02.000Z'
        })!;
        expect(completeEventWeatherDelivery(db, {
          eventId,
          eventUpdatedAt: weatherEventUpdatedAt,
          kind: EVENT_WEATHER_FORECAST_POLL_CLOSE_KIND,
          claimId: weatherClaim.claimId,
          meteorologicalMessageId: 'weather-existing',
          completedAt: '2026-07-31T14:00:03.000Z'
        })).toBe(true);
        const getGroupInviteCode = vi.fn().mockResolvedValue('must-not-be-requested');
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const registerManagedGroup = vi.fn().mockResolvedValue(undefined);
        const activeTransport = {
          sendText: vi.fn().mockResolvedValue({ messageId: 'calendar-hint-new' })
        };
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
          const body = init?.body as URLSearchParams;
          expect(body.get('scope_id')).toBe('scope-1');
          expect(body.get('calendar_id')).toBe('events');
          expect(body.get('activate')).toBe('0');
          return new Response(JSON.stringify({
            ok: true,
            result: {
              scope_id: 'scope-1',
              calendar_id: 'events',
              generation: Number(body.get('generation')),
              body_sha256: body.get('body_sha256'),
              subscription_url: 'https://operator.example/events.ics?token=calendar-token'
            }
          }));
        });
        vi.stubGlobal('fetch', fetchMock);
        const context = adoptionContext({
          rootDir,
          registry,
          config,
          botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
          getGroupInviteCode,
          enqueuePluginJob,
          registerManagedGroup
        });
        const adoption = {
          eventId,
          scopeId: 'scope-1',
          mode: 'group' as const,
          profileId: 'climbing',
          answers: {},
          subgroupChatId: 'event-group@g.us',
          actorIdentityId: 'identity-operator'
        };

        const mismatched = await adoptEventLifecycle({
          context,
          activeTransport,
          adoption: { ...adoption, eventId: 'evt-different' }
        });
        expect(mismatched).toMatchObject({
          status: 'failed',
          reason: expect.stringContaining('does not match')
        });
        expect(getEvent(db, eventId)?.subgroupTitle).toBeUndefined();
        expect(activeTransport.sendText).not.toHaveBeenCalled();

        const first = await adoptEventLifecycle({ context, activeTransport, adoption });

        expect(first).toMatchObject({
          status: 'adopted',
          reconciled: true,
          event: {
            id: eventId,
            subgroupTitle: 'Bouldering in Sintra'
          },
          effects: {
            subgroupTitle: 'backfilled',
            calendarPublication: 'published',
            eventGroupHint: 'already_sent',
            calendarHint: 'sent',
            weather: 'not_scheduled',
            cleanup: 'ensured'
          }
        });
        expect(activeTransport.sendText).toHaveBeenCalledOnce();
        expect(activeTransport.sendText).toHaveBeenCalledWith(
          'announce@g.us',
          'Alice: subscribe to Events: https://operator.example/events.ics?token=calendar-token',
          { requiredProviderId: 'whatsmeow', idempotencyKey: `community-events:calendar_hint:${eventId}:initial` }
        );
        expect(getGroupInviteCode).not.toHaveBeenCalled();
        expect(enqueuePluginJob).toHaveBeenCalledOnce();
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cleanup,
          scopeId: 'scope-1',
          payload: { eventId, attempt: 0 },
          dedupeKey: `${EVENTS_JOBS.cleanup}:${eventId}:adopted`
        }));
        expect(registerManagedGroup).toHaveBeenCalledOnce();
        expect(registerManagedGroup).toHaveBeenCalledWith({
          scopeId: 'scope-1',
          chatId: 'event-group@g.us',
          displayName: 'Bouldering in Sintra'
        });
        expect(listEventAnnouncementMessages(db, eventId).map((message) => message.kind)).toEqual([
          'event_group_hint',
          'calendar_hint'
        ]);

        const second = await adoptEventLifecycle({ context, activeTransport, adoption });

        expect(second).toMatchObject({
          status: 'adopted',
          reconciled: true,
          effects: {
            subgroupTitle: 'preserved',
            calendarPublication: 'published',
            eventGroupHint: 'already_sent',
            calendarHint: 'already_sent',
            weather: 'not_scheduled',
            cleanup: 'ensured'
          }
        });
        expect(activeTransport.sendText).toHaveBeenCalledOnce();
        expect(enqueuePluginJob).toHaveBeenCalledTimes(2);
        expect(registerManagedGroup).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(db.all('SELECT id FROM event_records')).toHaveLength(1);
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.unstubAllGlobals();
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
            actorIdentityId: 'identity-operator'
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

  it('rejects group adoption when live native metadata links it to another community', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
        const activeTransport = { sendText: vi.fn().mockResolvedValue({ messageId: 'unexpected' }) };
        const result = await adoptEventLifecycle({
          context: adoptionContext({
            rootDir,
            registry,
            registerManagedGroup,
            enqueuePluginJob,
            botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
            getGroupMetadataSnapshot: vi.fn(async (groupWid: string) =>
              groupWid === 'community@g.us'
                ? {
                    chatId: groupWid,
                    displayName: 'Community',
                    isCommunity: true,
                    metadataKeys: [],
                    source: 'whatsmeow.GetGroupInfo' as const
                  }
                : {
                    chatId: groupWid,
                    displayName: 'Bouldering in Sintra',
                    linkedParent: 'another-community@g.us',
                    isCommunity: false,
                    isCommunityAnnounce: false,
                    metadataKeys: [],
                    source: 'whatsmeow.GetGroupInfo' as const
                  }
            )
          }),
          activeTransport,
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
            actorIdentityId: 'identity-operator'
          }
        });

        expect(result).toMatchObject({
          status: 'failed',
          groupValidation: {
            expectedParentChatId: 'community@g.us',
            linkedParentChatId: 'another-community@g.us'
          }
        });
        expect(db.all('SELECT id FROM event_records')).toEqual([]);
        expect(registerManagedGroup).not.toHaveBeenCalled();
        expect(enqueuePluginJob).not.toHaveBeenCalled();
        expect(activeTransport.sendText).not.toHaveBeenCalled();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('rejects cancellation after the event end without deleting recorded artifacts', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-ended-cancel-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-ended-cancel';
        insertEvent(db, eventFixture({ id: eventId }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'ended-poll-1',
          createdAt: '2026-07-01T00:00:00.000Z'
        });
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);

        await expect(cancelEventLifecycle({
          context: adoptionContext({ rootDir, registry }),
          runtime: eventsRuntime({ rootDir, registry, enqueuePluginJob }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          now: new Date('2026-07-12T00:00:00.000Z')
        })).resolves.toEqual({
          status: 'not_cancellable',
          reason: 'event has already ended'
        });

        expect(getEvent(db, eventId)?.eventStatus).toBe('active');
        expect(listEventAnnouncementMessages(db, eventId)).toEqual([
          expect.objectContaining({
            messageId: 'ended-poll-1'
          })
        ]);
        expect(listEventAnnouncementMessages(db, eventId)[0]).not.toHaveProperty('deletionStatus');
        expect(enqueuePluginJob).not.toHaveBeenCalled();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('persists late Poll Assistant references before scheduling cancellation cleanup', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-pa-cancel-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-pa-cancel';
        const options = [
          { id: 'going', label: 'Going', responseClassId: 'attending' },
          { id: 'not-going', label: 'Not going', responseClassId: 'not-attending' }
        ];
        const request = eventAttendanceLifecycleRequest({
          eventId,
          generation: 1,
          groupWid: 'announce@g.us',
          question: 'Will you attend?',
          options,
          allowMultipleAnswers: false,
          closeAt: '2026-08-31T20:00:00.000Z'
        });
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: undefined,
          pollQuestion: 'Will you attend?',
          pollOptions: options,
          responseClasses: [
            {
              id: 'attending',
              label: 'Attending',
              includeInEventGroup: true,
              includeInAttendanceCount: true
            },
            {
              id: 'not-attending',
              label: 'Not attending',
              includeInEventGroup: false,
              includeInAttendanceCount: false
            }
          ],
          closeAt: '2026-08-31T20:00:00.000Z',
          startsAt: '2026-09-01T08:30:00.000Z',
          startsAtUtc: '2026-09-01T08:30:00.000Z',
          endsAt: '2026-09-01T11:30:00.000Z',
          lifecycleCompleteAt: '2026-09-01T11:30:00.000Z',
          cleanupAt: '2026-09-03T08:30:00.000Z',
          attendanceLifecycle: {
            owner: 'poll_assistant',
            generation: 1,
            sourceIdempotencyKey: request.sourceIdempotencyKey,
            request
          }
        }));
        const serviceCall = vi.fn(async (serviceRequest: PluginServiceCallInput) => {
          expect(serviceRequest).toMatchObject({
            serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
            method: POLL_ASSISTANT_LIFECYCLE_CANCEL_METHOD,
            input: {
              groupWid: 'announce@g.us',
              sourceIdempotencyKey: request.sourceIdempotencyKey,
              cancellationIdempotencyKey: `${request.sourceIdempotencyKey}:cancel`,
              reason: 'weather changed'
            }
          });
          return {
            kind: 'cancelled',
            sourcePluginId: EVENTS_PLUGIN_ID,
            sourceIdempotencyKey: request.sourceIdempotencyKey,
            organizerIdentityId: 'identity-alice',
            groupWid: 'announce@g.us',
            pollId: 'pa-cancel-poll',
            roundId: 'pa-cancel-round',
            pollStatus: 'cancelled',
            roundStatus: 'cancelled',
            presentationOwner: 'source_plugin',
            question: request.definition.question,
            allowMultipleAnswers: false,
            pollWaMessageId: 'pa-late-poll-message',
            closesAt: '2026-08-31T20:00:00.000Z',
            options: request.definition.options.map(({ id, label, ordinal }) => ({
              id,
              label,
              ordinal
            })),
            snapshot: null,
            snapshotSha256: null
          };
        });
        const context = {
          ...adoptionContext({ rootDir, registry }),
          services: { call: serviceCall as never }
        } as PluginCommandContext;
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);

        await expect(cancelEventLifecycle({
          context,
          runtime: eventsRuntime({ rootDir, registry, enqueuePluginJob }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          now: new Date('2026-08-30T12:00:00.000Z'),
          reason: 'weather changed'
        })).resolves.toMatchObject({
          status: 'cancelled',
          announcementMessageDeletion: {
            requested: true,
            unconfirmed: [expect.objectContaining({
              messageId: 'pa-late-poll-message'
            })]
          }
        });
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          pollWaMsgId: 'pa-late-poll-message',
          attendanceLifecycle: {
            owner: 'poll_assistant',
            pollId: 'pa-cancel-poll',
            roundId: 'pa-cancel-round',
            cancelledAt: expect.any(String)
          }
        });
        expect(listEventAnnouncementMessages(db, eventId)).toEqual([
          expect.objectContaining({
            kind: 'poll',
            messageId: 'pa-late-poll-message',
            deletionStatus: 'pending'
          })
        ]);
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId }
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reports cancellation complete when migrated calendar ownership is unresolved', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unresolved-cancel-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-unresolved-calendar-cancel';
        insertEvent(db, eventFixture({ id: eventId }));
        simulateMigratedUnresolvedCalendarOwnership(db, eventId);

        await expect(cancelEventLifecycle({
          context: adoptionContext({ rootDir, registry }),
          runtime: eventsRuntime({ rootDir, registry }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          calendarDisposition: 'cancelled',
          now: new Date('2026-07-01T00:00:00.000Z'),
          reason: 'operator cancelled migrated event'
        })).resolves.toMatchObject({
          status: 'cancelled',
          calendarDisposition: 'cancelled'
        });
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          calendarStatus: 'cancelled',
          calendarId: null,
          calendarOwnershipStatus: 'unresolved',
          cancelReason: 'operator cancelled migrated event'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('terminates events with a hidden calendar disposition', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-hide-calendar';
        insertEvent(db, eventFixture({ id: eventId }));
        const context = adoptionContext({ rootDir, registry });
        const runtime = eventsRuntime({ rootDir, registry });

        const result = await cancelEventLifecycle({
          context,
          runtime,
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          calendarDisposition: 'hidden',
          now: new Date('2026-07-01T00:00:00.000Z'),
          reason: 'operator requested removal from calendar'
        });

        expect(result).toMatchObject({
          status: 'cancelled',
          calendarDisposition: 'hidden'
        });
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          calendarStatus: 'hidden',
          cancelReason: 'operator requested removal from calendar'
        });
        expect(listCalendarEvents(db, 'scope-1', 'events').map((event) => event.id))
          .not.toContain(eventId);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('durably schedules recorded event artifact deletion and records confirmed, submitted, and rejected outcomes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-11T01:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-delete-announcements';
        insertEvent(db, eventFixture({ id: eventId }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'poll-message-1',
          createdAt: '2026-07-01T00:00:00.000Z'
        });
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'calendar_hint',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'hint-message-1',
          createdAt: '2026-07-01T00:01:00.000Z'
        });
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'event_group_hint',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'planned-message-1',
          createdAt: '2026-07-01T00:02:00.000Z'
        });
        const lifecycleDuringDeletion: string[] = [];
        const deleteMessage = vi.fn(async (messageId: string) => {
          lifecycleDuringDeletion.push(getEvent(db, eventId)?.eventStatus ?? 'missing');
          if (messageId === 'poll-message-1') {
            return { status: 'confirmed' as const, provider: 'test' };
          }
          if (messageId === 'hint-message-1') {
            return { status: 'rejected' as const, reason: 'message too old', provider: 'test' };
          }
          return { status: 'submitted' as const, provider: 'test' };
        });
        const runtime = eventsRuntime({ rootDir, registry });

        const result = await cancelEventLifecycle({
          context: adoptionContext({ rootDir, registry }),
          runtime,
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          now: new Date(),
          deleteMessage
        });

        expect(result).toMatchObject({
          status: 'cancelled',
          announcementMessageDeletion: {
            requested: true,
            attempted: 0,
            deleted: [],
            unconfirmed: expect.arrayContaining([
              expect.objectContaining({ kind: 'poll', messageId: 'poll-message-1' }),
              expect.objectContaining({ kind: 'calendar_hint', messageId: 'hint-message-1' }),
              expect.objectContaining({ kind: 'event_group_hint', messageId: 'planned-message-1' })
            ]),
            failed: []
          }
        });
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(runtime.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cancellationCleanup,
          scopeId: 'scope-1',
          payload: { eventId }
        }));

        const sendText = vi.fn().mockResolvedValue({ messageId: 'cancellation-notice-1' });
        const hookContext = {
          ...adoptionContext({ rootDir, registry }),
          flowEngine: undefined,
          deleteMessage,
          sendText
        } as unknown as PluginRuntimeContext;
        const hooks = createEventsHooks(hookContext, { recoverJobs: false });
        const cleanupActions = await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId },
          runAt: new Date()
        });

        expect(deleteMessage).toHaveBeenCalledWith('poll-message-1');
        expect(deleteMessage).toHaveBeenCalledWith('hint-message-1');
        expect(deleteMessage).toHaveBeenCalledWith('planned-message-1');
        expect(lifecycleDuringDeletion).toEqual(['cancelled', 'cancelled', 'cancelled']);
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cancellationCleanup
        }));
        const rows = listEventAnnouncementMessages(db, eventId, { includeDeleted: true });
        expect(rows.find((row) => row.messageId === 'poll-message-1')).toMatchObject({
          deletionStatus: 'confirmed',
          deletedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
        });
        expect(rows.find((row) => row.messageId === 'hint-message-1')).toMatchObject({
          deletionStatus: 'rejected',
          deleteError: 'message too old'
        });
        expect(rows.find((row) => row.messageId === 'planned-message-1')).toMatchObject({
          deletionStatus: 'unconfirmed',
          deletionAttemptCount: 1,
          deletionNextAttemptAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
        });

        const firstRetryAt = rows.find((row) => row.messageId === 'planned-message-1')?.deletionNextAttemptAt;
        expect(firstRetryAt).toBe('2026-07-11T01:01:00.000Z');
        const restartQueueAdd = vi.fn().mockResolvedValue(undefined);
        vi.setSystemTime(new Date('2026-07-11T01:00:30.000Z'));
        await expect(recoverEventCancellationArtifactJobs(bindHostPluginJobs({
          ...hookContext,
          queue: { add: restartQueueAdd } as never
        }), { now: new Date('2026-07-11T01:00:30.000Z') })).resolves.toBe(1);
        expect(restartQueueAdd).toHaveBeenCalledWith(
          'plugin.job',
          expect.objectContaining({
            payload: expect.objectContaining({
              jobName: EVENTS_JOBS.cancellationCleanup,
              payload: { eventId }
            })
          }),
          expect.objectContaining({ delay: 30_000 })
        );

        vi.setSystemTime(new Date(firstRetryAt!));
        await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId },
          runAt: new Date()
        });
        const secondRetryAt = listEventAnnouncementMessages(db, eventId)
          .find((row) => row.messageId === 'planned-message-1')?.deletionNextAttemptAt;
        expect(secondRetryAt).toBe('2026-07-11T01:05:00.000Z');

        vi.setSystemTime(new Date(secondRetryAt!));
        await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId },
          runAt: new Date()
        });
        expect(deleteMessage.mock.calls.filter(([messageId]) => messageId === 'planned-message-1')).toHaveLength(3);
        expect(listEventAnnouncementMessages(db, eventId)
          .find((row) => row.messageId === 'planned-message-1')).toMatchObject({
          deletionStatus: 'unconfirmed',
          deletionAttemptCount: 3,
          deletionFinalizedAt: '2026-07-11T01:05:00.000Z'
        });
        expect(listEventAnnouncementMessages(db, eventId)
          .filter((row) => row.kind === 'cancellation_notice')).toEqual([
          expect.objectContaining({ messageId: 'cancellation-notice-1' })
        ]);
        expect(sendText).toHaveBeenCalledOnce();

        await hooks.onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId },
          runAt: new Date()
        });
        expect(sendText).toHaveBeenCalledOnce();
        const confirmationActions = await hooks.onMessage?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date(),
          message: {
            type: 'message_deleted',
            replyTo: { messageId: 'planned-message-1' }
          }
        } as never);
        expect(confirmationActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId }
        }));
        expect(listEventAnnouncementMessages(db, eventId, { includeDeleted: true })
          .find((row) => row.messageId === 'planned-message-1')).toMatchObject({
          deletionStatus: 'confirmed',
          deletedAt: '2026-07-11T01:05:00.000Z'
        });
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          calendarStatus: 'cancelled'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('preserves a closed event and its artifacts when cancellation dismantle reaches no terminal state', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cancel-incomplete-dismantle-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-cancel-incomplete-dismantle';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'poll-cancel-incomplete'
        });
        const dismantleManagedGroup = vi.fn().mockResolvedValue({
          chatId: 'event-group@g.us',
          alreadyAbsent: false,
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
        const deleteMessage = vi.fn().mockResolvedValue(undefined);

        await expect(cancelEventLifecycle({
          context: {
            ...adoptionContext({ rootDir, registry }),
            dismantleManagedGroup
          },
          runtime: eventsRuntime({ rootDir, registry }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          now: new Date('2026-07-11T01:00:00.000Z'),
          deleteMessage
        })).resolves.toMatchObject({
          status: 'cleanup_failed',
          reason: 'subgroup was not left, deleted, or marked left after dismantle'
        });

        expect(deleteMessage).not.toHaveBeenCalled();
        expect(getEventCleanupClaim(db, eventId)).toBeUndefined();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed'
        });
        const artifact = listEventAnnouncementMessages(db, eventId)[0];
        expect(artifact).toMatchObject({ messageId: 'poll-cancel-incomplete' });
        expect(artifact).not.toHaveProperty('deletedAt');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('holds a cleanup claim across closed-event cancellation and fences a concurrent structured edit', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-closed-cancel-claim-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-closed-cancel-claim';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'closed-event@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'closed-cancel-poll'
        });
        let concurrentEditWon: boolean | undefined;
        const dismantleManagedGroup = vi.fn(async () => {
          const current = getEvent(db, eventId)!;
          expect(getEventCleanupClaim(db, eventId)).toMatchObject({
            expectedEventUpdatedAt: current.updatedAt
          });
          concurrentEditWon = updateEventStructuredData(db, {
            eventId,
            profileRevision: current.profileRevision,
            pollQuestion: current.pollQuestion ?? '',
            pollOptions: current.pollOptions,
            responseClasses: current.responseClasses,
            answers: current.answers,
            ...(current.eventLocation ? { eventLocation: current.eventLocation } : {}),
            startsAt: current.startsAt,
            startsAtUtc: current.startsAtUtc ?? current.startsAt,
            timezone: current.timezone,
            localDate: current.localDate ?? '2026-07-11',
            ...(current.localTime ? { localTime: current.localTime } : {}),
            ...(current.place ? { place: current.place } : {}),
            closeAt: current.closeAt,
            cleanupAt: current.cleanupAt,
            groupTitle: 'Concurrent edit must lose',
            calendarDurationMinutes: current.calendarDurationMinutes,
            ...(current.calendarLocation ? { calendarLocation: current.calendarLocation } : {}),
            ...(current.calendarDescription ? { calendarDescription: current.calendarDescription } : {}),
            expectedUpdatedAt: current.updatedAt,
            updatedAt: '2026-07-01T00:00:00.001Z'
          });
          return successfulDismantleResult('closed-event@g.us');
        });
        const lifecycleDuringDeletion: string[] = [];
        const deleteMessage = vi.fn(async () => {
          lifecycleDuringDeletion.push(getEvent(db, eventId)?.eventStatus ?? 'missing');
        });

        await expect(cancelEventLifecycle({
          context: {
            ...adoptionContext({ rootDir, registry }),
            dismantleManagedGroup
          },
          runtime: eventsRuntime({ rootDir, registry }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          now: new Date('2026-07-11T01:00:00.000Z'),
          deleteMessage
        })).resolves.toMatchObject({ status: 'cancelled' });

        expect(concurrentEditWon).toBe(false);
        expect(getEventCleanupClaim(db, eventId)).toBeUndefined();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          groupTitle: 'Bouldering in Sintra'
        });
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(lifecycleDuringDeletion).toEqual([]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not delete event artifacts when a closed cancellation loses its cleanup claim', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-closed-cancel-claim-loss-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-closed-cancel-claim-loss';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'closed-claim-loss@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'claim-loss-poll'
        });
        const dismantleManagedGroup = vi.fn(async () => {
          const claim = getEventCleanupClaim(db, eventId)!;
          db.run(
            'DELETE FROM event_cleanup_claims WHERE event_id = ? AND claim_id = ?',
            eventId,
            claim.claimId
          );
          return successfulDismantleResult('closed-claim-loss@g.us');
        });
        const deleteMessage = vi.fn().mockResolvedValue(undefined);

        await expect(cancelEventLifecycle({
          context: {
            ...adoptionContext({ rootDir, registry }),
            dismantleManagedGroup
          },
          runtime: eventsRuntime({ rootDir, registry }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          now: new Date('2026-07-11T01:00:00.000Z'),
          deleteMessage
        })).resolves.toMatchObject({
          status: 'cleanup_failed',
          reason: expect.stringContaining('Cancellation claim')
        });

        expect(deleteMessage).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({ eventStatus: 'active' });
        expect(listEventAnnouncementMessages(db, eventId)).toContainEqual(expect.objectContaining({
          messageId: 'claim-loss-poll'
        }));
        expect(listEventAnnouncementMessages(db, eventId)[0]?.deletedAt).toBeUndefined();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('contains cancellation heartbeat database errors and preserves artifacts', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cancel-heartbeat-error-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-11T01:00:00.000Z'));
        const db = eventsDatabase(registry);
        const eventId = 'evt-cancel-heartbeat-error';
        insertEvent(db, eventFixture({
          id: eventId,
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'cancel-heartbeat-error@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z'
        }));
        recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'cancel-heartbeat-error-poll'
        });
        let releaseDismantle!: () => void;
        let dismantleStarted!: () => void;
        const dismantleGate = new Promise<void>((resolve) => { releaseDismantle = resolve; });
        const started = new Promise<void>((resolve) => { dismantleStarted = resolve; });
        const dismantleManagedGroup = vi.fn(async () => {
          dismantleStarted();
          await dismantleGate;
          return successfulDismantleResult('cancel-heartbeat-error@g.us');
        });
        const originalRun = db.run.bind(db);
        let rejectRenewals = false;
        vi.spyOn(db, 'run').mockImplementation(((sql: string, ...params: PluginDatabaseValue[]) => {
          if (rejectRenewals && sql.includes('UPDATE event_cleanup_claims')) {
            throw new Error('cleanup claim database unavailable');
          }
          return originalRun(sql, ...params);
        }) as typeof db.run);
        const deleteMessage = vi.fn().mockResolvedValue(undefined);

        const cancellation = cancelEventLifecycle({
          context: {
            ...adoptionContext({ rootDir, registry }),
            dismantleManagedGroup
          },
          runtime: eventsRuntime({ rootDir, registry }),
          db,
          event: getEvent(db, eventId)!,
          actor: { wid: 'operator@c.us', label: 'Operator' },
          deleteMessage
        });
        await started;
        rejectRenewals = true;
        await vi.advanceTimersByTimeAsync(Math.floor(EVENT_CLEANUP_CLAIM_LEASE_MS / 3));
        releaseDismantle();

        await expect(cancellation).resolves.toMatchObject({
          status: 'cleanup_failed',
          reason: expect.stringContaining('cleanup claim database unavailable')
        });
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({ eventStatus: 'active' });
        expect(listEventAnnouncementMessages(db, eventId)).toContainEqual(expect.objectContaining({
          messageId: 'cancel-heartbeat-error-poll'
        }));
        expect(listEventAnnouncementMessages(db, eventId)[0]?.deletedAt).toBeUndefined();
      } finally {
        vi.useRealTimers();
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('terminally transfers scheduled and halted known-child recovery to cleanup at the deadline', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-provisioning-deadline-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const now = new Date('2026-08-20T12:00:00.000Z');
        const generation = 'deadline-generation';
        for (const [eventId, halted] of [
          ['evt-deadline-scheduled', false],
          ['evt-deadline-halted', true]
        ] as const) {
          insertEvent(db, eventFixture({
            id: eventId,
            pollWaMsgId: `poll-${eventId}`,
            eventStatus: 'failed',
            groupLifecycleStatus: 'poll_closed',
            calendarStatus: 'included',
            subgroupChatId: `${eventId}@g.us`,
            subgroupTitle: eventId,
            cleanupAt: '2026-08-20T11:59:00.000Z',
            updatedAt: '2026-08-20T11:58:00.000Z',
            provisioningRecoveryGeneration: generation,
            provisioningRecoveryAttempt: 3,
            ...(!halted
              ? { provisioningRecoveryNextRunAt: '2026-08-20T12:01:00.000Z' }
              : { provisioningRecoveryHaltedAt: '2026-08-20T11:58:00.000Z' })
          }));
        }
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const serviceCall = vi.fn();
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: { call: serviceCall as never }
          }
        });

        expect(await recoverEventProvisioningJobs(context, { now })).toBe(2);
        for (const eventId of ['evt-deadline-scheduled', 'evt-deadline-halted']) {
          expect(getEvent(db, eventId)).toMatchObject({
            eventStatus: 'failed',
            groupLifecycleStatus: 'cleanup_failed',
            subgroupChatId: `${eventId}@g.us`,
            error: expect.stringContaining('cleanup deadline')
          });
          expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
          expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryAttempt');
          expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryNextRunAt');
          expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryHaltedAt');
        }
        expect(serviceCall).not.toHaveBeenCalled();
        expect(queueAdd.mock.calls.filter(([, queued]) =>
          (queued as { payload?: { jobName?: string } }).payload?.jobName === EVENTS_JOBS.cleanup
        )).toHaveLength(2);

        queueAdd.mockClear();
        expect(await recoverEventCleanupJobs(context)).toBe(2);
        expect(queueAdd).toHaveBeenCalledTimes(2);

        const staleActions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: now,
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: {
            eventId: 'evt-deadline-scheduled',
            subgroupChatId: 'evt-deadline-scheduled@g.us',
            generation,
            attempt: 3
          },
          runAt: now
        });
        expect(staleActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_skipped'
        }));
        expect(serviceCall).not.toHaveBeenCalled();
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('defers cleanup behind a fresh provisioning claim and takes over a stale claim exactly once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-provisioning-cleanup-race-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const generation = 'claimed-generation';
        insertEvent(db, eventFixture({
          id: 'evt-fresh-claim',
          pollWaMsgId: 'poll-evt-fresh-claim',
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'fresh-claim@g.us',
          subgroupTitle: 'Fresh claim',
          cleanupAt: '2026-08-20T12:00:00.000Z',
          updatedAt: '2026-08-20T11:44:00.000Z',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 2
        }));
        insertEvent(db, eventFixture({
          id: 'evt-stale-claim',
          pollWaMsgId: 'poll-evt-stale-claim',
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'stale-claim@g.us',
          subgroupTitle: 'Stale claim',
          cleanupAt: '2026-08-20T12:00:00.000Z',
          updatedAt: '2026-08-20T11:44:00.000Z',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 4
        }));
        const dismantleManagedGroup = vi.fn().mockResolvedValue({
          chatId: 'stale-claim@g.us',
          removedWids: [],
          failedRemovals: [],
          archiveReplay: {
            chatId: 'stale-claim@g.us', fetched: 0, considered: 0, archived: 0, skipped: 0, skippedReasons: {}
          },
          steps: [{ name: 'leaveGroup' as const, status: 'succeeded' as const }],
          communityUnlinked: false,
          left: true,
          chatDeleted: false,
          managementMarkedLeft: true
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            setConfig: vi.fn().mockResolvedValue(undefined),
            dismantleManagedGroup
          }
        });
        const hooks = createEventsHooks(context, { recoverJobs: false });
        const job = (eventId: string) => ({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 },
          runAt: new Date()
        });

        vi.setSystemTime(new Date('2026-08-20T11:59:59.999Z'));
        expect(renewClaimedEventCommunityLinkLease(db, {
          eventId: 'evt-fresh-claim',
          scopeId: 'scope-1',
          subgroupChatId: 'fresh-claim@g.us',
          expectedUpdatedAt: '2026-08-20T11:44:00.000Z',
          generation,
          attempt: 2,
          renewedAt: '2026-08-20T11:59:59.999Z'
        })).toBe(true);
        vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
        const freshActions = await hooks.onPluginJob?.(job('evt-fresh-claim'));
        expect(freshActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleanup.provisioning_claim_active'
        }));
        expect(freshActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          runAt: new Date('2026-08-20T12:14:59.999Z')
        }));
        expect(getEvent(db, 'evt-fresh-claim')).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 2
        });
        expect(dismantleManagedGroup).not.toHaveBeenCalled();

        const staleActions = await hooks.onPluginJob?.(job('evt-stale-claim'));
        expect(staleActions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.cleaned'
        }));
        expect(dismantleManagedGroup).toHaveBeenCalledOnce();
        expect(getEvent(db, 'evt-stale-claim')).toMatchObject({
          eventStatus: 'completed',
          groupLifecycleStatus: 'cleaned',
          subgroupChatId: 'stale-claim@g.us'
        });
        expect(getEvent(db, 'evt-stale-claim')).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(renewClaimedEventCommunityLinkLease(db, {
          eventId: 'evt-stale-claim',
          scopeId: 'scope-1',
          subgroupChatId: 'stale-claim@g.us',
          expectedUpdatedAt: '2026-08-20T11:44:00.000Z',
          generation,
          attempt: 4,
          renewedAt: '2026-08-20T12:00:00.001Z'
        })).toBe(false);

        await hooks.onPluginJob?.(job('evt-stale-claim'));
        expect(dismantleManagedGroup).toHaveBeenCalledOnce();
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not call COMPLETE when cleanup wins after publication but before link lease renewal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T11:59:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-link-lease-cleanup-race-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-link-lease-cleanup-race';
        const subgroupChatId = 'link-lease-cleanup-race@g.us';
        const generation = 'link-lease-cleanup-generation';
        const scheduledAt = '2026-08-20T11:59:00.000Z';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-link-lease-cleanup-race',
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId,
          subgroupTitle: 'Link lease race',
          cleanupAt: '2026-08-20T12:00:00.000Z',
          updatedAt: '2026-08-20T11:58:00.000Z',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: scheduledAt
        }));
        const participant = {
          statusCode: 200,
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'membership_confirmed' as const
        };
        saveCreatedGroupParticipants(
          db,
          eventId,
          { 'alice@c.us': participant },
          TEST_REQUIRED_CREATOR
        );
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            return {
              created: testManagedEventSubgroup(
                subgroupChatId,
                'Link lease race',
                { 'alice@c.us': participant }
              )
            };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            throw new Error('COMPLETE must not run after cleanup won the lease race.');
          }
          throw new Error(`Unexpected subgroup method ${request.method}.`);
        });
        let cleanupWon = false;
        const queueAdd = vi.fn(async (
          _type: string,
          queued: { payload?: { jobName?: string } }
        ) => {
          if (queued.payload?.jobName !== EVENTS_JOBS.cleanup || cleanupWon) {
            return;
          }
          const current = getEvent(db, eventId)!;
          vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
          cleanupWon = expireKnownChildEventProvisioningForCleanup(db, {
            eventId,
            scopeId: 'scope-1',
            subgroupChatId,
            expectedUpdatedAt: current.updatedAt,
            expectedCleanupAt: current.cleanupAt,
            generation,
            attempt: 2,
            expectedNextRunAt: null,
            expectedHaltedAt: null,
            reason: 'cleanup won test race',
            expiredAt: '2026-08-20T12:00:00.000Z'
          });
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          queueAdd,
          overrides: {
            services: { call: serviceCall as never },
            communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
          }
        });

        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-08-20T11:59:00.000Z'),
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId, generation, attempt: 2 },
          runAt: new Date(scheduledAt)
        });

        expect(cleanupWon).toBe(true);
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD
        ]);
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.provisioning.recovery_failed'
        }));
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'cleanup_failed',
          subgroupChatId,
          error: 'cleanup won test race'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not reconcile the creator when cleanup wins before the provider lease renewal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T11:59:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-creator-lease-cleanup-race-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-creator-lease-cleanup-race';
        const subgroupChatId = 'creator-lease-cleanup-race@g.us';
        const generation = 'creator-lease-cleanup-generation';
        const scheduledAt = '2026-08-20T11:59:00.000Z';
        insertEvent(db, eventFixture({
          id: eventId,
          pollWaMsgId: 'poll-creator-lease-cleanup-race',
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId,
          subgroupTitle: 'Creator lease race',
          cleanupAt: '2026-08-20T12:00:00.000Z',
          updatedAt: '2026-08-20T11:58:00.000Z',
          provisioningRecoveryGeneration: generation,
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: scheduledAt
        }));
        const serviceCall = vi.fn(async () => {
          throw new Error('Creator reconciliation must not run after cleanup won the lease race.');
        });
        let cleanupWon = false;
        const communityGroupWidForScope = vi.fn(async () => {
          const current = getEvent(db, eventId)!;
          vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
          cleanupWon = expireKnownChildEventProvisioningForCleanup(db, {
            eventId,
            scopeId: 'scope-1',
            subgroupChatId,
            expectedUpdatedAt: current.updatedAt,
            expectedCleanupAt: current.cleanupAt,
            generation,
            attempt: 2,
            expectedNextRunAt: null,
            expectedHaltedAt: null,
            reason: 'cleanup won before creator reconciliation',
            expiredAt: '2026-08-20T12:00:00.000Z'
          });
          return 'community@g.us';
        });
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            services: { call: serviceCall as never },
            communityGroupWidForScope
          }
        });

        await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date('2026-08-20T11:59:00.000Z'),
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: { eventId, subgroupChatId, generation, attempt: 2 },
          runAt: new Date(scheduledAt)
        });

        expect(communityGroupWidForScope).toHaveBeenCalledOnce();
        expect(cleanupWon).toBe(true);
        expect(serviceCall).not.toHaveBeenCalled();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'cleanup_failed',
          subgroupChatId,
          error: 'cleanup won before creator reconciliation'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps an expired known child cleanup-retryable after dismantle failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-provisioning-cleanup-retry-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-expired-cleanup-retry';
        insertEvent(db, eventFixture({
          id: eventId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'expired-cleanup-retry@g.us',
          subgroupTitle: 'Expired retry',
          cleanupAt: '2026-08-20T11:59:00.000Z',
          updatedAt: '2026-08-20T11:58:00.000Z',
          provisioningRecoveryGeneration: 'expired-retry-generation',
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: '2026-08-20T12:01:00.000Z'
        }));
        const dismantleManagedGroup = vi.fn().mockRejectedValue(new Error('temporary archive failure'));
        const context = eventRecoveryRuntimeContext({
          rootDir,
          registry,
          overrides: {
            setConfig: vi.fn().mockResolvedValue(undefined),
            dismantleManagedGroup
          }
        });
        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: 'scope-1',
          receivedAt: new Date(),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 0 },
          runAt: new Date()
        });

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'cleanup_failed',
          subgroupChatId: 'expired-cleanup-retry@g.us',
          error: 'temporary archive failure'
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          payload: { eventId, attempt: 1 }
        }));
      } finally {
        registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('atomically advances a failed cleanup revision while releasing its exact claim', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cleanup-failure-claim-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const eventId = 'evt-cleanup-failure-claim';
        const oldUpdatedAt = '2026-08-20T11:58:00.000Z';
        const failedAt = '2026-08-20T12:01:00.000Z';
        insertEvent(db, eventFixture({
          id: eventId,
          eventStatus: 'failed',
          groupLifecycleStatus: 'cleanup_failed',
          calendarStatus: 'included',
          subgroupChatId: 'cleanup-failure-claim@g.us',
          subgroupTitle: 'Cleanup failure claim',
          cleanupAt: '2026-08-20T11:59:00.000Z',
          updatedAt: oldUpdatedAt,
          error: 'cleanup deadline reached'
        }));
        const claim = claimEventCleanup(db, {
          eventId,
          expectedUpdatedAt: oldUpdatedAt,
          expectedCleanupAt: '2026-08-20T11:59:00.000Z',
          claimedAt: '2026-08-20T12:00:00.000Z'
        });
        expect(claim).toBeDefined();

        expect(markClaimedEventCleanupFailed(db, {
          eventId,
          claimId: claim!.claimId,
          expectedUpdatedAt: oldUpdatedAt,
          reason: 'archive temporarily unavailable',
          failedAt
        })).toBe(true);
        expect(getEventCleanupClaim(db, eventId)).toBeUndefined();
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'cleanup_failed',
          updatedAt: failedAt,
          error: 'archive temporarily unavailable'
        });
        expect(claimEventCleanup(db, {
          eventId,
          expectedUpdatedAt: oldUpdatedAt,
          expectedCleanupAt: '2026-08-20T11:59:00.000Z',
          claimedAt: '2026-08-20T12:02:00.000Z'
        })).toBeUndefined();
        expect(claimEventCleanup(db, {
          eventId,
          expectedUpdatedAt: failedAt,
          expectedCleanupAt: '2026-08-20T11:59:00.000Z',
          claimedAt: '2026-08-20T12:02:00.000Z'
        })).toBeDefined();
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          profileRevision: 'profile-revision-test',
          profileLabel: 'Climbing',
          origin: 'created',
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          calendarId: 'events',
          calendarOwnershipStatus: 'assigned',
          actorIdentityId: 'identity-alice',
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
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
        });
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
          eventStatus: 'completed',
          groupLifecycleStatus: 'cleanup_failed',
          calendarStatus: 'included',
          subgroupChatId: 'event-group@g.us',
          error: 'archive unavailable'
        });
        expect(cleanupActions).toContainEqual(expect.objectContaining({
          type: 'plugin.enqueueJob',
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId, attempt: 1 },
          dedupeKey: `${EVENTS_JOBS.cleanup}:${eventId}:retry:2026-07-13T08:30:00.000Z:1`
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

  it('does not dismantle a subgroup when an edit moves the cleanup deadline before the cleanup claim', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cleanup-edit-race-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        const event = eventFixture({
          id: 'evt-cleanup-edit-race',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          localDate: '2026-07-11',
          localTime: '09:30',
          closedAt: '2026-07-11T00:30:00.000Z'
        });
        insertEvent(db, event);
        const movedCleanupAt = '2026-09-15T08:30:00.000Z';
        const movedUpdatedAt = '2026-08-04T12:00:00.000Z';
        const dismantleManagedGroup = vi.fn();
        const configFor = vi.fn(async () => {
          const current = getEvent(db, event.id)!;
          expect(updateEventStructuredData(db, {
            eventId: current.id,
            profileRevision: current.profileRevision,
            pollQuestion: current.pollQuestion!,
            pollOptions: current.pollOptions,
            responseClasses: current.responseClasses,
            answers: current.answers,
            ...(current.eventLocation ? { eventLocation: current.eventLocation } : {}),
            startsAt: current.startsAt,
            startsAtUtc: current.startsAtUtc ?? current.startsAt,
            timezone: current.timezone,
            localDate: current.localDate!,
            ...(current.localTime ? { localTime: current.localTime } : {}),
            ...(current.place ? { place: current.place } : {}),
            closeAt: current.closeAt,
            cleanupAt: movedCleanupAt,
            groupTitle: current.groupTitle,
            calendarDurationMinutes: current.calendarDurationMinutes,
            ...(current.calendarLocation ? { calendarLocation: current.calendarLocation } : {}),
            ...(current.calendarDescription ? { calendarDescription: current.calendarDescription } : {}),
            expectedUpdatedAt: current.updatedAt,
            updatedAt: movedUpdatedAt
          })).toBe(true);
          return parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
        });
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
          configFor,
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig: vi.fn().mockResolvedValue(undefined),
          dismantleManagedGroup
        });
        const actions = await createEventsHooks(context, { recoverJobs: false }).onPluginJob?.({
          pluginId: EVENTS_PLUGIN_ID,
          scopeId: event.scopeId,
          groupId: event.groupId,
          groupWid: event.groupWid,
          receivedAt: new Date('2026-08-04T11:00:00.000Z'),
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId: event.id },
          runAt: new Date(event.cleanupAt)
        });

        expect(configFor).toHaveBeenCalledOnce();
        expect(dismantleManagedGroup).not.toHaveBeenCalled();
        expect(getEvent(db, event.id)).toMatchObject({
          cleanupAt: movedCleanupAt,
          updatedAt: movedUpdatedAt,
          groupLifecycleStatus: 'poll_closed'
        });
        expect(actions).toContainEqual(expect.objectContaining({
          type: 'audit.record',
          action: 'events.job.skipped',
          metadataJson: expect.objectContaining({
            reason: 'cleanup deadline or lifecycle changed'
          })
        }));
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          eventStatus: 'completed',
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
        const context: PluginRuntimeContext = bindHostPluginJobs({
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
        });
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
          eventStatus: 'completed',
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
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          profileRevision: 'profile-revision-test',
          profileLabel: 'Climbing',
          origin: 'created',
          eventStatus: 'cancelled',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'cancelled',
          calendarId: 'events',
          calendarOwnershipStatus: 'assigned',
          actorIdentityId: 'identity-alice',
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

        const pollVoteReadbackFor = vi.fn().mockResolvedValue({
          pollWaMsgId: 'unused',
          coverage: 'complete',
          source: 'mock',
          completeThrough: new Date('2099-01-01T00:00:00.000Z'),
          votes: []
        });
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
        const hooks = createEventsHooks(bindHostPluginJobs({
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
          resolveIdentityAddress: async (wid: string) => identityAddressResolution(wid),
          pollVoteReadbackFor,
          dismantleManagedGroup
        }), { recoverJobs: false });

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
        expect(pollVoteReadbackFor).not.toHaveBeenCalled();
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

function successfulDismantleResult(chatId: string) {
  return {
    chatId,
    removedWids: [],
    failedRemovals: [],
    archiveReplay: {
      chatId,
      fetched: 0,
      considered: 0,
      archived: 0,
      skipped: 0,
      skippedReasons: {}
    },
    steps: [{ name: 'leaveGroup' as const, status: 'succeeded' as const }],
    alreadyAbsent: false,
    communityUnlinked: false,
    left: true,
    chatDeleted: false,
    managementMarkedLeft: true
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

function eventsRuntime(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  config?: Record<string, unknown> | undefined;
  setConfig?: ReturnType<typeof vi.fn> | undefined;
  enqueuePluginJob?: ReturnType<typeof vi.fn> | undefined;
}): Parameters<typeof cancelEventLifecycle>[0]['runtime'] {
  return {
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: input.rootDir,
      RUNTIME_BINDING_ID: 'runtime-1',
      piwigoCalendarPublicationSecret: 'test-calendar-publication-secret',
      OPERATOR_CONSOLE_PUBLIC_ORIGIN: 'https://operator.example'
    } as never,
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
    databases: input.registry,
    configFor: vi.fn().mockResolvedValue(parseEventsConfig(input.config ?? { enabled: true, timezone: 'Europe/Lisbon' })),
    setConfig: input.setConfig ?? vi.fn().mockResolvedValue(undefined),
    enqueuePluginJob: input.enqueuePluginJob ?? vi.fn().mockResolvedValue(undefined)
  };
}

function eventRecoveryRuntimeContext(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  config?: ReturnType<typeof parseEventsConfig> | undefined;
  queueAdd?: ReturnType<typeof vi.fn> | undefined;
  overrides?: Partial<PluginRuntimeContext> | undefined;
}): PluginRuntimeContext {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    eventsManifest.messageNamespace,
    eventsManifest.defaultMessages
  );
  const config = input.config ?? parseEventsConfig({
    enabled: true,
    timezone: 'Europe/Lisbon'
  });
  return bindHostPluginJobs({
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: input.rootDir
    } as never,
    logger,
    audit: { record: vi.fn().mockResolvedValue(undefined) },
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
    databases: input.registry,
    queue: { add: input.queueAdd ?? vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    configFor: vi.fn().mockResolvedValue(config),
    enabledFor: vi.fn().mockResolvedValue(true),
    transportProviderReady: vi.fn().mockResolvedValue(true),
    ...input.overrides
  });
}

function adoptionContext(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  config?: Record<string, unknown> | undefined;
  botCapabilitiesFor?: PluginCommandContext['botCapabilitiesFor'] | undefined;
  getGroupMetadataSnapshot?: PluginCommandContext['getGroupMetadataSnapshot'] | undefined;
  getCommunityLinkedGroups?: PluginCommandContext['getCommunityLinkedGroups'] | undefined;
  communityGroupWidForScope?: PluginCommandContext['communityGroupWidForScope'] | undefined;
  getGroupInviteCode?: PluginCommandContext['getGroupInviteCode'] | undefined;
  pollVoteReadbackFor?: PluginCommandContext['pollVoteReadbackFor'] | undefined;
  registerManagedGroup?: PluginCommandContext['registerManagedGroup'] | undefined;
  enqueuePluginJob?: NonNullable<PluginCommandContext['enqueuePluginJob']> | undefined;
  resolveIdentityAddress?: NonNullable<PluginCommandContext['resolveIdentityAddress']> | undefined;
  resolveStableIdentityById?: NonNullable<PluginCommandContext['resolveStableIdentityById']> | undefined;
}): PluginCommandContext {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
  return bindHostPluginJobs({
    router: {} as never,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: input.rootDir,
      RUNTIME_BINDING_ID: 'runtime-1',
      piwigoCalendarPublicationSecret: 'test-calendar-publication-secret',
      OPERATOR_CONSOLE_PUBLIC_ORIGIN: 'https://operator.example'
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
    resolveIdentityAddress: input.resolveIdentityAddress ?? vi.fn(async (wid: string) =>
      identityAddressResolution(wid)
    ),
    resolveStableIdentityById: input.resolveStableIdentityById ?? vi.fn(async (identityId: string) =>
      identityAddressResolution('operator@c.us', ['operator@c.us'], 'operator@c.us', 'Operator', identityId)
    ),
    ...(input.botCapabilitiesFor ? { botCapabilitiesFor: input.botCapabilitiesFor } : {}),
    getGroupMetadataSnapshot: input.getGroupMetadataSnapshot ?? vi.fn(async (groupWid: string) =>
      groupWid === 'community@g.us'
        ? {
            chatId: groupWid,
            displayName: 'Community',
            isCommunity: true,
            metadataKeys: [],
            source: 'whatsmeow.GetGroupInfo' as const
          }
        : {
            chatId: groupWid,
            displayName: 'Bouldering in Sintra',
            linkedParent: 'community@g.us',
            isCommunity: false,
            isCommunityAnnounce: false,
            metadataKeys: [],
            source: 'whatsmeow.GetGroupInfo' as const
          }
    ),
    getCommunityLinkedGroups: input.getCommunityLinkedGroups ?? vi.fn().mockResolvedValue([
      { chatId: 'event-group@g.us', displayName: 'Bouldering in Sintra' }
    ]),
    communityGroupWidForScope: input.communityGroupWidForScope ?? vi.fn().mockResolvedValue('community@g.us'),
    ...(input.getGroupInviteCode ? { getGroupInviteCode: input.getGroupInviteCode } : {}),
    ...(input.pollVoteReadbackFor ? { pollVoteReadbackFor: input.pollVoteReadbackFor } : {}),
    ...(input.registerManagedGroup ? { registerManagedGroup: input.registerManagedGroup } : {})
  }, true);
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

function pollVote(
  pollWaMsgId: string,
  voterWid: string,
  optionName: string,
  optionNumber: number,
  optionId?: string | undefined,
  voterIdentityId = `identity:${voterWid}`,
  overrides: Partial<PluginPollVote> = {}
): PluginPollVote {
  return {
    sourceWaMsgId: `vote:${pollWaMsgId}:${voterWid}`,
    pollWaMsgId,
    pollChatId: 'announce@g.us',
    voterIdentityId,
    voterWid,
    selectedOptions: [{ name: optionName, number: optionNumber, ...(optionId ? { id: optionId } : {}) }],
    selectedOptionIds: optionId ? [optionId] : [],
    selectedOptionNames: [optionName],
    selectedOptionNumbers: [optionNumber],
    interactedAt: new Date('2000-01-01T00:00:00.000Z'),
    receivedAt: new Date('2000-01-01T00:00:01.000Z'),
    ...overrides
  };
}

function eventFixture(
  overrides: Partial<StoredEventRecord> = {}
): NewStoredEventRecord & StoredEventRecord {
  const calendarId = overrides.calendarId === undefined ? 'events' : overrides.calendarId;
  const startsAt = overrides.startsAtUtc ?? overrides.startsAt ?? '2026-07-11T08:30:00.000Z';
  const durationMinutes = overrides.calendarDurationMinutes ?? 180;
  const derivedEndsAt = new Date(new Date(startsAt).getTime() + durationMinutes * 60_000).toISOString();
  return {
    id: 'evt-fixture',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    eventStatus: 'active',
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
    eventLocation: {
      source: 'question',
      displayLabel: 'Sintra',
      resolvedLabel: 'Sintra, Lisbon, Portugal',
      latitude: 38.8029,
      longitude: -9.3817,
      timezone: 'Europe/Lisbon',
      query: 'Sintra',
      provider: 'OpenStreetMap contributors'
    },
    startsAt,
    localTime: overrides.localTime ?? '09:30',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-07-11T00:30:00.000Z',
    cleanupAt: '2026-07-13T08:30:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    calendarDurationMinutes: durationMinutes,
    calendarLocation: 'Sintra',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
    endsAt: overrides.endsAt ?? derivedEndsAt,
    lifecycleCompleteAt: overrides.lifecycleCompleteAt ?? overrides.endsAt ?? derivedEndsAt,
    spanKind: overrides.spanKind ?? 'day_trip',
    calendarId,
    calendarOwnershipStatus: calendarId ? 'assigned' : 'none',
    actorIdentityId: overrides.actorIdentityId ?? 'identity-alice',
    origin: overrides.origin ?? 'created',
    pollGeneration: overrides.pollGeneration ?? 1
  };
}

function simulateMigratedUnresolvedCalendarOwnership(
  db: ReturnType<typeof eventsDatabase>,
  eventId: string
): void {
  // Migration 028 is the sole production writer of unresolved ownership. Its
  // migration semantics have dedicated coverage; lifecycle tests inject the
  // same post-migration row state without duplicating that migration harness.
  db.exec('DROP TRIGGER event_records_require_immutable_calendar_ownership_update;');
  db.run(
    `UPDATE event_records
        SET calendar_id = NULL,
            calendar_ownership_status = 'unresolved'
      WHERE id = ?`,
    eventId
  );
  expect(getEvent(db, eventId)).toMatchObject({
    calendarId: null,
    calendarOwnershipStatus: 'unresolved'
  });
}

function pendingUnplannedEvent(
  db: ReturnType<typeof eventsDatabase>,
  overrides: Partial<StoredEventRecord> = {}
): StoredEventRecord {
  const intent = eventFixture({
    id: 'evt-unplanned-finalization',
    origin: 'unplanned',
    eventStatus: 'failed',
    groupLifecycleStatus: 'none',
    calendarStatus: 'hidden',
    pollWaMsgId: undefined,
    pollQuestion: undefined,
    pollOptions: [],
    eventLocation: undefined,
    subgroupChatId: undefined,
    subgroupTitle: undefined,
    ...overrides
  });
  insertEvent(db, intent);
  const recoveryGeneration = 'unplanned-finalization-seed';
  expect(claimInitialEventPreCreateProvisioningAttempt(db, {
    eventId: intent.id,
    scopeId: intent.scopeId,
    expectedUpdatedAt: intent.updatedAt,
    generation: recoveryGeneration,
    attempt: 1,
    claimedAt: '2026-07-01T00:00:01.000Z'
  })).toBe(true);
  const completedAt = '2026-08-06T20:00:00.000Z';
  const participants = {
    [intent.actorWid]: {
      statusCode: 200,
      isGroupCreator: false,
      isInviteV4Sent: false
    }
  };
  expect(checkpointClaimedEventProvisioningChild(db, {
    eventId: intent.id,
    scopeId: intent.scopeId,
    generation: recoveryGeneration,
    expectedAttempt: 1,
    nextAttempt: 1,
    subgroupChatId: 'unplanned-event-group@g.us',
    subgroupTitle: intent.groupTitle,
    participants,
    checkpointedAt: '2026-07-01T00:00:02.000Z'
  })).toBe(true);
  expect(markClaimedEventReadyForCommunityLink(db, {
    eventId: intent.id,
    scopeId: intent.scopeId,
    subgroupChatId: 'unplanned-event-group@g.us',
    subgroupTitle: intent.groupTitle,
    recoveryGeneration,
    recoveryAttempt: 1,
    closedAt: '2026-07-01T00:00:03.000Z',
    preparedAt: '2026-07-01T00:00:03.000Z'
  })).toBe(true);
  expect(completeUnplannedEventProvisioning(db, {
    eventId: intent.id,
    scopeId: intent.scopeId,
    subgroupChatId: 'unplanned-event-group@g.us',
    subgroupTitle: intent.groupTitle,
    participants,
    recoveryGeneration,
    recoveryAttempt: 1,
    recoveryNextRunAt: null,
    completedAt
  })).toBe(true);
  const event = getEvent(db, intent.id);
  if (!event) {
    throw new Error(`Expected pending unplanned event ${intent.id}.`);
  }
  return event;
}
