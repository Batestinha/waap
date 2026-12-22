import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../fixtures/historicalDatabase';
import type { PluginRuntimeContext } from '../../../../.cache/official-plugin-tests/community-events/src/runtime';
import type { PluginJobEvent } from '../../../../.cache/official-plugin-tests/community-events/src/runtime';
import type { PluginParticipantChangeEvent } from '../../../../.cache/official-plugin-tests/community-events/src/runtime';
import {
  parseEventsConfig,
  type EventProfile
} from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { renderIcs } from '../../../../.cache/official-plugin-tests/community-events/src/ics';
import {
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID,
  eventsDatabases,
  eventsManifest
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import { wakeStartTimeAgreementForParticipant } from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import { materializeEventLifecycle } from '../../../../.cache/official-plugin-tests/community-events/src/materialize';
import {
  handleEventStartTimeAgreementJob
} from '../../../../.cache/official-plugin-tests/community-events/src/startTimeAgreement';
import {
  claimEventStartTimeAgreement,
  createEventStartTimeAgreement,
  getEventStartTimeAgreement,
  saveClaimedEventStartTimeAgreement,
  wakeEventStartTimeAgreementForParticipant
} from '../../../../.cache/official-plugin-tests/community-events/src/startTimeAgreementStore';
import {
  eventsDatabase,
  getEvent,
  insertEvent,
  skipEventWeatherDelivery,
  type NewStoredEventRecord,
  type StoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  eventWeatherForecastJobRequests
} from '../../../../.cache/official-plugin-tests/community-events/src/weather';
import {
  POLL_ASSISTANT_AUTOMATION_SERVICE_ID,
  POLL_ASSISTANT_CANCEL_POLL_METHOD,
  POLL_ASSISTANT_ENSURE_POLL_METHOD,
  type PollAssistantEnsurePollInput
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/serviceApi';
import { runtimeContext as baseRuntimeContext } from './testUtils';
import { identityAddressResolution } from '../../../identityAddressTestDouble';

describe('Community Events start-time agreement', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('is opt-in and requires the configured start-time question to be optional', () => {
    const baseProfile = parseEventsConfig({}).eventProfiles[0]!;

    expect(baseProfile.startTimeAgreement).toMatchObject({
      enabled: false,
      voterDisclosure: 'named',
      bandVotingWindowMinutes: 60,
      exactTimeVotingWindowMinutes: 60
    });

    expect(() => parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        startTimeAgreement: { ...baseProfile.startTimeAgreement, enabled: true }
      }]
    })).toThrow(/start-time agreement requires the configured time question to be optional/);

    const enabledProfile = startTimeAgreementProfile('hidden');
    expect(enabledProfile.startTimeAgreement).toMatchObject({
      enabled: true,
      voterDisclosure: 'hidden'
    });
    expect(enabledProfile.questions.find((question) => question.key === 'startTime')?.required).toBe(false);
  });

  it.each(['pending_subgroup', 'band_open', 'applying'] as const)('cancels a recovered multi-day agreement at %s without requesting or applying a time', async (status) => {
    vi.useFakeTimers();
    const now = new Date('2026-08-22T10:00:00.000Z');
    vi.setSystemTime(now);
    const profile = startTimeAgreementProfile('named');
    const config = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon', eventProfiles: [profile] });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-multi-day-no-agreement-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = {
      ...dateOnlyEventRecord(),
      spanKind: 'multi_day' as const,
      endsAt: '2026-08-25T22:59:00.000Z',
      lifecycleCompleteAt: '2026-08-25T23:00:00.000Z',
      cleanupAt: '2026-08-27T23:00:00.000Z',
      calendarDurationMinutes: 3 * 24 * 60 - 1
    };
    insertEvent(db, event);
    createEventStartTimeAgreement(db, { eventId: event.id, profile, createdAt: now.toISOString() });
    db.run('UPDATE event_start_time_agreements SET status = ? WHERE event_id = ?', status, event.id);
    const before = getEvent(db, event.id);
    const serviceCall = vi.fn(async (_input: PluginServiceCallInput) => ({ status: 'cancelled' }));
    const context = startTimeRuntimeContext(registry, config, serviceCall, ['bot@c.us', 'diogo@c.us', 'participant@c.us']);

    const actions = await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));

    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({ status: 'cancelled', lastError: 'multi_day_event' });
    expect(getEvent(db, event.id)).toEqual(before);
    expect(serviceCall).toHaveBeenCalled();
    expect(serviceCall.mock.calls.every(([call]) => call.method === POLL_ASSISTANT_CANCEL_POLL_METHOD)).toBe(true);
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'message.sendText' }));
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'plugin.enqueueJob' }));
    serviceCall.mockClear();
    expect(await handleEventStartTimeAgreementJob(context, startTimeJob(event.id))).toEqual([]);
    expect(serviceCall).not.toHaveBeenCalled();
  });

  it('keeps an omitted-time event active through local end-of-day and schedules its weather forecast', () => {
    const profile = startTimeAgreementProfile('named', true);
    const materialized = materializeEventLifecycle({
      profile,
      answers: {
        profileId: profile.id,
        answers: {
          place: 'Praia da Califórnia',
          startDate: '2026-08-23',
          style: 'Bloco'
        },
        startsAt: new Date('2026-08-22T23:00:00.000Z'),
        spanKind: 'day_trip',
        localDate: '2026-08-23'
      },
      timezone: 'Europe/Lisbon',
      locale: 'pt-PT',
      creatorDisplayName: 'Bruno Lopes',
      eventLocation: {
        source: 'question',
        displayLabel: 'Praia da Califórnia',
        resolvedLabel: 'Praia da Califórnia, Sesimbra',
        latitude: 38.4437,
        longitude: -9.1011,
        timezone: 'Europe/Lisbon',
        query: 'Praia da Califórnia',
        provider: 'nominatim'
      }
    });

    expect(materialized.localTime).toBeUndefined();
    expect(materialized.endsAt.toISOString()).toBe('2026-08-23T03:00:00.000Z');
    expect(materialized.lifecycleCompleteAt.toISOString()).toBe('2026-08-23T23:00:00.000Z');
    expect(materialized.cleanupAt.toISOString()).toBe('2026-08-25T23:00:00.000Z');

    const event = storedDateOnlyEvent(materialized);
    const ics = renderIcs([event], new Date('2026-08-20T12:00:00.000Z'));
    expect(ics).toContain('DTSTART;VALUE=DATE:20260823');
    expect(ics).toContain('DTEND;VALUE=DATE:20260824');
    expect(ics).toContain('STATUS:TENTATIVE');
    expect(ics).not.toContain('STATUS:CONFIRMED');
    expect(eventWeatherForecastJobRequests({
      event,
      profile,
      now: new Date('2026-08-22T10:00:00.000Z')
    })).toEqual([expect.objectContaining({
      jobName: EVENTS_JOBS.weatherForecast,
      payload: expect.objectContaining({
        eventId: event.id,
        deliveryKind: 'forecast.poll-close'
      })
    }), expect.objectContaining({
      runAt: new Date('2026-08-23T06:00:00.000Z'),
      payload: expect.objectContaining({ deliveryKind: 'forecast.daily.2026-08-23' })
    })]);
  });

  it('keeps Poll Assistant paused until a due creation-time forecast is terminal', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-08-22T10:00:00.000Z');
    vi.setSystemTime(now);
    const profile = startTimeAgreementProfile('named', true);
    const config = parseEventsConfig({
      enabled: true,
      timezone: 'Europe/Lisbon',
      eventProfiles: [profile]
    });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-gates-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    event.closeAt = '2026-08-22T09:00:00.000Z';
    event.eventLocation = {
      source: 'question',
      displayLabel: 'Praia da Califórnia',
      resolvedLabel: 'Praia da Califórnia, Sesimbra',
      latitude: 38.4437,
      longitude: -9.1011,
      timezone: 'Europe/Lisbon',
      query: 'Praia da Califórnia',
      provider: 'nominatim'
    };
    insertEvent(db, event);
    createEventStartTimeAgreement(db, {
      eventId: event.id,
      profile,
      createdAt: now.toISOString()
    });
    const serviceCall = vi.fn();
    const context = startTimeRuntimeContext(registry, config, serviceCall, []);

    const weatherActions = await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));

    expect(weatherActions[0]).toMatchObject({
      type: 'plugin.enqueueJob',
      jobName: EVENTS_JOBS.weatherForecast,
      abortBatchOnFailure: true
    });
    expect(serviceCall).not.toHaveBeenCalled();
    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'pending_subgroup',
      lastError: 'waiting_for_weather'
    });

    skipEventWeatherDelivery(db, {
      eventId: event.id,
      eventUpdatedAt: event.updatedAt,
      kind: 'forecast.poll-close',
      scheduleKind: 'poll-close',
      scheduledAt: event.closeAt,
      reason: 'terminal-test-skip',
      skippedAt: now.toISOString()
    });
    vi.setSystemTime(new Date('2026-08-22T10:00:30.000Z'));
    await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));

    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'pending_subgroup',
      nextRunAt: '2026-08-22T23:00:00.000Z',
      lastError: 'waiting_for_participant'
    });
  });

  it('waits without starting a ballot when no other participant is present and fails closed on the event day', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-08-22T10:00:00.000Z');
    vi.setSystemTime(now);
    const profile = startTimeAgreementProfile('named');
    const config = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon', eventProfiles: [profile] });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-participant-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    insertEvent(db, event);
    createEventStartTimeAgreement(db, { eventId: event.id, profile, createdAt: now.toISOString() });
    const serviceCall = vi.fn();
    const context = startTimeRuntimeContext(registry, config, serviceCall, ['bot@c.us', 'diogo@c.us']);

    await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));

    expect(serviceCall).not.toHaveBeenCalled();
    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'pending_subgroup',
      nextRunAt: '2026-08-22T23:00:00.000Z',
      lastError: 'waiting_for_participant'
    });

    vi.setSystemTime(new Date('2026-08-22T23:00:00.000Z'));
    const actions = await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));

    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'blocked',
      lastError: 'event_day_arrived_without_time'
    });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'diogo@c.us',
      text: expect.stringContaining(`/event edit ${event.id}`)
    }));
    expect(serviceCall).toHaveBeenCalledTimes(4);
    expect(serviceCall.mock.calls.every(([request]) => request.method === 'cancelPoll')).toBe(true);
  });

  it('durably wakes participant readiness when a non-bot, non-organizer member joins', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-08-22T10:00:00.000Z');
    vi.setSystemTime(now);
    const profile = startTimeAgreementProfile('named');
    const config = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon', eventProfiles: [profile] });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-wakeup-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    insertEvent(db, event);
    createEventStartTimeAgreement(db, { eventId: event.id, profile, createdAt: now.toISOString() });
    const context = startTimeRuntimeContext(registry, config, vi.fn(), []);
    await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));
    const joinedAt = new Date('2026-08-22T10:05:00.000Z');

    const actions = wakeStartTimeAgreementForParticipant(context, {
      pluginId: EVENTS_PLUGIN_ID,
      scopeId: event.scopeId,
      groupId: event.groupId,
      groupWid: event.groupWid,
      receivedAt: joinedAt,
      eventId: 'participant-event-1',
      chatId: event.subgroupChatId!,
      occurredAt: joinedAt,
      affectedIdentities: [{
        identityId: 'identity-guest',
        sourceWid: 'guest@c.us',
        deliveryChatId: 'guest@c.us',
        canonicalWid: 'guest@c.us',
        mentionWid: 'guest@c.us',
        addressBookWid: 'guest@c.us'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'join'
    } satisfies PluginParticipantChangeEvent);

    expect(actions[0]).toMatchObject({
      type: 'plugin.enqueueJob',
      jobName: EVENTS_JOBS.startTimeAgreement,
      runAt: joinedAt,
      payload: { eventId: event.id }
    });
    expect(getEventStartTimeAgreement(db, event.id)?.nextRunAt).toBe(joinedAt.toISOString());
  });

  it('preserves a participant wake-up that races with an active readiness lease', async () => {
    const now = new Date('2026-08-22T10:00:00.000Z');
    const profile = startTimeAgreementProfile('named');
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-wakeup-race-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    insertEvent(db, event);
    createEventStartTimeAgreement(db, { eventId: event.id, profile, createdAt: now.toISOString() });
    const claimed = claimEventStartTimeAgreement(db, { eventId: event.id, now });
    expect(claimed?.leaseToken).toBeTruthy();
    const joinedAt = new Date(now.getTime() + 1_000);

    wakeEventStartTimeAgreementForParticipant(db, {
      eventId: event.id,
      wokenAt: joinedAt.toISOString()
    });
    saveClaimedEventStartTimeAgreement(db, claimed!, {
      now,
      nextRunAt: new Date('2026-08-22T23:00:00.000Z')
    });

    expect(getEventStartTimeAgreement(db, event.id)?.nextRunAt).toBe(joinedAt.toISOString());
  });

  it('opens the first participant round as a private rolling-electorate ballot with configured disclosure and bot tiebreaking', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-22T10:00:00.000Z'));
    const profile = startTimeAgreementProfile('hidden');
    const config = parseEventsConfig({
      enabled: true,
      timezone: 'Europe/Lisbon',
      eventProfiles: [profile]
    });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-agreement-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    insertEvent(db, event);
    createEventStartTimeAgreement(db, {
      eventId: event.id,
      profile,
      createdAt: '2026-08-22T10:00:00.000Z'
    });

    let ensuredDefinition: PollAssistantEnsurePollInput['definition'] | undefined;
    let resolvedClosesAt: string | null = null;
    const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
      const input = request.input as PollAssistantEnsurePollInput;
      if (request.method === POLL_ASSISTANT_ENSURE_POLL_METHOD) {
        ensuredDefinition = input.definition;
      }
      const definition = ensuredDefinition!;
      const lifecycle = {
        sourcePluginId: EVENTS_PLUGIN_ID,
        sourceIdempotencyKey: input.sourceIdempotencyKey,
        organizerIdentityId: event.actorIdentityId,
        groupWid: input.groupWid,
        pollId: 'poll-start-time-band',
        roundId: 'round-start-time-band',
        pollStatus: 'active' as const,
        roundStatus: 'open' as const,
        ballotDelivery: definition.ballotDelivery,
        voterDisclosure: definition.voterDisclosure,
        electorate: definition.electorate,
        publicationNotBefore: '2026-08-22T10:00:00.000Z',
        activationDeadlineAt: '2026-08-22T12:00:00.000Z',
        activatedAt: null,
        closesAt: resolvedClosesAt,
        workingHoursPolicy: {
          timezone: 'Europe/Lisbon',
          workingHours: {
            enabled: true,
            windows: [
              { days: [0, 1, 2, 3, 4], start: '12:00', end: '23:00' },
              { days: [5, 6], start: '12:00', end: '01:00' }
            ]
          },
          bypassWorkingHours: false
        },
        workingHoursOverrideAt: null,
        options: definition.options
      };
      return request.method === POLL_ASSISTANT_ENSURE_POLL_METHOD
        ? { kind: 'created' as const, ...lifecycle }
        : { kind: 'found' as const, ...lifecycle, outcome: { kind: 'open' as const } };
    });
    const context = startTimeRuntimeContext(registry, config, serviceCall);
    const job = startTimeJob(event.id);

    await handleEventStartTimeAgreementJob(context, job);
    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'band_open',
      nextRunAt: '2026-08-22T10:00:30.000Z'
    });
    expect(getEventStartTimeAgreement(db, event.id)?.bandClosesAt).toBeUndefined();

    vi.setSystemTime(new Date('2026-08-22T10:00:30.000Z'));
    await handleEventStartTimeAgreementJob(context, job);

    expect(serviceCall).toHaveBeenCalledTimes(2);
    const request = serviceCall.mock.calls[0]![0];
    expect(request).toMatchObject({
      serviceId: POLL_ASSISTANT_AUTOMATION_SERVICE_ID,
      method: POLL_ASSISTANT_ENSURE_POLL_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity-diogo',
      groupWid: 'event-subgroup@g.us'
    });
    expect((request.input as PollAssistantEnsurePollInput).definition).toMatchObject({
      purpose: 'decide',
      closing: {
        kind: 'deadline',
        deadline: {
          mode: 'after_first_non_creator_response',
          durationMinutes: 60,
          activationTimeoutMinutes: 120,
          activationCutoffAt: '2026-08-22T21:55:00.000Z'
        }
      },
      quorum: { kind: 'none' },
      electorate: { kind: 'group_members_until_cutoff' },
      ballotDelivery: 'private',
      voterDisclosure: 'hidden',
      rule: { kind: 'plurality' },
      tiePolicy: { kind: 'random_draw' }
    });
    expect((request.input as PollAssistantEnsurePollInput).definition.options.map((option) => option.id))
      .toEqual(['morning', 'afternoon', 'evening']);
    expect((request.input as PollAssistantEnsurePollInput).workingHoursTimezone)
      .toBe('Europe/Lisbon');
    expect((request.input as PollAssistantEnsurePollInput).bypassWorkingHours).toBeUndefined();
    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'band_open',
      bandPollId: 'poll-start-time-band'
    });

    resolvedClosesAt = '2026-08-22T11:01:00.000Z';
    vi.setSystemTime(new Date('2026-08-22T10:01:00.000Z'));
    await handleEventStartTimeAgreementJob(context, job);
    expect(getEventStartTimeAgreement(db, event.id)).toMatchObject({
      status: 'band_open',
      bandClosesAt: resolvedClosesAt,
      nextRunAt: '2026-08-22T11:01:15.000Z'
    });
  });

  it('applies a localized agreed time while preserving the original attendance ballot labels', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-08-22T10:00:00.000Z');
    vi.setSystemTime(now);
    const baseProfile = startTimeAgreementProfile('named');
    const profile = parseEventsConfig({
      eventProfiles: [{
        ...baseProfile,
        poll: {
          ...baseProfile.poll,
          options: baseProfile.poll.options.map((option) => ({
            ...option,
            label: `{{#if startTime}}{{else}}${option.id} pending{{/if}}`
          }))
        }
      }]
    }).eventProfiles[0]!;
    const config = parseEventsConfig({
      enabled: true,
      timezone: 'Europe/Lisbon',
      eventProfiles: [profile]
    });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-apply-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    event.pollOptions = [
      { id: 'going', label: 'Vou — votação original', responseClassId: 'event_group_member' },
      { id: 'ride', label: 'Preciso de boleia — votação original', responseClassId: 'event_group_member' }
    ];
    insertEvent(db, event);
    createEventStartTimeAgreement(db, {
      eventId: event.id,
      profile,
      createdAt: now.toISOString()
    });
    db.run(
      `UPDATE event_start_time_agreements
          SET status = 'applying', winning_band = 'afternoon', resolved_local_time = '17:00',
              resolved_at = ?, next_run_at = ?
        WHERE event_id = ?`,
      now.toISOString(),
      now.toISOString(),
      event.id
    );
    const context = startTimeRuntimeContext(registry, config, vi.fn());
    const ptMessages: Record<string, string> = {
      'official.community-events.profile.climbing.poll.titleTemplate': '{style} em {place}: {weekday}, {dd}-{mm}-{yy}{{#if startTime}}, {hour}h{minute}{{/if}} Por: {creatorDisplayName}',
      'official.community-events.profile.climbing.group.titleTemplate': '{style} em {place}: {weekday}, {dd}-{mm}-{yy}{{#if startTime}}, {hour}h{minute}{{/if}}'
    };
    const translate = (key: string, params: Record<string, unknown> = {}) => (
      ptMessages[key] ?? eventsManifest.defaultMessages?.[key] ?? key
    ).replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (token: string, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : token
    );
    vi.spyOn(context.i18n, 'resolveIdentityLocale').mockResolvedValue({
      locale: 'en',
      source: 'DEFAULT',
      languagePackScopes: []
    });
    vi.spyOn(context.i18n, 'resolveScopeLocale').mockResolvedValue({
      locale: 'pt-PT', source: 'SCOPE', subjectId: event.scopeId, languagePackScopes: []
    });
    vi.spyOn(context.i18n, 'translatorForIdentity').mockResolvedValue(translate);

    const actions = await handleEventStartTimeAgreementJob(context, startTimeJob(event.id));
    const updated = getEvent(db, event.id);

    expect(getEventStartTimeAgreement(db, event.id)?.status).toBe('applied');
    expect(updated?.pollOptions).toEqual(event.pollOptions);
    expect(updated?.pollQuestion).toBe(
      'Bloco em Praia da Califórnia: dom, 23-08-26, 17h00 Por: Bruno Lopes'
    );
    expect(updated?.groupTitle).toBe('Bloco em Praia da Califórnia: dom, 23-08-26, 17h00');
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'event-subgroup@g.us'
    }));
  });

  it('applies an agreed time to an event that never had an attendance poll', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-08-22T10:00:00.000Z');
    vi.setSystemTime(now);
    const profile = startTimeAgreementProfile('named');
    const config = parseEventsConfig({
      enabled: true,
      timezone: 'Europe/Lisbon',
      eventProfiles: [profile]
    });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-start-time-no-poll-'));
    roots.push(rootDir);
    const registry = await database(rootDir);
    registries.push(registry);
    const db = eventsDatabase(registry);
    const event = dateOnlyEventRecord();
    event.pollQuestion = undefined;
    event.pollOptions = [];
    insertEvent(db, event);
    createEventStartTimeAgreement(db, { eventId: event.id, profile, createdAt: now.toISOString() });
    db.run(
      `UPDATE event_start_time_agreements
          SET status = 'applying', winning_band = 'afternoon', resolved_local_time = '15:00',
              resolved_at = ?, next_run_at = ?
        WHERE event_id = ?`,
      now.toISOString(),
      now.toISOString(),
      event.id
    );

    const actions = await handleEventStartTimeAgreementJob(
      startTimeRuntimeContext(registry, config, vi.fn()),
      startTimeJob(event.id)
    );
    const updated = getEvent(db, event.id);

    expect(getEventStartTimeAgreement(db, event.id)?.status).toBe('applied');
    expect(updated?.localTime).toBe('15:00');
    expect(updated?.pollQuestion).toBeUndefined();
    expect(updated?.pollOptions).toEqual([]);
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'event-subgroup@g.us'
    }));
  });
});

function startTimeAgreementProfile(
  voterDisclosure: 'named' | 'hidden',
  weatherEnabled = false
): EventProfile {
  const baseProfile = parseEventsConfig({}).eventProfiles[0]!;
  return parseEventsConfig({
    eventProfiles: [{
      ...baseProfile,
      questions: baseProfile.questions.map((question) => question.key === 'startTime'
        ? { ...question, required: false }
        : question),
      startTimeAgreement: {
        ...baseProfile.startTimeAgreement,
        enabled: true,
        voterDisclosure
      },
      weather: {
        ...baseProfile.weather,
        enabled: weatherEnabled
      }
    }]
  }).eventProfiles[0]!;
}

async function database(rootDir: string): Promise<PluginDatabaseRegistry> {
  const options = {
    rootDir,
    whatsAppAccountId: 'profile-1',
    pluginId: EVENTS_PLUGIN_ID,
    declarations: eventsDatabases
  };
  await migratePluginDatabases({
    ...options,
    packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
  });
  const registry = createPluginDatabaseRegistry(options);
  return registry;
}

function startTimeRuntimeContext(
  registry: PluginDatabaseRegistry,
  config: ReturnType<typeof parseEventsConfig>,
  serviceCall: ReturnType<typeof vi.fn>,
  participantWids: string[] = ['bot@c.us', 'participant@c.us']
): PluginRuntimeContext {
  return {
    ...baseRuntimeContext({
      pluginId: EVENTS_PLUGIN_ID,
      manifest: eventsManifest,
      configFor: vi.fn().mockResolvedValue(config)
    }),
    databases: registry,
    getAuthoritativeGroupParticipantSnapshot: vi.fn().mockResolvedValue({
      participants: participantWids.map((wid) => ({ wid, isAdmin: false, isSuperAdmin: false })),
      providerId: 'whatsmeow',
      observedAt: new Date(),
      botWid: 'bot@c.us'
    }),
    resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(
      wid,
      [wid],
      wid,
      undefined,
      wid === 'bot@c.us'
        ? 'identity-bot'
        : wid === 'diogo@c.us'
          ? 'identity-diogo'
          : `identity-${wid}`
    )),
    resolveStableIdentityById: vi.fn(async (identityId: string) => {
      if (identityId !== 'identity-diogo') {
        throw new Error(`Unknown identity ${identityId}`);
      }
      return identityAddressResolution('diogo@c.us', ['diogo@c.us'], 'diogo@c.us', 'Bruno Lopes', identityId);
    }),
    services: {
      call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
        serviceCall(request) as Promise<Output>
    }
  };
}

function startTimeJob(eventId: string): PluginJobEvent {
  return {
    pluginId: EVENTS_PLUGIN_ID,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'announcement@g.us',
    receivedAt: new Date(),
    jobName: EVENTS_JOBS.startTimeAgreement,
    payload: { eventId },
    runAt: new Date()
  };
}

function dateOnlyEventRecord(): NewStoredEventRecord & StoredEventRecord {
  return {
    id: 'evt-start-time-agreement',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'announcement@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_closed',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: 'identity-diogo',
    actorWid: 'diogo@c.us',
    actorLabel: 'Bruno Lopes',
    announcementGroupWid: 'announcement@g.us',
    pollWaMsgId: 'attendance-poll',
    pollGeneration: 1,
    pollQuestion: "Bloco em 'Praia da Califórnia': domingo, 23-08-26 Por: Bruno Lopes",
    pollOptions: [{ id: 'going', label: 'Vou', responseClassId: 'event_group_member' }],
    responseClasses: [{
      id: 'event_group_member',
      label: 'Event group member',
      includeInEventGroup: true,
      includeInAttendanceCount: true
    }],
    answers: {
      place: 'Praia da Califórnia',
      startDate: '2026-08-23',
      style: 'Bloco'
    },
    startsAt: '2026-08-22T23:00:00.000Z',
    startsAtUtc: '2026-08-22T23:00:00.000Z',
    endsAt: '2026-08-23T03:00:00.000Z',
    lifecycleCompleteAt: '2026-08-23T23:00:00.000Z',
    spanKind: 'day_trip',
    timezone: 'Europe/Lisbon',
    localDate: '2026-08-23',
    place: 'Praia da Califórnia',
    closeAt: '2026-08-22T15:00:00.000Z',
    cleanupAt: '2026-08-25T23:00:00.000Z',
    groupTitle: "Bloco em 'Praia da Califórnia': domingo, 23-08-26",
    calendarDurationMinutes: 240,
    calendarLocation: 'Praia da Califórnia',
    subgroupChatId: 'event-subgroup@g.us',
    subgroupTitle: "Bloco em 'Praia da Califórnia': domingo, 23-08-26",
    createdAt: '2026-08-22T09:00:00.000Z',
    updatedAt: '2026-08-22T09:00:00.000Z',
    closedAt: '2026-08-22T09:30:00.000Z'
  };
}

function storedDateOnlyEvent(
  materialized: ReturnType<typeof materializeEventLifecycle>
): StoredEventRecord {
  return {
    ...dateOnlyEventRecord(),
    pollQuestion: materialized.pollQuestion,
    answers: materialized.answers,
    ...(materialized.eventLocation ? { eventLocation: materialized.eventLocation } : {}),
    startsAt: materialized.startsAt.toISOString(),
    startsAtUtc: materialized.startsAt.toISOString(),
    endsAt: materialized.endsAt.toISOString(),
    lifecycleCompleteAt: materialized.lifecycleCompleteAt.toISOString(),
    localDate: materialized.localDate,
    ...(materialized.localTime ? { localTime: materialized.localTime } : {}),
    closeAt: materialized.closeAt.toISOString(),
    cleanupAt: materialized.cleanupAt.toISOString(),
    groupTitle: materialized.groupTitle,
    calendarDurationMinutes: materialized.calendarDurationMinutes,
    ...(materialized.calendarLocation ? { calendarLocation: materialized.calendarLocation } : {}),
    ...(materialized.calendarDescription ? { calendarDescription: materialized.calendarDescription } : {})
  };
}
