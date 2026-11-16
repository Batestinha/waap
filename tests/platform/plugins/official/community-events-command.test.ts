import { bindHostPluginJobs } from './testUtils';
import { enqueuePluginJob as enqueueHostPluginJob } from '../../../../src/platform/jobs/queue';
import type { PluginCommandContext } from '../../../../src/platform/pluginRuntime/types';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PollSelectionRule, type PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { resolveFlowStepInput } from '../../../../src/adminBot/flows/flowEngine';
import { resolveFlowStepInputForEngine } from '../../../../packages/plugin-sdk/src/flow-input';
import { createEventFlowDefinition, restoreEventFlowDefinition } from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { I18nService } from '../../../../src/platform/i18n';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import {
  ManagedCommunitySubgroupPreCreateError,
  ManagedCommunitySubgroupProvisioningError
} from '../../../../src/platform/pluginRuntime/runtime/pluginCommunityOperations';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { MockTransportAdapter } from '../../../support/transportTypes';
import {
  TransportCommunityLinkPreconditionError,
  TransportCommunitySubgroupPreCreateError,
  TransportProviderUnavailableError
} from '../../../../src/platform/transport/transportErrors';
import { eventsPlugin } from '../../../../.cache/official-plugin-tests/community-events/src';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  createEventsHooks,
  EVENT_QUEUE_HANDOFF_RECOVERY_SWEEP_MS,
  recoverEventQueueHandoffs
} from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import { eventJsonLogPath } from '../../../../.cache/official-plugin-tests/community-events/src/log';
import { eventsManifest, EVENTS_JOBS, EVENTS_PLUGIN_ID, eventsDatabases } from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import { materializeEventLifecycle } from '../../../../.cache/official-plugin-tests/community-events/src/materialize';
import { getEventStartTimeAgreement } from '../../../../.cache/official-plugin-tests/community-events/src/startTimeAgreementStore';
import { resumeEventProvisioning } from '../../../../.cache/official-plugin-tests/community-events/src/provisioningRecovery';
import {
  bindEventPollAssistantAttendanceLifecycle,
  eventsDatabase,
  getEvent,
  getEventAnnouncementDeliveryClaim,
  getEventEditRepair,
  getEventPollReplacement,
  getUnplannedEventFinalization,
  listEventsBySubgroupChatId,
  insertEvent,
  listCalendarEvents,
  listCreatedGroupParticipants,
  listEventAnnouncementMessages,
  markEventCleaned,
  newEventId,
  recordEventAnnouncementMessage,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
  COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
  COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
  COMMUNITY_SUBGROUPS_SERVICE_ID
} from '../../../../.cache/official-plugin-tests/community-subgroups/src/serviceApi';
import {
  POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
  POLL_ASSISTANT_LIFECYCLE_INSPECT_METHOD,
  POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
  type PollAssistantLifecycleEnsureInput
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/lifecycleServiceApi';
import {
  GEOCODER_RESOLVE_METHOD,
  GEOCODER_TIMEZONE_METHOD,
  GEOCODER_SERVICE_ID,
  type GeocodeOutput
} from '../../../../.cache/official-plugin-tests/geocoder/src/serviceApi';
import { MemoryPluginDataStore, normalizedMessage } from './testUtils';
import { identityAddressResolution } from '../../../identityAddressTestDouble';

function testIdentityId(wid: string): string {
  return `identity-${wid.split('@')[0]}`;
}

function testIdentityAddress(wid: string, aliases: string[] = [wid]) {
  return {
    ...identityAddressResolution(wid, aliases, wid),
    identityId: testIdentityId(wid)
  };
}

function testActor(
  wid: string,
  aliases: string[] = [wid],
  identityId = testIdentityId(wid)
) {
  return {
    wid,
    aliases,
    identityAddress: {
      ...identityAddressResolution(wid, aliases, wid),
      identityId
    },
    fromMe: false
  };
}

function testRequiredCreator(participantWid: string) {
  return {
    identityId: 'identity-creator',
    participantWid,
    evidenceDigest: 'a'.repeat(64)
  };
}

function testCandidateCreatorParticipant() {
  return {
    message: 'creator membership requires reconciliation',
    isGroupCreator: false,
    isInviteV4Sent: false,
    requiredCreatorMembershipStatus: 'initial_create_missing' as const
  };
}

describe('official.community-events command flow startup', () => {
  it('completes the current private questionnaire with location selection before dates', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-current-location-'));
    const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' }));
    try {
      const result = await harness.run('/event new', { chatId: 'group@g.us', senderWid: 'creator@lid', authorWid: 'creator@lid', context: 'group' });
      expect(result.commandConversation?.policy).toEqual({ kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' });
      const start = harness.flowEngine.startFlow.mock.calls[0]![0];
      const definition = start.definition;
      let state: Parameters<typeof resolveFlowStepInput>[1] = { currentStepId: definition.initialStepId, history: [], data: start.initialData };
      const visited: string[] = [];
      for (const answer of ['1', 'Sintra', '1', ...eventInputDateHoursFromNow(96), 'Bouldering', '1']) {
        visited.push(state.currentStepId);
        await definition.steps[state.currentStepId].promptMessageForState?.(state);
        const result = await resolveFlowStepInputForEngine(definition, state, answer);
        expect(['continue', 'complete'], JSON.stringify(result)).toContain(result.status);
        state = result.state;
      }
      expect(visited.indexOf('location-climbing')).toBeLessThan(visited.indexOf('q-climbing-startDate'));
      expect(state.currentStepId).toBe('confirm-climbing');
      harness.flowEngine.getSessionSnapshot.mockResolvedValue({ id: 'flow-session-1', flowType: definition.flowType, scopeId: 'scope-1', chatId: 'creator@lid', state });
      await flowCompletionHandler(harness.flowEngine, definition.flowType)({ flowSessionId: 'flow-session-1' }, harness.activeTransport);
      await completePublicationChoice(harness.flowEngine, harness.activeTransport, 'poll');
      expect(listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events')).toHaveLength(1);
    } finally {
      harness.registry.closeAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('explains an expired poll deadline when the creator answers the final choice late', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-final-deadline-'));
    const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' }));
    try {
      const { promptInput } = await harness.startLegacyEventFlowToLocationPrompt(48);
      await locationSelectionHandler(harness.flowEngine)({
        flowPromptId: 'location-prompt', purpose: 'official.community-events.location.select',
        subjectType: 'CommunityEventLocation', subjectId: promptInput.subjectId,
        voterIdentityId: 'identity-creator', voterWid: 'creator@lid',
        selectedOptions: [{ id: '0', label: 'Sintra, Lisbon, Portugal', number: 1 }], selectionRule: PollSelectionRule.SINGLE
      }, harness.activeTransport);
      const finalStart = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
      expect(finalStart.definition.flowType).toContain('.publish.');
      expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
      expect(harness.createSubgroupServiceCall).not.toHaveBeenCalled();
      vi.setSystemTime(new Date(Date.parse(finalStart.initialData.__eventPublication.closeAt) + 1));
      await completePublicationChoice(harness.flowEngine, harness.activeTransport, 'poll');
      const stored = eventsDatabase(harness.registry).get<{ origin: string }>('SELECT origin FROM event_records');
      expect(stored?.origin).toBe('unplanned');
      expect(harness.activeTransport.sentMessages.some(entry => sentTextIncludes(entry, 'poll deadline'))).toBe(true);
      expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
    } finally { harness.registry.closeAll(); rmSync(rootDir, { recursive: true, force: true }); vi.useRealTimers(); }
  });

  it.each([
    { spanKind: 'day_trip', pollPhase: 'poll' },
    { spanKind: 'day_trip', pollPhase: 'unplanned' },
    { spanKind: 'multi_day', pollPhase: 'poll' },
    { spanKind: 'multi_day', pollPhase: 'unplanned' }
  ] as const)('creates a future $spanKind event using the selected $pollPhase route', async ({ spanKind, pollPhase }) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-multi-day-route-'));
    try {
      const profile = parseEventsConfig({}).eventProfiles[0]!;
      const harness = await createCreationHarness(rootDir, parseEventsConfig({
        enabled: true,
        timezone: 'America/New_York',
        eventProfiles: [{
          ...profile,
          questions: profile.questions.map((question) => question.key === profile.startsAtTimeQuestionKey ? { ...question, required: false } : question),
          startTimeAgreement: { ...profile.startTimeAgreement, enabled: true }
        }]
      }));
      try {
        await harness.completeEventFlow(96, { spanKind, pollPhase });
        const events = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ spanKind, origin: pollPhase === 'poll' ? 'created' : 'unplanned', timezone: 'Europe/Lisbon', eventLocation: { timezone: 'Europe/Lisbon' } });
        expect(harness.flowEngine.startFlow.mock.calls[0]?.[0].definition.steps).not.toHaveProperty('event-timezone');
        if (spanKind === 'multi_day') expect(events[0]?.localTime).toBeUndefined();
        else expect(events[0]?.localTime).toBeTruthy();
        expect(getEventStartTimeAgreement(eventsDatabase(harness.registry), events[0]!.id)).toBeUndefined();
        if (pollPhase === 'unplanned') {
          expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
          expect(harness.createSubgroupServiceCall).toHaveBeenCalledWith(expect.objectContaining({ method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD }));
        } else {
          expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalled();
          expect(harness.createSubgroupServiceCall).not.toHaveBeenCalled();
        }
      } finally { harness.registry.closeAll(); }
    } finally { rmSync(rootDir, { recursive: true, force: true }); }
  });

  it.each([true, false])('resumes a legacy location selection with an inferred timezone available=%s', async (available) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-legacy-location-timezone-'));
    const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true, timezone: 'America/New_York' }));
    try {
      const originalCall = harness.pluginServiceCall.getMockImplementation()!;
      harness.pluginServiceCall.mockImplementation(async (request) => {
        if (request.serviceId === GEOCODER_SERVICE_ID && request.method === GEOCODER_TIMEZONE_METHOD) {
          return available ? { timezone: 'Europe/Lisbon', candidates: ['Europe/Lisbon'] } : { timezone: null, candidates: [] };
        }
        if (request.serviceId === GEOCODER_SERVICE_ID && request.method === GEOCODER_RESOLVE_METHOD) {
          const result = sintraGeocodeOutput();
          return geocoderResolution(request, { ...result, results: result.results.map(({ timezone: _timezone, ...place }) => place) });
        }
        return originalCall(request);
      });
      await harness.completeEventFlow(96);
      const events = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events');
      expect(events).toHaveLength(available ? 1 : 0);
      if (available) expect(events[0]).toMatchObject({ timezone: 'Europe/Lisbon', eventLocation: { timezone: 'Europe/Lisbon' } });
      else expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
      expect(harness.pluginServiceCall).toHaveBeenCalledWith(expect.objectContaining({
        serviceId: GEOCODER_SERVICE_ID, method: GEOCODER_TIMEZONE_METHOD,
        scopeId: 'scope-1', input: { latitude: 38.8029, longitude: -9.3817 }
      }));
    } finally {
      harness.registry.closeAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each(['selected', 'wrong_actor', 'no_longer_open'] as const)('disambiguates creator polls and rechecks the selected event (%s)', async (outcome) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-manual-poll-close-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const first = insertEventFixture(db, { id: 'evt-first', pollWaMsgId: 'poll-first', groupTitle: 'Sintra trip' });
        const second = insertEventFixture(db, { id: 'evt-second', pollWaMsgId: 'poll-second', groupTitle: 'Cascais trip' });
        insertEventFixture(db, { id: 'evt-other', actorIdentityId: 'identity-other', pollWaMsgId: 'poll-other' });
        const message = { context: 'private' as const, chatId: 'creator@lid', senderWid: 'creator@lid' };
        await harness.run('/event poll close', message);
        const prompt = harness.flowEngine.promptChoice.mock.calls.at(-1)![0];
        expect(prompt.question).toBe(eventsManifest.defaultMessages['official.community-events.pollClose.select']);
        expect(prompt.options.map((option: { id: string }) => option.id).sort()).toEqual([first, second]);
        expect(harness.enqueuePluginJob).not.toHaveBeenCalled();
        if (outcome === 'no_longer_open') db.run("UPDATE event_records SET group_lifecycle_status = 'poll_closed' WHERE id = ?", first);
        await eventEditSelectionHandler(harness.flowEngine)({
          flowPromptId: 'close-selection', subjectId: prompt.subjectId,
          voterIdentityId: outcome === 'wrong_actor' ? 'identity-other' : 'identity-creator',
          voterWid: 'creator@lid', selectedOptions: [{ id: first, label: 'Sintra trip', number: 1 }]
        }, harness.activeTransport);
        if (outcome === 'selected') {
          const confirmation = harness.flowEngine.promptChoice.mock.calls.at(-1)![0];
          expect(confirmation.subjectId).not.toBe(prompt.subjectId);
          expect(confirmation.options.map((option: { id: string }) => option.id)).toEqual(['confirm', 'cancel']);
          await eventEditSelectionHandler(harness.flowEngine)({
            flowPromptId: 'close-confirmation', subjectId: confirmation.subjectId,
            voterIdentityId: 'identity-creator', voterWid: 'creator@lid',
            selectedOptions: [{ id: 'confirm', label: 'Yes, close this poll', number: 1 }]
          }, harness.activeTransport);
        }
        expect(getEvent(db, second)?.pollCloseCutoffAt).toBeUndefined();
        if (outcome === 'selected') {
          expect(getEvent(db, first)).toMatchObject({ closeAt: new Date().toISOString(), pollCloseCutoffAt: new Date().toISOString() });
          expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({ jobName: EVENTS_JOBS.close, payload: { eventId: first, pollGeneration: 1, pollWaMsgId: 'poll-first' } }));
        } else {
          expect(getEvent(db, first)?.pollCloseCutoffAt).toBeUndefined();
          expect(harness.enqueuePluginJob).not.toHaveBeenCalled();
        }
      } finally { harness.registry.closeAll(); }
    } finally { vi.useRealTimers(); rmSync(rootDir, { recursive: true, force: true }); }
  });

  it.each(['day_trip', 'multi_day'] as const)('closes a %s poll by title, preserves the cutoff on retries, and rejects another identity', async (spanKind) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-manual-close-retry-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupTitle: 'Cascais climbing', spanKind,
          ...(spanKind === 'multi_day' ? { calendarDurationMinutes: 48 * 60 } : {})
        });
        const denied = await harness.run(`/event poll close ${eventId}`, { senderWid: 'other@c.us' });
        expect(denied.response).toMatchObject({ text: eventsManifest.defaultMessages['official.community-events.pollClose.permissionDenied'] });
        expect(getEvent(db, eventId)?.pollCloseCutoffAt).toBeUndefined();
        harness.enqueuePluginJob.mockRejectedValueOnce(new Error('queue unavailable'));
        await harness.run('/event poll close Cascais climbing', { senderWid: 'creator@lid' });
        const firstConfirmation = harness.flowEngine.promptChoice.mock.calls.at(-1)![0];
        await eventEditSelectionHandler(harness.flowEngine)({
          flowPromptId: 'close-confirmation-first', subjectId: firstConfirmation.subjectId,
          voterIdentityId: 'identity-creator', voterWid: 'creator@lid',
          selectedOptions: [{ id: 'confirm', label: 'Yes, close this poll', number: 1 }]
        }, harness.activeTransport);
        const cutoff = getEvent(db, eventId)?.pollCloseCutoffAt;
        expect(cutoff).toBe(new Date().toISOString());
        vi.setSystemTime(new Date('2026-07-10T12:05:00Z'));
        await harness.run(`/event poll close ${eventId}`, { senderWid: 'creator@lid' });
        const secondConfirmation = harness.flowEngine.promptChoice.mock.calls.at(-1)![0];
        await eventEditSelectionHandler(harness.flowEngine)({
          flowPromptId: 'close-confirmation-second', subjectId: secondConfirmation.subjectId,
          voterIdentityId: 'identity-creator', voterWid: 'creator@lid',
          selectedOptions: [{ id: 'confirm', label: 'Yes, close this poll', number: 1 }]
        }, harness.activeTransport);
        expect(getEvent(db, eventId)?.pollCloseCutoffAt).toBe(cutoff);
        expect(harness.enqueuePluginJob).toHaveBeenCalledTimes(2);
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        expect(harness.flowEngine.promptChoice).toHaveBeenCalledTimes(2);
      } finally { harness.registry.closeAll(); }
    } finally { vi.useRealTimers(); rmSync(rootDir, { recursive: true, force: true }); }
  });

  it('declares every plugin-handled cancellation workflow in the plugin manifest', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-cancellation-manifest-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        expect(harness.cancellationRegistrations.map((registration) => registration.workflowId).sort())
          .toEqual(eventsManifest.cancellation.workflows
            .filter((workflow) => workflow.mode === 'plugin-handler')
            .map((workflow) => workflow.id)
            .sort());
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('shows usage for bare /event and starts private setup only with /event new', async () => {
    const router = new CommandRouter({
      authorize: vi.fn().mockResolvedValue({
        allowed: true,
        scopeId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      })
    } as never, undefined, false, i18nForEvents());
    const startFlow = eventFlowStartMock({ flowSessionId: 'flow-session-1' });
    const flowEngine = {
    registerDefinitionResolver: vi.fn(),
      startFlow,
      startFlowForIdentity: startFlow,
      registerPromptHandler: vi.fn(),
      getSessionSnapshot: vi.fn()
    };

    eventsPlugin.registerCommands?.(bindHostPluginJobs({
      router,
      permissions: {} as never,
      config: {} as never,
      flowEngine: flowEngine as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: i18nForEvents(),
      pluginId: EVENTS_PLUGIN_ID,
      manifest: eventsManifest,
      dataStore: new MemoryPluginDataStore(),
      ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
      configFor: vi.fn().mockResolvedValue({ enabled: true, timezone: 'Europe/Lisbon' }),
      enabledFor: vi.fn().mockResolvedValue(true),
      setConfig: vi.fn().mockResolvedValue(undefined),
      communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
      explainPermission: vi.fn(),
      enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
    }, true));

    const usageMessage = normalizedMessage({
      body: '/event',
      chatId: 'creator@c.us',
      senderWid: 'creator@c.us',
      authorWid: 'creator@c.us',
      context: 'private'
    });
    const usageCommand = parseCommand('/event', []);
    if (!usageCommand) {
      throw new Error('Expected /event to parse as a command.');
    }
    await expect(router.route({
      message: usageMessage,
      command: usageCommand,
      transport: new MockTransportAdapter(),
      actor: testActor('creator@c.us')
    })).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: eventsManifest.defaultMessages['official.community-events.usage']
      }
    });
    expect(flowEngine.startFlow).not.toHaveBeenCalled();

    const message = normalizedMessage({
      body: '/event new',
      chatId: 'creator@c.us',
      senderWid: 'creator@c.us',
      authorWid: 'creator@c.us',
      context: 'private'
    });
    const command = parseCommand('/event new', message.mentions.map((mention) => mention.wid));
    if (!command) {
      throw new Error('Expected /event to parse as a command.');
    }

    const result = await router.route({
      message,
      command,
      transport: new MockTransportAdapter(),
      actor: testActor('creator@c.us')
    });

    expect(result.response).toEqual({ kind: 'none' });
    expect(flowEngine.startFlow).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-creator',
      origin: {
        chatId: 'creator@c.us',
        context: 'private'
      }
    }));
  });

  it('starts group event setup in the phone private chat for LID actors', async () => {
    const router = new CommandRouter({
      authorize: vi.fn().mockResolvedValue({
        allowed: true,
        scopeId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      })
    } as never, undefined, false, i18nForEvents());
    const dataStore = new MemoryPluginDataStore();
    const startFlow = eventFlowStartMock({ flowSessionId: 'flow-session-1' });
    const flowEngine = {
    registerDefinitionResolver: vi.fn(),
      startFlow,
      startFlowForIdentity: startFlow,
      registerPromptHandler: vi.fn(),
      getSessionSnapshot: vi.fn()
    };
    const explainPermission = vi.fn(async () => ({
      allowed: false,
      reasons: ['Current managed group membership is required for this action.']
    }));
    const actorAliases = ['118000720031768@lid', '351900000001@c.us'];
    const actorIdentityId = 'identity-lid-actor';
    const resolveIdentityAddress = vi.fn(async (wid: string) => ({
      ...identityAddressResolution(wid, actorAliases, '118000720031768@lid'),
      identityId: actorIdentityId
    }));
    const resolveStableIdentityById = vi.fn(async () => ({
      ...identityAddressResolution('118000720031768@lid', actorAliases, '118000720031768@lid'),
      identityId: actorIdentityId
    }));

    eventsPlugin.registerCommands?.(bindHostPluginJobs({
      router,
      permissions: {} as never,
      config: {} as never,
      flowEngine: flowEngine as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: i18nForEvents(),
      pluginId: EVENTS_PLUGIN_ID,
      manifest: eventsManifest,
      dataStore,
      ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
      configFor: vi.fn().mockResolvedValue({ enabled: true, timezone: 'Europe/Lisbon' }),
      enabledFor: vi.fn().mockResolvedValue(true),
      setConfig: vi.fn().mockResolvedValue(undefined),
      communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
      resolveIdentityAddress,
      resolveStableIdentityById,
      explainPermission,
      enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
    }, true));

    const message = normalizedMessage({
      body: '/event new',
      chatId: 'group@g.us',
      senderWid: '118000720031768@lid',
      authorWid: '118000720031768@lid',
      context: 'group'
    });
    const command = parseCommand('/event new', message.mentions.map((mention) => mention.wid));
    if (!command) {
      throw new Error('Expected /event to parse as a command.');
    }

    const result = await router.route({
      message,
      command,
      transport: new MockTransportAdapter(),
      actor: testActor('118000720031768@lid', actorAliases, actorIdentityId)
    });

    expect(result.response).toEqual({ kind: 'none' });
    expect(flowEngine.startFlow).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      actorIdentityId,
      origin: {
        chatId: 'group@g.us',
        context: 'group'
      },
      initialData: expect.objectContaining({
        profile: 'climbing'
      }),
      definition: expect.objectContaining({
        initialStepId: 'event-span'
      })
    }));
    expect(flowEngine.startFlow.mock.calls[0]?.[0].privateDeliveryFallback).toBeUndefined();
    expect(result.commandConversation?.policy).toEqual({ kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' });
    expect(dataStore.values()[0]).toMatchObject({
      flowSessionId: 'flow-session-1',
      chatId: '118000720031768@lid',
      actorWid: '351900000001@c.us',
      actorIdentityId
    });
    expect(dataStore.values()[0]).not.toHaveProperty('actorAliases');

    const startInput = flowEngine.startFlow.mock.calls[0]?.[0];
    const definition = deferredLocationQuestionnaire(startInput);
    let state: any = {
      currentStepId: definition.initialStepId,
      history: [],
      data: startInput.initialData
    };
    state = selectAllEventEditFields(definition, state);
    for (const answer of ['1', 'Sintra', ...eventInputDateHoursFromNow(24), 'Bouldering', '1']) {
      const resolution = resolveFlowStepInput(definition, state, answer);
      expect(['continue', 'complete']).toContain(resolution.status);
      state = resolution.state;
    }

    flowEngine.getSessionSnapshot.mockResolvedValue({
      id: 'flow-session-1',
      flowType: definition.flowType,
      scopeId: 'scope-1',
      state
    });
    const handler = flowCompletionHandler(flowEngine, definition.flowType);
    const activeTransport = new MockTransportAdapter();
    await expect(handler({ flowSessionId: 'flow-session-1' }, activeTransport)).resolves.toBe(true);

    expect(resolveStableIdentityById).toHaveBeenCalledOnce();
    expect(resolveStableIdentityById).toHaveBeenCalledWith(actorIdentityId);
    expect(resolveIdentityAddress).not.toHaveBeenCalled();

    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId,
      action: 'events.create.climbing',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_scope'
    }));
    expect(activeTransport.sentMessages[0]).toMatchObject({
      chatId: '118000720031768@lid',
      kind: 'text',
      payload: {
        text: eventsManifest.defaultMessages['official.community-events.permissionDenied']
      }
    });
  });

  it('lists only active future events in chronological order with their stable event ids', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-05T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-list-command-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({
        enabled: true,
        timezone: 'Europe/Lisbon'
      }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-list-second',
          pollWaMsgId: 'poll-list-second',
          groupTitle: 'Second planned event',
          startsAt: '2026-08-07T09:00:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-list-first',
          pollWaMsgId: 'poll-list-first',
          groupTitle: 'First planned event',
          startsAt: '2026-08-06T09:00:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-list-past',
          pollWaMsgId: 'poll-list-past',
          groupTitle: 'Past active event',
          startsAt: '2026-08-04T09:00:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-list-completed',
          pollWaMsgId: 'poll-list-completed',
          eventStatus: 'completed',
          groupTitle: 'Completed future event',
          startsAt: '2026-08-08T09:00:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-list-cancelled',
          pollWaMsgId: 'poll-list-cancelled',
          eventStatus: 'cancelled',
          groupTitle: 'Cancelled future event',
          startsAt: '2026-08-09T09:00:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-list-other-scope',
          pollWaMsgId: 'poll-list-other-scope',
          scopeId: 'scope-other',
          groupTitle: 'Other scope event',
          startsAt: '2026-08-05T13:00:00.000Z'
        });

        const result = await harness.run('/event list', {
          chatId: 'creator@c.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'private'
        });
        expect(result.response).toMatchObject({ kind: 'text' });
        const text = result.response?.kind === 'text' ? result.response.text : '';

        expect(text).toContain('evt-list-first');
        expect(text).toContain('evt-list-second');
        expect(text.indexOf('evt-list-first')).toBeLessThan(text.indexOf('evt-list-second'));
        expect(text).not.toContain('evt-list-past');
        expect(text).not.toContain('evt-list-completed');
        expect(text).not.toContain('evt-list-cancelled');
        expect(text).not.toContain('evt-list-other-scope');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not request or announce a legacy group fallback for personal event setup', async () => {
    const router = new CommandRouter({
      authorize: vi.fn().mockResolvedValue({
        allowed: true,
        scopeId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      })
    } as never, undefined, false, i18nForEvents());
    const dataStore = new MemoryPluginDataStore();
    const startFlow = eventFlowStartMock({
        flowSessionId: 'flow-session-1',
        privateDeliveryFallback: {
          chatId: 'group@g.us',
          mentionedWids: ['creator@c.us'],
          quotedMessageId: 'message-1',
          reason: 'private refused'
        }
      });
    const flowEngine = {
    registerDefinitionResolver: vi.fn(),
      startFlow,
      startFlowForIdentity: startFlow,
      registerPromptHandler: vi.fn(),
      getSessionSnapshot: vi.fn()
    };

    eventsPlugin.registerCommands?.(bindHostPluginJobs({
      router,
      permissions: {} as never,
      config: {} as never,
      flowEngine: flowEngine as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: i18nForEvents(),
      pluginId: EVENTS_PLUGIN_ID,
      manifest: eventsManifest,
      dataStore,
      ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
      configFor: vi.fn().mockResolvedValue({ enabled: true, timezone: 'Europe/Lisbon' }),
      enabledFor: vi.fn().mockResolvedValue(true),
      setConfig: vi.fn().mockResolvedValue(undefined),
      communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
      explainPermission: vi.fn(),
      enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
    }, true));

    const message = normalizedMessage({
      body: '/event new',
      chatId: 'group@g.us',
      senderWid: 'creator@c.us',
      authorWid: 'creator@c.us',
      context: 'group'
    });
    const command = parseCommand('/event new', message.mentions.map((mention) => mention.wid));
    if (!command) {
      throw new Error('Expected /event to parse as a command.');
    }

    const result = await router.route({
      message,
      command,
      transport: new MockTransportAdapter(),
      actor: testActor('creator@c.us')
    });

    expect(result.response).toEqual({ kind: 'none' });
    expect(flowEngine.startFlow.mock.calls[0]?.[0].privateDeliveryFallback).toBeUndefined();
    expect(dataStore.values()[0]).toMatchObject({
      flowSessionId: 'flow-session-1',
      chatId: 'creator@c.us'
    });
  });

  it('creates unplanned event groups immediately and sends a join-link announcement instead of a poll', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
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
        const router = new CommandRouter({
          authorize: vi.fn().mockResolvedValue({
            allowed: true,
            scopeId: 'scope-1',
            groupId: 'group-1',
            groupWid: 'group@g.us',
            managementMode: 'MANAGE'
          })
        } as never, undefined, false, i18nForEvents());
        const startFlow = eventFlowStartMock({ flowSessionId: 'flow-session-1' });
        const flowEngine = {
    registerDefinitionResolver: vi.fn(),
          startFlow,
          startFlowForIdentity: startFlow,
          registerPromptHandler: vi.fn(),
          getSessionSnapshot: vi.fn(),
          promptChoice: vi.fn().mockResolvedValue({
            flowPromptId: 'location-prompt',
            messageIds: ['location-prompt-message']
          })
        };
        const pollAssistantLifecycleServiceCall = vi.fn();
        const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
        const createSubgroupServiceCall = vi.fn(successfulCommunitySubgroupServiceCall);
        const pluginServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.serviceId === GEOCODER_SERVICE_ID && request.method === GEOCODER_RESOLVE_METHOD) {
            return geocoderResolution(request, sintraGeocodeOutput() as GeocodeOutput);
          }
          if (request.serviceId === COMMUNITY_SUBGROUPS_SERVICE_ID) {
            return createSubgroupServiceCall(request as never);
          }
          if (request.serviceId === POLL_ASSISTANT_LIFECYCLE_SERVICE_ID) return pollAssistantLifecycleServiceCall(request);
          return undefined;
        });
        const ensureChatArchivePolicyForScope = vi.fn().mockResolvedValue({ scopeIds: ['scope-1'] });
        const getGroupInviteCode = vi.fn().mockResolvedValue('invite-code');
        eventsPlugin.registerCommands?.(bindHostPluginJobs({
          router,
          permissions: {} as never,
          config: {
            WHATSAPP_ACCOUNT_ID: 'profile-1',
            PLUGIN_DATABASE_DIR: rootDir
          } as never,
          flowEngine: flowEngine as never,
          queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
          i18n: i18nForEvents(),
          pluginId: EVENTS_PLUGIN_ID,
          manifest: eventsManifest,
          dataStore: new MemoryPluginDataStore(),
          ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
          databases: registry,
          services: { call: pluginServiceCall },
          configFor: vi.fn().mockResolvedValue({ enabled: true, timezone: 'Europe/Lisbon' }),
          enabledFor: vi.fn().mockResolvedValue(true),
          setConfig: vi.fn().mockResolvedValue(undefined),
          catalog: {
            listManifests: vi.fn(() => [eventsManifest]),
            enabledFor: vi.fn().mockResolvedValue(true),
            configFor: vi.fn().mockResolvedValue({})
          },
          communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
          communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
          ensureChatArchivePolicyForScope,
          getGroupInviteCode,
          resolveIdentityAddress: vi.fn(async (wid: string) => testIdentityAddress(
            wid,
            ['creator@lid', 'creator@c.us']
          )),
          resolveStableIdentityById: vi.fn(async () => testIdentityAddress(
            'creator@lid',
            ['creator@lid', 'creator@c.us']
          )),
          explainPermission: vi.fn(async () => ({ allowed: true, reasons: [] })),
          enqueuePluginJob
        }, true));

        const body = '/event new';
        const message = normalizedMessage({
          body,
          chatId: 'group@g.us',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          senderDisplayName: 'Alice',
          context: 'group'
        });
        const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
        if (!command) {
          throw new Error('Expected /event to parse as a command.');
        }
        const result = await router.route({
          message,
          command,
          transport: new MockTransportAdapter(),
          actor: testActor('creator@lid', ['creator@lid', 'creator@c.us'])
        });
        expect(result.response).toEqual({ kind: 'none' });

        const startInput = flowEngine.startFlow.mock.calls[0]?.[0];
        const definition = deferredLocationQuestionnaire(startInput);
        let state: any = {
          currentStepId: definition.initialStepId,
          history: [],
          data: startInput.initialData
        };
        state = selectAllEventEditFields(definition, state);
        for (const answer of ['1', 'Sintra', ...eventInputDateHoursFromNow(2), 'Bouldering', '1']) {
          const resolution = resolveFlowStepInput(definition, state, answer);
          expect(['continue', 'complete']).toContain(resolution.status);
          state = resolution.state;
        }
        flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-1',
          flowType: definition.flowType,
          scopeId: 'scope-1',
          state
        });
        const handler = flowCompletionHandler(flowEngine, definition.flowType);
        const activeTransport = new MockTransportAdapter();
        await expect(handler({ flowSessionId: 'flow-session-1' }, activeTransport)).resolves.toBe(true);
        await completeLocationSelection(flowEngine, activeTransport);

        expect(pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
        expect(createSubgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(createSubgroupServiceCall.mock.calls[0]?.[0]).toMatchObject({
          serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
          method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          scopeId: 'scope-1',
          actorIdentityId: 'identity-creator',
          groupWid: 'community@g.us',
          input: expect.objectContaining({
            title: expect.stringContaining('Bouldering in Sintra'),
            parentCommunityWid: 'community@g.us'
          })
        });
        expect(createSubgroupServiceCall.mock.calls[2]?.[0]).toMatchObject({
          method: COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          input: expect.objectContaining({
            chatId: 'event-group@g.us',
            parentCommunityWid: 'community@g.us'
          })
        });
        expect(createSubgroupServiceCall.mock.calls[3]?.[0]).toMatchObject({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: expect.objectContaining({
            chatId: 'event-group@g.us',
            participantWids: [],
            parentCommunityWid: 'community@g.us'
          })
        });
        expect(ensureChatArchivePolicyForScope).toHaveBeenCalledWith('scope-1');
        expect(getGroupInviteCode).toHaveBeenCalledWith('event-group@g.us');
        const event = listCalendarEvents(eventsDatabase(registry), 'scope-1', 'events')[0]!;
        expect(event).toMatchObject({
          origin: 'unplanned',
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          announcementGroupWid: 'announce@g.us',
          eventLocation: {
            source: 'question',
            query: 'Sintra',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon'
          }
        });
        expect(event.pollWaMsgId).toBeUndefined();
        expect(event.pollOptions).toEqual([]);
        expect(getUnplannedEventFinalization(eventsDatabase(registry), event.id)).toMatchObject({
          status: 'completed',
          attempt: 1
        });
        expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cleanup,
          scopeId: 'scope-1',
          payload: { eventId: event.id, attempt: 0 },
          dedupeKey: `${EVENTS_JOBS.cleanup}:${event.id}:unplanned`
        }));
        expect(activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'announce@g.us',
            kind: 'text',
            payload: expect.objectContaining({
              text: expect.stringContaining('Alice created')
            })
          }),
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: {
              text: eventsManifest.defaultMessages['official.community-events.unplannedPublished']
            }
          })
        ]));
        const announcement = activeTransport.sentMessages.find((entry) => entry.chatId === 'announce@g.us');
        expect(announcement?.payload).toMatchObject({
          text: expect.stringContaining('https://chat.whatsapp.com/invite-code')
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('records an unplanned event and keeps its first attempt while Baileys recovers', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-baileys-health-'));
    const providerUnavailable = new TransportProviderUnavailableError(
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
      providerUnavailable
    );
    const healthFailure = new ManagedCommunitySubgroupPreCreateError({
      scopeId: 'scope-1',
      parentCommunityWid: 'community@g.us',
      title: 'Bouldering in Sintra',
      creatorIdentityId: 'identity-creator',
      providerId: 'baileys',
      certainty: 'not_created',
      details: transportFailure.details
    }, transportFailure);
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false }),
        new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
        {
          subgroupServiceCall: vi.fn(async (request: PluginServiceCallInput) => {
            expect(request.method).toBe(COMMUNITY_SUBGROUPS_CANDIDATE_METHOD);
            throw healthFailure;
          })
        }
      );
      try {
        await harness.completeEventFlow(2);

        const db = eventsDatabase(harness.registry);
        const rows = db.all<{ id: string }>('SELECT id FROM event_records');
        expect(rows).toHaveLength(1);
        const event = getEvent(db, rows[0]!.id)!;
        expect(event).toMatchObject({
          origin: 'unplanned',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(event.subgroupChatId).toBeUndefined();
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: {
            eventId: event.id,
            generation: event.provisioningRecoveryGeneration,
            attempt: 1
          },
          dedupeKey: expect.stringContaining(
            `:${event.provisioningRecoveryGeneration}:1:${event.provisioningRecoveryNextRunAt}`
          )
        }));
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: {
              text: expect.stringContaining(
                'was recorded, but its group setup is still waiting'
              )
            }
          })
        ]));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('persists and halts an exact unplanned subgroup on an unclassified post-create failure', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    const assertCalendarFenceBeforeLink = vi.fn();
    const exactCreated = {
      chatId: 'exact-failed-event-group@g.us',
      title: 'Exact Bouldering Group',
      requiredCreator: testRequiredCreator('creator@lid'),
      participants: {
        'creator@lid': {
          statusCode: 403,
          message: 'private invitation sent',
          isGroupCreator: false,
          isInviteV4Sent: true,
          requiredCreatorMembershipStatus: 'membership_confirmed' as const
        }
      }
    };
    const createFailure = new ManagedCommunitySubgroupProvisioningError(
      'link_parent',
      {
        scopeId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created: exactCreated,
        standaloneRegistered: true,
        attendeesReconciled: true,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      },
      new Error('link verification failed')
    );
    const subgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
      if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
        return {
          created: {
            ...exactCreated,
            participants: { 'creator@lid': testCandidateCreatorParticipant() },
            intendedParentCommunityJid: 'community@g.us'
          }
        };
      }
      if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
        return { created: exactCreated };
      }
      if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
        return { created: exactCreated };
      }
      if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
        assertCalendarFenceBeforeLink();
        throw createFailure;
      }
      throw new Error(`Unexpected subgroup service method ${request.method}.`);
    });
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false }),
        new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
        { subgroupServiceCall }
      );
      try {
        assertCalendarFenceBeforeLink.mockImplementation(() => {
          const db = eventsDatabase(harness.registry);
          const row = db.get<{ id: string }>('SELECT id FROM event_records');
          expect(row).toBeTruthy();
          expect(getEvent(db, row!.id)).toMatchObject({
            eventStatus: 'failed',
            groupLifecycleStatus: 'poll_closed',
            calendarStatus: 'included',
            subgroupChatId: exactCreated.chatId
          });
          const calendarBody = readFileSync(path.join(
            rootDir,
            'profile-1',
            EVENTS_PLUGIN_ID,
            'calendar-exports',
            'calendar',
            'scope-1',
            'events.ics'
          ), 'utf8');
          expect(calendarBody).toContain(
            `UID:${row!.id}@official.community-events.whatsapp-bot-platform`
          );
        });
        await harness.completeEventFlow(2);

        expect(subgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(assertCalendarFenceBeforeLink).toHaveBeenCalledTimes(1);
        const db = eventsDatabase(harness.registry);
        const rows = db.all<{ id: string }>('SELECT id FROM event_records');
        expect(rows).toHaveLength(1);
        expect(getEvent(db, rows[0]!.id)).toMatchObject({
          origin: 'unplanned',
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: exactCreated.chatId,
          subgroupTitle: exactCreated.title,
          error: expect.stringContaining('link verification failed'),
          provisioningRecoveryGeneration: expect.any(String),
          provisioningRecoveryAttempt: 1,
          provisioningRecoveryHaltedAt: expect.any(String)
        });
        expect(getEvent(db, rows[0]!.id)).not.toHaveProperty('provisioningRecoveryNextRunAt');
        expect(getUnplannedEventFinalization(db, rows[0]!.id)).toBeUndefined();
        expect(listCalendarEvents(db, 'scope-1', 'events')).toEqual([
          expect.objectContaining({
            id: rows[0]!.id,
            eventStatus: 'failed',
            groupLifecycleStatus: 'poll_closed',
            calendarStatus: 'included'
          })
        ]);
        expect(listCreatedGroupParticipants(db, rows[0]!.id)).toEqual([
          expect.objectContaining({ wid: 'creator@lid', ...exactCreated.participants['creator@lid'] })
        ]);
        const failureLogs = db.all<{ metadata_json: string }>(
          `SELECT metadata_json
             FROM event_logs
            WHERE event_id = ? AND action = 'events.unplanned.provisioning_failed'`,
          rows[0]!.id
        );
        expect(failureLogs).toHaveLength(1);
        expect(failureLogs.map((row) => JSON.parse(row.metadata_json))).toEqual(expect.arrayContaining([
          expect.objectContaining({
            subgroupChatId: exactCreated.chatId,
            stage: 'link_parent'
          })
        ]));
        expect(harness.enqueuePluginJob.mock.calls.filter(([request]) =>
          request.jobName === EVENTS_JOBS.provisioningRecovery
        )).toHaveLength(0);
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cleanup,
          payload: { eventId: rows[0]!.id, attempt: 0 },
          dedupeKey: expect.stringContaining(`${EVENTS_JOBS.cleanup}:${rows[0]!.id}:deadline:`)
        }));
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.chatId === 'creator@lid' &&
          sentTextIncludes(entry, 'automatic setup stopped')
        )).toBe(true);
        expect(harness.activeTransport.sentMessages.some((entry) =>
          sentTextIncludes(entry, 'Could not create the unplanned event group:')
        )).toBe(false);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('pauses an unplanned event and notifies the authoritative creator DM when group privacy requires joining', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    const exactCreated = {
      chatId: 'creator-paused-event-group@g.us',
      title: 'Exact Bouldering Group',
      requiredCreator: testRequiredCreator('creator@c.us'),
      participants: {
        'creator@c.us': {
          statusCode: 403,
          message: 'private invitation sent',
          isGroupCreator: false,
          isInviteV4Sent: true,
          requiredCreatorMembershipStatus: 'invite_pending' as const
        }
      }
    };
    const createFailure = new ManagedCommunitySubgroupProvisioningError(
      'reconcile_creator',
      {
        scopeId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created: exactCreated,
        standaloneRegistered: true,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      },
      new TransportCommunityLinkPreconditionError(
        exactCreated.chatId,
        'community@g.us',
        'invite_pending',
        'creator must accept the private invitation'
      )
    );
    const subgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
      if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
        return {
          created: {
            ...exactCreated,
            participants: { 'creator@c.us': testCandidateCreatorParticipant() },
            intendedParentCommunityJid: 'community@g.us'
          }
        };
      }
      if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
        throw createFailure;
      }
      throw new Error(`Unexpected subgroup service method ${request.method}.`);
    });
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false }),
        new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
        { subgroupServiceCall }
      );
      try {
        harness.pluginContext.resolveStableIdentityById = vi.fn(async (identityId: string) =>
          identityAddressResolution(
            'creator@c.us',
            ['creator@c.us', 'creator@lid'],
            'creator-private-dm@lid',
            'Alice',
            identityId
          ));

        await harness.completeEventFlow(2);

        const db = eventsDatabase(harness.registry);
        const [row] = db.all<{ id: string }>('SELECT id FROM event_records');
        expect(getEvent(db, row!.id)).toMatchObject({
          eventStatus: 'failed',
          subgroupChatId: exactCreated.chatId,
          provisioningRecoveryNextRunAt: expect.any(String)
        });
        expect(getEvent(db, row!.id)).not.toHaveProperty('provisioningRecoveryHaltedAt');
        expect(subgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD
        ]);
        expect(listCreatedGroupParticipants(db, row!.id)).toEqual([
          expect.objectContaining({
            wid: 'creator@c.us',
            requiredCreatorMembershipStatus: 'invite_pending'
          })
        ]);
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator-private-dm@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: expect.stringContaining(
                'WhatsApp group privacy settings prevented the bot from adding you directly'
              ),
              options: {
                idempotencyKey:
                  `community-events:creator-membership-paused:${row!.id}:${exactCreated.chatId}:invite_pending`
              }
            })
          })
        ]));
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.chatId === 'creator@lid' &&
          sentTextIncludes(entry, 'event creation is paused')
        )).toBe(false);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('completes an unplanned event by resuming the checkpointed subgroup without creating another group', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    const checkpointedCreated = {
      chatId: 'checkpointed-event-group@g.us',
      title: 'Checkpointed Bouldering Group',
      requiredCreator: testRequiredCreator('creator@lid'),
      participants: {
        'creator@lid': {
          statusCode: 403,
          message: 'private invitation sent',
          isGroupCreator: false,
          isInviteV4Sent: true,
          requiredCreatorMembershipStatus: 'membership_confirmed' as const
        }
      }
    };
    const provisioningFailure = new ManagedCommunitySubgroupProvisioningError(
      'link_parent',
      {
        scopeId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created: checkpointedCreated,
        standaloneRegistered: true,
        attendeesReconciled: true,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      },
      new Error('initial link verification failed')
    );
    const completedCreated = {
      ...checkpointedCreated,
      participants: {
        'creator@lid': {
          statusCode: 200,
          message: 'added',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'membership_confirmed' as const
        }
      }
    };
    const subgroupServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
      if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
        throw provisioningFailure;
      }
      if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
        return { created: checkpointedCreated };
      }
      if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
        return { created: checkpointedCreated };
      }
      if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
        return { created: completedCreated, participantCount: 1 };
      }
      throw new Error(`Unexpected subgroup service method ${request.method}.`);
    });
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false }),
        new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
        { subgroupServiceCall }
      );
      try {
        await harness.completeEventFlow(2);

        expect(subgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
        ]);
        const db = eventsDatabase(harness.registry);
        const rows = db.all<{ id: string }>('SELECT id FROM event_records');
        expect(rows).toHaveLength(1);
        const failedEvent = getEvent(db, rows[0]!.id)!;
        expect(failedEvent).toMatchObject({
          eventStatus: 'failed',
          subgroupChatId: checkpointedCreated.chatId
        });

        const recoveryResult = await resumeEventProvisioning({
          context: bindHostPluginJobs({
            ...harness.pluginContext,
            logger: {
              debug: vi.fn(),
              info: vi.fn(),
              warn: vi.fn(),
              error: vi.fn()
            },
            audit: { record: vi.fn().mockResolvedValue(undefined) },
            botCapabilitiesFor: vi.fn().mockResolvedValue({
              botIsMember: true,
              botIsAdmin: true,
              botIsSuperAdmin: false,
              canRemoveMembers: true
            }),
            communityParentGroupWidForGroup: vi.fn().mockResolvedValue(undefined),
            resolveStableIdentityById: vi.fn(async (identityId: string) =>
              identityAddressResolution(
                'creator@c.us',
                ['creator@c.us', 'creator-delivery@lid'],
                'creator-delivery@lid',
                'Alice',
                identityId
              )),
            sendText: (chatId: string, text: string, options?: object) =>
              harness.activeTransport.sendText(chatId, text, options as never)
          }) as never,
          scopeId: failedEvent.scopeId,
          eventId: failedEvent.id,
          subgroupChatId: checkpointedCreated.chatId,
          subgroupTitle: checkpointedCreated.title,
          actorLabel: 'Test recovery'
        });
        expect(recoveryResult).toMatchObject({
          status: 'completed',
          event: {
            id: failedEvent.id,
            subgroupChatId: checkpointedCreated.chatId
          }
        });
        expect(subgroupServiceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(subgroupServiceCall.mock.calls[1]?.[0]).toMatchObject({
          method: COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          input: {
            chatId: checkpointedCreated.chatId,
            title: checkpointedCreated.title,
            participants: checkpointedCreated.participants,
            parentCommunityWid: 'community@g.us'
          }
        });
        expect(subgroupServiceCall.mock.calls[2]?.[0]).toMatchObject({
          method: COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          input: {
            chatId: checkpointedCreated.chatId,
            title: checkpointedCreated.title,
            participants: checkpointedCreated.participants,
            parentCommunityWid: 'community@g.us'
          }
        });
        expect(subgroupServiceCall.mock.calls[3]?.[0]).toMatchObject({
          method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          input: {
            chatId: checkpointedCreated.chatId,
            title: checkpointedCreated.title,
            participants: checkpointedCreated.participants,
            parentCommunityWid: 'community@g.us'
          }
        });
        expect(getEvent(db, rows[0]!.id)).toMatchObject({
          origin: 'unplanned',
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: checkpointedCreated.chatId,
          subgroupTitle: checkpointedCreated.title,
          closedAt: expect.any(String)
        });
        expect(getEvent(db, rows[0]!.id)?.error).toBeUndefined();
        expect(listCreatedGroupParticipants(db, rows[0]!.id)).toEqual([
          expect.objectContaining({
            wid: 'creator@lid',
            statusCode: 200,
            message: 'added',
            isGroupCreator: false,
            isInviteV4Sent: false
          })
        ]);
        expect(getUnplannedEventFinalization(db, rows[0]!.id)).toMatchObject({
          status: 'completed',
          attempt: 1
        });
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator-delivery@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: expect.stringContaining('is ready and linked to the community'),
              options: {
                idempotencyKey: `community-events:unplanned-provisioning-recovered:${failedEvent.id}`
              }
            })
          })
        ]));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reports immediate poll publication exactly once without waiting', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']
    });
    vi.setSystemTime(new Date('2026-09-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-immediate-poll-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        const startedAt = Date.now();
        await harness.completeEventFlow(24);

        const event = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events')[0]!;
        const notifications = harness.activeTransport.sentMessages.filter((entry) =>
          entry.chatId === 'creator@lid' &&
          sentTextIncludes(entry, eventsManifest.defaultMessages['official.community-events.pollPublished'] ?? '')
        );
        expect(Date.now()).toBe(startedAt);
        expect(notifications).toEqual([expect.objectContaining({
          kind: 'text',
          payload: {
            text: eventsManifest.defaultMessages['official.community-events.pollPublished'],
            options: {
              idempotencyKey: `community-events:event-creation:${event.id}:creator-notification`
            }
          }
        })]);
      } finally {
        vi.clearAllTimers();
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reports recovered poll publication after a post-commit queue timeout without duplicating the event', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']
    });
    vi.setSystemTime(new Date('2026-09-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-recovered-poll-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        const db = eventsDatabase(harness.registry);
        harness.pollAssistantLifecycleServiceCall.mockImplementation(async (request) => {
          if (request.method === POLL_ASSISTANT_LIFECYCLE_INSPECT_METHOD) {
            return { kind: 'unavailable', reason: 'not_found' };
          }
          throw new Error('initial poll publication timed out');
        });
        harness.enqueuePluginJob.mockImplementation(async (request) => {
          if (request.jobName === EVENTS_JOBS.attendanceLifecycle) {
            throw new Error('queue handoff timed out after 5000ms');
          }
        });
        harness.queueAdd.mockImplementation(async (_name, job) => {
          const pluginJob = (job as { payload?: { jobName?: string; payload?: { eventId?: string } } }).payload;
          if (pluginJob?.jobName !== EVENTS_JOBS.attendanceLifecycle || !pluginJob.payload?.eventId) {
            return;
          }
          const event = getEvent(db, pluginJob.payload.eventId)!;
          if (event.attendanceLifecycle?.owner !== 'poll_assistant') {
            throw new Error('Expected the persisted poll-assistant attendance lifecycle.');
          }
          bindEventPollAssistantAttendanceLifecycle(db, {
            eventId: event.id,
            scopeId: event.scopeId,
            generation: event.pollGeneration,
            sourceIdempotencyKey: event.attendanceLifecycle.sourceIdempotencyKey,
            pollId: 'poll-assistant-poll-recovered',
            roundId: 'poll-assistant-round-recovered',
            pollWaMessageId: 'poll-recovered-after-handoff',
            boundAt: new Date().toISOString()
          });
        });
        createEventsHooks(bindHostPluginJobs({
          ...harness.pluginContext,
          flowEngine: undefined,
          logger: {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn()
          }
        }) as never, {
          recoverJobs: false,
          recoverJobHandoffs: true
        });

        const completion = harness.completeEventFlow(24);
        await waitForFakeTimerCount(2);
        await vi.advanceTimersByTimeAsync(EVENT_QUEUE_HANDOFF_RECOVERY_SWEEP_MS);
        await completion;

        const rows = db.all<{ id: string }>('SELECT id FROM event_records');
        expect(rows).toHaveLength(1);
        const event = getEvent(db, rows[0]!.id)!;
        expect(event.pollWaMsgId).toBe('poll-recovered-after-handoff');
        expect(harness.pollAssistantLifecycleServiceCall.mock.calls.filter(([request]) =>
          request.method === POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD
        )).toHaveLength(1);
        expect(harness.queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.complete,
            payload: { eventId: event.id }
          })
        }, expect.any(Object));
        const creatorMessages = harness.activeTransport.sentMessages.filter((entry) =>
          entry.chatId === 'creator@lid'
        );
        expect(creatorMessages.filter((entry) =>
          sentTextIncludes(entry, eventsManifest.defaultMessages['official.community-events.pollPublished'] ?? '')
        )).toHaveLength(1);
        expect(creatorMessages.some((entry) => sentTextIncludes(entry, 'Could not publish'))).toBe(false);
        expect(db.all<{ action: string }>(
          `SELECT action FROM event_logs WHERE event_id = ? AND action = 'event.post_commit_deferred'`,
          event.id
        )).toHaveLength(2);
      } finally {
        vi.clearAllTimers();
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reports queued publication without an error when no poll binds within 35 seconds', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']
    });
    vi.setSystemTime(new Date('2026-09-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-queued-poll-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        harness.pollAssistantLifecycleServiceCall.mockImplementation(async (request) => {
          if (request.method === POLL_ASSISTANT_LIFECYCLE_INSPECT_METHOD) {
            return { kind: 'unavailable', reason: 'not_found' };
          }
          throw new Error('poll publication deferred');
        });

        const completion = harness.completeEventFlow(24);
        await waitForFakeTimerCount(1);
        await vi.advanceTimersByTimeAsync(35_000);
        await completion;

        const event = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events')[0]!;
        expect(event.pollWaMsgId).toBeUndefined();
        const creatorMessages = harness.activeTransport.sentMessages.filter((entry) =>
          entry.chatId === 'creator@lid'
        );
        expect(creatorMessages).toEqual([expect.objectContaining({
          payload: {
            text: eventsManifest.defaultMessages['official.community-events.pollLifecycleQueued'],
            options: {
              idempotencyKey: `community-events:event-creation:${event.id}:creator-notification`
            }
          }
        })]);
        expect(creatorMessages.some((entry) => sentTextIncludes(entry, 'Could not publish'))).toBe(false);
      } finally {
        vi.clearAllTimers();
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('recovers a missing completion-job handoff during the periodic sweep', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']
    });
    vi.setSystemTime(new Date('2026-09-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-completion-handoff-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        harness.enqueuePluginJob.mockImplementation(async (request) => {
          if (request.jobName === EVENTS_JOBS.complete) {
            throw new Error('completion queue handoff unavailable');
          }
        });
        createEventsHooks(bindHostPluginJobs({
          ...harness.pluginContext,
          flowEngine: undefined,
          logger: {
            debug: vi.fn(),
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn()
          }
        }) as never, {
          recoverJobs: false,
          recoverJobHandoffs: true
        });

        await harness.completeEventFlow(24);
        const db = eventsDatabase(harness.registry);
        const event = listCalendarEvents(db, 'scope-1', 'events')[0]!;
        expect(db.all<{ metadata_json: string }>(
          `SELECT metadata_json
             FROM event_logs
            WHERE event_id = ? AND action = 'event.post_commit_deferred'`,
          event.id
        ).map((row) => JSON.parse(row.metadata_json))).toContainEqual(expect.objectContaining({
          phase: 'completion_job_enqueue',
          reason: 'completion queue handoff unavailable'
        }));

        harness.queueAdd.mockClear();
        await vi.advanceTimersByTimeAsync(EVENT_QUEUE_HANDOFF_RECOVERY_SWEEP_MS);

        expect(harness.queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.complete,
            scopeId: 'scope-1',
            payload: { eventId: event.id }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(`${EVENTS_JOBS.complete}%3A${event.id}%3Astartup`)
        }));
      } finally {
        vi.clearAllTimers();
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('records creator-notification failure internally without sending a contradictory error', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-notification-failure-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        const originalSendText = harness.activeTransport.sendText.bind(harness.activeTransport);
        vi.spyOn(harness.activeTransport, 'sendText').mockImplementation(async (chatId, text, options) => {
          if (
            chatId === 'creator@lid' &&
            text === eventsManifest.defaultMessages['official.community-events.pollPublished']
          ) {
            throw new Error('creator notification transport unavailable');
          }
          return originalSendText(chatId, text, options);
        });

        await harness.completeEventFlow(24);

        const db = eventsDatabase(harness.registry);
        const event = listCalendarEvents(db, 'scope-1', 'events')[0]!;
        expect(event.pollWaMsgId).toBe('poll-1');
        expect(harness.activeTransport.sentMessages.some((entry) =>
          sentTextIncludes(entry, 'Could not publish')
        )).toBe(false);
        const diagnostics = db.all<{ metadata_json: string }>(
          `SELECT metadata_json
             FROM event_logs
            WHERE event_id = ? AND action = 'event.post_commit_deferred'`,
          event.id
        ).map((row) => JSON.parse(row.metadata_json));
        expect(diagnostics).toContainEqual(expect.objectContaining({
          phase: 'creator_notification',
          reason: 'creator notification transport unavailable'
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('sends the configured calendar hint after publishing an event poll', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(rootDir, eventsConfigWithCalendarHint({
        enabled: true,
        template: 'Subscribe to {calendarDisplayName}: {calendarSubscriptionUrl}'
      }));
      try {
        await harness.completeEventFlow(24);

        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
          method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
          groupWid: 'announce@g.us',
          input: expect.objectContaining({
            groupWid: 'announce@g.us',
            presentationOwner: 'source_plugin'
          })
        }));
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'announce@g.us',
            kind: 'text',
            payload: expect.objectContaining({
              text: 'Subscribe to Events: https://operator.example/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token'
            })
          }),
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: eventsManifest.defaultMessages['official.community-events.pollPublished']
            })
          })
        ]));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not persist a planned generation when Poll Assistant preflight is unavailable', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-pa-missing-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        harness.pollAssistantLifecycleServiceCall.mockRejectedValue(
          new Error('Poll Assistant is disabled for this scope')
        );

        await harness.completeEventFlow(24);

        expect(listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events'))
          .toEqual([]);
        expect(harness.enqueuePluginJob).not.toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.attendanceLifecycle
        }));
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: expect.stringContaining('Poll Assistant is disabled for this scope')
            })
          })
        ]));
        const log = readFileSync(eventJsonLogPath({
          WHATSAPP_ACCOUNT_ID: 'profile-1',
          PLUGIN_DATABASE_DIR: rootDir
        } as never, 'scope-1'), 'utf8');
        expect(log).toContain('"action":"event.publish_failed"');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('publishes geocoded events after Redis-style JSON serialization of pending location state', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false }),
        new JsonRoundTripPluginEphemeralStore(EVENTS_PLUGIN_ID)
      );
      try {
        await harness.completeEventFlow(24);

        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
          method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
          input: expect.objectContaining({
            groupWid: 'announce@g.us',
            definition: expect.objectContaining({
              question: expect.stringContaining('Sintra')
            })
          })
        }));
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: eventsManifest.defaultMessages['official.community-events.pollPublished']
            })
          })
        ]));
        expect(harness.activeTransport.sentMessages.some((entry) =>
          sentTextIncludes(entry, 'Invalid time value')
        )).toBe(false);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('offers ordered geocoder candidates and publishes the selected place', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        await harness.completeEventFlow(24, {
          locationSelectedOptions: [{
            id: '1',
            label: 'Portela de Sintra, Sintra, Lisbon, Portugal',
            number: 2
          }]
        });

        const event = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events')[0]!;
        expect(event.eventLocation).toMatchObject({
          source: 'question',
          query: 'Sintra',
          displayLabel: 'Sintra',
          resolvedLabel: 'Portela de Sintra, Sintra, Lisbon, Portugal',
          latitude: 38.7992,
          longitude: -9.367,
          timezone: 'Europe/Lisbon',
          providerRef: '12346'
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('uses the saved Portuguese location edit when the private flow reaches location confirmation', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-saved-location-'));
    const key = 'official.community-events.location.select';
    const messages = { version: 1, namespace: EVENTS_PLUGIN_ID, defaultLocale: 'en', catalogs: {
      en: { ...eventsManifest.defaultMessages, [key]: 'Edited English location: {displayPlace} / {searchQuery}' },
      'pt-PT': { [key]: 'Texto português anterior: {displayPlace} / {searchQuery}' }
    } };
    const db = {
      pluginInstance: { findMany: vi.fn(async () => [{ scopeId: 'scope-1', pluginId: EVENTS_PLUGIN_ID, configJson: { messages } }]) },
      localePreference: { findUnique: vi.fn(async ({ where }: any) => where.whatsAppAccountId_subjectKind_subjectId.subjectKind === 'SCOPE'
        ? { locale: 'pt-PT', subjectId: 'scope-1' } : null) }
    } as unknown as PrismaClient;
    const i18n = new I18nService({ db, whatsAppAccountId: 'profile-1' });
    i18n.registerDefaultCatalog('en', EVENTS_PLUGIN_ID, eventsManifest.defaultMessages);
    i18n.registerCatalog('pt-PT', EVENTS_PLUGIN_ID, { [key]: 'Bundled Portuguese must not replace saved wording' });
    const harness = await createCreationHarness(rootDir, eventsConfigWithCalendarHint({ enabled: false }), undefined, { i18n });
    try {
      await harness.startLegacyEventFlowToLocationPrompt(24, { place: 'Merlin', expectedLocationQuestionTemplate: messages.catalogs['pt-PT'][key] });
      messages.catalogs['pt-PT'][key] = 'Confirma o local: {displayPlace}. Pesquisa: {searchQuery}.';
      const { promptInput } = await harness.startLegacyEventFlowToLocationPrompt(24, { place: 'Merlin', expectedLocationQuestionTemplate: messages.catalogs['pt-PT'][key] });
      expect(promptInput.question).toBe('Confirma o local: Merlin. Pesquisa: Merlin.');
      expect(messages.catalogs.en[key]).toBe('Edited English location: {displayPlace} / {searchQuery}');
    } finally {
      harness.registry.closeAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps location selection open after empty geocoder results and accepts a retry query', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        await harness.startLegacyEventFlowToLocationPrompt(24, {
          place: 'Nowhere',
          expectedLocationOptions: [],
          expectedLocationQuestionKey: 'official.community-events.location.noResults'
        });
        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();

        await completeLocationSelection(harness.flowEngine, harness.activeTransport, [{
          id: 'location-query',
          label: 'Sintra',
          number: 0,
          isFreeText: true
        }], {
          place: 'Nowhere',
          optionLabels: [],
          questionKey: 'official.community-events.location.noResults'
        });
        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
        expect(harness.pluginServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: GEOCODER_SERVICE_ID,
          method: GEOCODER_RESOLVE_METHOD,
          input: expect.objectContaining({
            query: 'Sintra'
          })
        }));

        await completeLocationSelection(harness.flowEngine, harness.activeTransport, undefined, {
          place: 'Nowhere',
          searchQuery: 'Sintra'
        });

        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
          method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
          input: expect.objectContaining({
            definition: expect.objectContaining({
              question: expect.stringContaining('Nowhere')
            })
          })
        }));
        const event = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events')[0]!;
        expect(event).toMatchObject({
          answers: expect.objectContaining({ place: 'Nowhere' }),
          eventLocation: {
            source: 'question',
            displayLabel: 'Nowhere',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps the event place open-ended while accepting a corrected geocoder query', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        await harness.completeEventFlow(24, {
          place: 'Baía do Mexilhoeiro',
          locationSelectedOptions: [{
            id: 'location-query',
            label: 'Cascais',
            number: 0,
            isFreeText: true
          }]
        });
        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
        expect(harness.pluginServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: GEOCODER_SERVICE_ID,
          method: GEOCODER_RESOLVE_METHOD,
          input: expect.objectContaining({
            query: 'Cascais'
          })
        }));

        await completeLocationSelection(harness.flowEngine, harness.activeTransport, undefined, {
          place: 'Baía do Mexilhoeiro',
          searchQuery: 'Cascais',
          optionLabels: ['Cascais, Lisbon, Portugal']
        });

        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
          method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
          input: expect.objectContaining({
            definition: expect.objectContaining({
              question: expect.stringContaining('Baía do Mexilhoeiro')
            })
          })
        }));
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: eventsManifest.defaultMessages['official.community-events.pollPublished']
            })
          })
        ]));
        const event = listCalendarEvents(eventsDatabase(harness.registry), 'scope-1', 'events')[0]!;
        expect(event).toMatchObject({
          answers: expect.objectContaining({ place: 'Baía do Mexilhoeiro' }),
          eventLocation: {
            source: 'question',
            displayLabel: 'Baía do Mexilhoeiro',
            resolvedLabel: 'Cascais, Lisbon, Portugal',
            latitude: 38.6968,
            longitude: -9.4215,
            timezone: 'Europe/Lisbon',
            query: 'Cascais',
            provider: 'nominatim',
            providerRef: '67890'
          }
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('authorizes a pending location reply by identity ID, not overlapping aliases', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        const { promptInput } = await harness.startLegacyEventFlowToLocationPrompt(24);
        harness.pluginContext.resolveIdentityAddress.mockImplementation(async (wid: string) => wid === 'intruder@lid'
          ? {
              ...identityAddressResolution(wid, ['intruder@lid', 'creator@c.us']),
              identityId: 'identity-intruder'
            }
          : testIdentityAddress(wid, ['creator@lid', 'creator@c.us']));
        harness.pluginContext.resolveIdentityAddress.mockClear();
        const handler = locationSelectionHandler(harness.flowEngine);
        const selection = {
          flowPromptId: 'location-prompt',
          purpose: 'official.community-events.location.select',
          subjectType: 'CommunityEventLocation',
          subjectId: promptInput.subjectId,
          selectedOptions: [{
            id: '0',
            label: 'Sintra, Lisbon, Portugal',
            number: 1
          }],
          selectionRule: PollSelectionRule.SINGLE
        } as const;

        await expect(handler({
          ...selection,
          voterIdentityId: 'identity-intruder',
          voterWid: 'intruder@lid'
        }, harness.activeTransport))
          .resolves.toBe(true);
        expect(harness.activeTransport.sentMessages).toContainEqual(expect.objectContaining({
          chatId: 'creator@lid',
          kind: 'text',
          payload: {
            text: eventsManifest.defaultMessages['official.community-events.location.wrongRequester']
          }
        }));
        expect(await harness.ephemeralStore.get(`event-location-selection:${promptInput.subjectId}`))
          .toBeDefined();
        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();

        await expect(handler({
          ...selection,
          voterIdentityId: 'identity-creator',
          voterWid: 'creator@lid'
        }, harness.activeTransport))
          .resolves.toBe(true);
        await completePublicationChoice(harness.flowEngine, harness.activeTransport);
        expect(harness.pollAssistantLifecycleServiceCall.mock.calls.filter(
          ([request]) => request.method === POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD
        )).toHaveLength(1);
        expect(harness.pluginContext.resolveIdentityAddress).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('cancels pending location confirmation instead of geocoding slash replies', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(
        rootDir,
        eventsConfigWithCalendarHint({ enabled: false })
      );
      try {
        const { promptInput } = await harness.startLegacyEventFlowToLocationPrompt(24, {
          place: 'Baía do Mexilhoeiro'
        });
        const cancellation = harness.cancellationRegistrations.find((registration) =>
          registration.workflowId === 'event-location-selection'
        );
        expect(cancellation).toBeDefined();

        const result = await cancellation?.cancel({
          message: normalizedMessage({
            body: '/cancel',
            chatId: 'creator@c.us',
            senderWid: 'creator@c.us',
            authorWid: 'creator@c.us',
            context: 'private'
          }),
          actor: testActor('creator@c.us', ['creator@c.us']),
          actorIdentityId: 'identity-creator',
          actorWid: 'creator@c.us',
          scopeIds: [],
          cancelledFlows: []
        });

        expect(result).toMatchObject({
          workflowId: 'event-location-selection',
          cancelled: true,
          text: eventsManifest.defaultMessages['official.community-events.cancelled']
        });
        expect(harness.flowEngine.cancelPromptBySubject).toHaveBeenCalledWith({
          purpose: 'official.community-events.location.select',
          subjectId: promptInput.subjectId
        });
        expect(await harness.ephemeralStore.get(`event-location-selection:${promptInput.subjectId}`)).toBeUndefined();
        expect(await harness.ephemeralStore.get('event-location-selection-active-identity:identity-creator')).toBeUndefined();

        const handler = locationSelectionHandler(harness.flowEngine);
        await expect(handler({
          flowPromptId: 'location-prompt',
          purpose: 'official.community-events.location.select',
          subjectType: 'CommunityEventLocation',
          subjectId: promptInput.subjectId,
          voterIdentityId: 'identity-creator',
          voterWid: 'creator@lid',
          selectedOptions: [{
            id: 'location-query',
            label: '/cancel',
            number: 0,
            isFreeText: true
          }],
          selectionRule: PollSelectionRule.SINGLE
        }, harness.activeTransport)).resolves.toBe(false);
        expect(harness.pluginServiceCall.mock.calls.some(([request]) =>
          request.serviceId === GEOCODER_SERVICE_ID &&
          request.method === GEOCODER_RESOLVE_METHOD &&
          String((request.input as { query?: unknown } | undefined)?.query ?? '') === '/cancel'
        )).toBe(false);
        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('prefers hosted calendar publication subscription URLs in event hints', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const requestBody = init?.body as URLSearchParams;
      return new Response(JSON.stringify({
        ok: true,
        scope_id: 'scope-1',
        calendar_id: 'events',
        generation: Number(requestBody.get('generation')),
        body_sha256: requestBody.get('body_sha256'),
        subscription_url: 'https://topomare.example/plugins/local_event_calendar/feed.php?token=feed-token',
        calendar_url: 'https://topomare.example/index.php?/calendar',
        updated_on: '2026-07-16 21:18:54'
      }));
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const baseConfig = eventsConfigWithCalendarHint({
        enabled: true,
        template: 'Subscribe to {calendarDisplayName}: {calendarSubscriptionUrl}'
      });
      const calendar = baseConfig.calendars[0]!;
      const harness = await createCreationHarness(rootDir, {
        ...baseConfig,
        calendars: [{
          ...calendar,
          publication: {
            ...calendar.publication,
            enabled: true,
            endpointUrl: 'https://topomare.example/ws.php?format=json&method=wabp.piwigo.calendar.publish'
          }
        }]
      });
      try {
        await harness.completeEventFlow(24);

        expect(fetchMock).toHaveBeenCalled();
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'announce@g.us',
            kind: 'text',
            payload: expect.objectContaining({
              text: 'Subscribe to Events: https://topomare.example/plugins/local_event_calendar/feed.php?token=feed-token'
            })
          })
        ]));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.unstubAllGlobals();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('sends the configured calendar hint after creating an unplanned event group', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(rootDir, eventsConfigWithCalendarHint({
        enabled: true,
        template: 'Event {eventId}: {groupDisplayName}. Calendar: {calendarSubscriptionUrl}'
      }));
      try {
        await harness.completeEventFlow(2);

        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
        const hint = harness.activeTransport.sentMessages.find((entry) =>
          entry.chatId === 'announce@g.us' &&
          sentTextIncludes(entry, 'Calendar: https://operator.example/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token')
        );
        expect(hint).toMatchObject({
          kind: 'text',
          payload: {
            text: expect.stringContaining('Event evt-')
          }
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not send the event group hint for unplanned events when that trigger is disabled', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const baseConfig = eventsConfigWithCalendarHint({ enabled: false });
      const profile = baseConfig.eventProfiles[0]!;
      const harness = await createCreationHarness(rootDir, {
        ...baseConfig,
        eventProfiles: [{
          ...profile,
          eventGroupHint: {
            ...profile.eventGroupHint,
            sendForUnplannedEvents: false
          }
        }]
      });
      try {
        await harness.completeEventFlow(2);

        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalled();
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.chatId === 'announce@g.us' &&
          sentTextIncludes(entry, 'https://chat.whatsapp.com/invite-code')
        )).toBe(false);
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: {
              text: eventsManifest.defaultMessages['official.community-events.unplannedPublished']
            }
          })
        ]));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('skips an enabled calendar hint without failing event creation when the subscription token is missing', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(rootDir, eventsConfigWithCalendarHint({
        enabled: true,
        template: 'Subscribe: {calendarSubscriptionUrl}'
      }, ''));
      try {
        await harness.completeEventFlow(24);

        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalled();
        expect(harness.activeTransport.sentMessages).toEqual(expect.arrayContaining([
          expect.objectContaining({
            chatId: 'creator@lid',
            kind: 'text',
            payload: expect.objectContaining({
              text: eventsManifest.defaultMessages['official.community-events.pollPublished']
            })
          })
        ]));
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.chatId === 'announce@g.us' &&
          sentTextIncludes(entry, 'Subscribe:')
        )).toBe(false);
        const log = readFileSync(eventJsonLogPath({
          WHATSAPP_ACCOUNT_ID: 'profile-1',
          PLUGIN_DATABASE_DIR: rootDir
        } as never, 'scope-1'), 'utf8');
        expect(log).toContain('"action":"event.calendar_hint_skipped"');
        expect(log).toContain('"reason":"subscription_url_unavailable"');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  describe('event cancellation commands', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

  it('lets the event creator cancel an active event after confirmation', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCancellationHarness(rootDir);
      try {
        const eventId = insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-creator'
        });

        const result = await harness.run(`/event cancel ${eventId}`, {
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us'
        });

        expect(result.response).toEqual({ kind: 'none' });
        const startInput = harness.flowEngine.startFlow.mock.calls[0]?.[0];
        const lifecyclePrompt = startInput.definition.steps.confirm.promptForState({
          currentStepId: 'confirm',
          history: [],
          data: startInput.initialData
        });
        expect(lifecyclePrompt).toContain('Status: Active / Poll open');
        expect(lifecyclePrompt).not.toContain('active/poll_open');
        await completeCancelFlow(harness);

        expect(getEvent(harness.db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          calendarStatus: 'cancelled',
          cancelledByWid: 'creator@c.us',
          cancelledByLabel: 'creator@c.us'
        });
        expect(harness.activeTransport.sentMessages.at(-1)).toMatchObject({
          chatId: 'group@g.us',
          kind: 'text',
          payload: {
            text: expect.stringContaining('Event cancelled:')
          }
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('authorizes cancellation by durable identity across a creator address change', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const explainPermission = vi.fn(async () => ({ allowed: false, reasons: ['denied'] }));
      const harness = await createCancellationHarness(rootDir, { explainPermission });
      try {
        const eventId = insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-creator-address-change'
        });

        const result = await harness.run(`/event cancel ${eventId}`, {
          senderWid: 'creator@lid',
          authorWid: 'creator@lid'
        }, testActor('creator@lid', ['creator@lid', 'creator@c.us']));

        expect(result.response).toEqual({ kind: 'none' });
        expect(explainPermission).not.toHaveBeenCalled();
        expect(harness.dataStore.values()[0]).toMatchObject({
          actorWid: 'creator@c.us',
          actorIdentityId: 'identity-creator',
          creatorIdentityIds: { [eventId]: 'identity-creator' }
        });
        expect(harness.dataStore.values()[0]).not.toHaveProperty('actorAliases');

        await completeCancelFlow(harness);
        expect(explainPermission).not.toHaveBeenCalled();
        expect(getEvent(harness.db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          cancelledByWid: 'creator@c.us'
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not treat actor aliases as event ownership and checks manager permission once', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const explainPermission = vi.fn(async () => ({ allowed: false, reasons: ['denied'] }));
      const harness = await createCancellationHarness(rootDir, { explainPermission });
      try {
        const eventId = insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-alias-is-not-ownership'
        });

        const result = await harness.run(`/event cancel ${eventId}`, {
          senderWid: 'other@c.us',
          authorWid: 'other@c.us'
        }, testActor('other@c.us', ['other@c.us', 'creator@c.us'], 'identity-other'));

        expect(result.response).toMatchObject({
          kind: 'text',
          text: eventsManifest.defaultMessages['official.community-events.cancel.permissionDenied']
        });
        expect(explainPermission).toHaveBeenCalledTimes(1);
        expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
          actorIdentityId: 'identity-other',
          action: 'events.manage'
        }));
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('requires creator or events.manage permission to cancel by event id', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCancellationHarness(rootDir, {
        explainPermission: vi.fn(async () => ({
          allowed: false,
          reasons: ['denied']
        }))
      });
      try {
        const eventId = insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-denied'
        });

        const result = await harness.run(`/event cancel ${eventId}`, {
          senderWid: 'other@c.us',
          authorWid: 'other@c.us'
        });

        expect(result.response).toMatchObject({
          kind: 'text',
          text: eventsManifest.defaultMessages['official.community-events.cancel.permissionDenied']
        });
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        expect(getEvent(harness.db, eventId)?.eventStatus).toBe('active');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('lets an events.manage actor cancel another creator event', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const explainPermission = vi.fn(async () => ({
        allowed: true,
        reasons: []
      }));
      const harness = await createCancellationHarness(rootDir, { explainPermission });
      try {
        const eventId = insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-admin'
        });

        await harness.run(`/event cancel ${eventId}`, {
          senderWid: 'admin@c.us',
          authorWid: 'admin@c.us'
        });
        await completeCancelFlow(harness);

        expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
          actorIdentityId: 'identity-admin',
          action: 'events.manage',
          scopeId: 'scope-1',
          requiresCurrentManagedGroupMembership: false
        }));
        expect(getEvent(harness.db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          calendarStatus: 'cancelled',
          cancelledByWid: 'admin@c.us'
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('starts a selection flow when a display name matches multiple creator events', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCancellationHarness(rootDir);
      try {
        insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-one',
          groupTitle: 'Bouldering in Sintra',
          pollQuestion: 'Bouldering in Sintra'
        });
        insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          pollWaMsgId: 'poll-two',
          groupTitle: 'Bouldering in Cascais',
          pollQuestion: 'Bouldering in Cascais'
        });

        await harness.run('/event cancel Bouldering', {
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us'
        });

        const startInput = harness.flowEngine.startFlow.mock.calls[0]?.[0];
        expect(startInput.definition.initialStepId).toBe('event');
        expect(startInput.definition.steps.event).toMatchObject({
          kind: 'choice',
          options: expect.arrayContaining([
            expect.objectContaining({ label: expect.stringContaining('Bouldering in Sintra') }),
            expect.objectContaining({ label: expect.stringContaining('Bouldering in Cascais') })
          ])
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('resolves /event cancel inside an event subgroup and dismantles it before marking cancelled', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const dismantleManagedGroup = vi.fn(async () => ({
        chatId: 'event-group@g.us',
        removedWids: ['creator@c.us'],
        failedRemovals: [],
        archiveReplay: {
          chatId: 'event-group@g.us',
          fetched: 0,
          considered: 0,
          archived: 0,
          skipped: 0,
          skippedReasons: {}
        },
        steps: [{ name: 'deleteChat' as const, status: 'succeeded' as const }],
        communityUnlinked: false,
        left: true,
        chatDeleted: true,
        managementMarkedLeft: true
      }));
      const harness = await createCancellationHarness(rootDir, { dismantleManagedGroup });
      try {
        const eventId = insertEventFixture(harness.db, {
          actorWid: 'creator@c.us',
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-subgroup',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra',
          closedAt: '2026-07-11T00:30:00.000Z'
        });

        await harness.run('/event cancel', {
          chatId: 'event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us'
        });
        await completeCancelFlow(harness);

        expect(dismantleManagedGroup).toHaveBeenCalledWith({
          scopeId: 'scope-1',
          chatId: 'event-group@g.us',
          reason: 'event cancellation'
        });
        expect(getEvent(harness.db, eventId)?.eventStatus).toBe('cancelled');
        expect(markEventCleaned(harness.db, {
          eventId,
          expectedUpdatedAt: getEvent(harness.db, eventId)!.updatedAt,
          cleanedAt: '2026-08-03T12:00:00.000Z'
        })).toBe(false);
        expect(getEvent(harness.db, eventId)?.eventStatus).toBe('cancelled');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  });

  it('authorizes event edits by durable identity and persists only canonical authorization state', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          actorWid: 'creator@c.us',
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-edit-address-change',
          subgroupChatId: 'event-group@g.us',
          closedAt: '2026-07-11T00:30:00.000Z'
        });

        const result = await harness.run('/event edit', {
          chatId: 'event-group@g.us',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          context: 'group'
        });

        expect(result.response).toEqual({ kind: 'none' });
        expect(harness.pluginContext.explainPermission).not.toHaveBeenCalled();
        expect(harness.dataStore.values()[0]).toMatchObject({
          actorWid: 'creator@c.us',
          actorIdentityId: 'identity-creator',
          creatorIdentityId: 'identity-creator'
        });
        expect(harness.dataStore.values()[0]).not.toHaveProperty('actorAliases');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('starts an open-poll edit and confirms that the refreshed poll restarts responses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-open-poll-edit-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-open-edit',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-open-edit'
        });

        const result = await harness.run(`/event edit ${eventId}`, {
          chatId: 'source@g.us',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          context: 'group'
        });

        expect(result.response).toEqual({ kind: 'none' });
        const definition = harness.flowEngine.startFlow.mock.calls[0]?.[0].definition;
        const confirmStep = Object.values(definition.steps as Record<string, { id: string; prompt: string }>)
          .find((step) => step.id.startsWith('confirm-'));
        expect(confirmStep?.prompt).toContain('refreshed WhatsApp poll');
        expect(confirmStep?.prompt).toContain('restarts all poll responses');
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('completes a registered open-poll edit flow by swapping the poll under the same event id', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-open-poll-edit-complete-db-'));
    try {
      const baseConfig = parseEventsConfig({ enabled: true });
      const baseProfile = baseConfig.eventProfiles[0]!;
      const harness = await createCreationHarness(rootDir, parseEventsConfig({
        ...baseConfig,
        eventProfiles: [{
          ...baseProfile,
          eventEditAnnouncement: {
            enabled: true,
            template: 'OPEN EDIT {eventId} by {editorDisplayName}'
          }
        }]
      }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-open-edit-complete',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-open-edit-old',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });

        await harness.run(`/event edit ${eventId}`, {
          chatId: 'source@g.us',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          senderDisplayName: 'Alice',
          context: 'group'
        });
        const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
        const definition = startInput.definition;
        let state: any = {
          currentStepId: definition.initialStepId,
          history: [],
          data: startInput.initialData
        };
        state = selectAllEventEditFields(definition, state);
        for (const answer of ['1', 'Sintra', '2026-07-11', '10:30', 'Trad']) {
          const resolution = resolveFlowStepInput(definition, state, answer);
          expect(resolution.status).toBe('continue');
          state = resolution.state;
        }
        const confirmation = resolveFlowStepInput(definition, state, '1');
        expect(confirmation.status).toBe('complete');
        harness.flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-1',
          flowType: definition.flowType,
          scopeId: 'scope-1',
          chatId: 'creator@lid',
          state: confirmation.state
        });

        await expect(flowCompletionHandler(harness.flowEngine, definition.flowType)({
          flowSessionId: 'flow-session-1'
        }, harness.activeTransport)).resolves.toBe(true);

        expect(getEvent(db, eventId)).toMatchObject({
          id: eventId,
          pollWaMsgId: 'poll-1',
          pollGeneration: 2,
          groupLifecycleStatus: 'poll_open',
          groupTitle: 'Trad in Sintra: Sat, 11-07-26, 10h30'
        });
        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
          method: POLL_ASSISTANT_LIFECYCLE_INSPECT_METHOD,
          input: {
            groupWid: 'announce@g.us',
            sourceIdempotencyKey: `community-events:attendance:${eventId}:2`
          }
        }));
        expect(harness.pollAssistantLifecycleServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
          input: expect.objectContaining({
            sourceIdempotencyKey: `community-events:attendance:${eventId}:2`,
            presentationOwner: 'source_plugin'
          })
        }));
        expect(harness.releasePollSendReceipt).not.toHaveBeenCalled();
        expect(harness.activeTransport.sentMessages).toContainEqual(expect.objectContaining({
          kind: 'deleteMessage',
          payload: { messageId: 'poll-open-edit-old' }
        }));
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'Event updated:')
        )).toBe(true);
        expect(harness.activeTransport.sentMessages).toContainEqual({
          chatId: 'announce@g.us',
          kind: 'text',
          payload: {
            text: `OPEN EDIT ${eventId} by Alice`,
            options: {
              idempotencyKey: `community-events:event_edit:${eventId}:flow-session-1`
            }
          }
        });
        expect(getEventEditRepair(db, 'flow-session-1')).toMatchObject({
          eventId,
          status: 'completed'
        });
        expect(getEventAnnouncementDeliveryClaim(
          db,
          eventId,
          'event_edit',
          'flow-session-1'
        )).toMatchObject({ status: 'sent' });
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.close,
          payload: {
            eventId,
            pollGeneration: 2,
            pollWaMsgId: 'poll-1'
          },
          dedupeKey: `${EVENTS_JOBS.close}:${eventId}:poll-generation:2`
        }));
        expect(listEventAnnouncementMessages(db, eventId)).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'poll', messageId: 'poll-1' }),
          expect.objectContaining({
            kind: 'event_edit',
            deliveryKey: 'flow-session-1',
            chatId: 'announce@g.us'
          })
        ]));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('converts a future open-poll event in place when its edited poll close is already past', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-open-poll-edit-unplanned-db-'));
    try {
      const baseConfig = parseEventsConfig({ enabled: true });
      const baseProfile = baseConfig.eventProfiles[0]!;
      const harness = await createCreationHarness(rootDir, parseEventsConfig({
        ...baseConfig,
        eventProfiles: [{
          ...baseProfile,
          poll: {
            ...baseProfile.poll,
            closeOffsetHoursBeforeStart: 72
          }
        }]
      }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-open-edit-convert-unplanned',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-open-edit-convert-old',
          startsAt: '2026-08-25T08:30:00.000Z',
          closeAt: '2026-08-22T08:30:00.000Z',
          cleanupAt: '2026-08-27T12:30:00.000Z',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const oldPollArtifact = recordEventAnnouncementMessage(db, {
          eventId,
          scopeId: 'scope-1',
          kind: 'poll',
          deliveryKey: 'initial',
          chatId: 'announce@g.us',
          messageId: 'poll-open-edit-convert-old',
          createdAt: '2026-08-01T00:00:00.000Z'
        });

        await harness.run(`/event edit ${eventId}`, {
          chatId: 'source@g.us',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          senderDisplayName: 'Alice',
          context: 'group'
        });
        const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
        const definition = startInput.definition;
        let state: any = {
          currentStepId: definition.initialStepId,
          history: [],
          data: startInput.initialData
        };
        state = selectAllEventEditFields(definition, state);
        for (const answer of ['1', 'Sintra', '2026-08-22', '09:30', 'Trad']) {
          const resolution = resolveFlowStepInput(definition, state, answer);
          expect(resolution.status).toBe('continue');
          state = resolution.state;
        }
        const confirmation = resolveFlowStepInput(definition, state, '1');
        expect(confirmation.status).toBe('complete');
        harness.flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-1',
          flowType: definition.flowType,
          scopeId: 'scope-1',
          chatId: 'creator@lid',
          state: confirmation.state
        });

        await expect(flowCompletionHandler(harness.flowEngine, definition.flowType)({
          flowSessionId: 'flow-session-1'
        }, harness.activeTransport)).resolves.toBe(true);

        expect(getEvent(db, eventId)).toMatchObject({
          id: eventId,
          origin: 'unplanned',
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          pollGeneration: 2,
          pollOptions: [],
          localDate: '2026-08-22',
          spanKind: 'day_trip',
          subgroupChatId: 'event-group@g.us'
        });
        expect(getEvent(db, eventId)).not.toHaveProperty('pollWaMsgId');
        expect(harness.pollAssistantLifecycleServiceCall).not.toHaveBeenCalledWith(expect.objectContaining({
          method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD
        }));
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.cancellationCleanup,
          payload: { eventId }
        }));
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.complete,
          payload: { eventId }
        }));
        expect(listEventAnnouncementMessages(db, eventId).find((artifact) => artifact.id === oldPollArtifact.id))
          .toMatchObject({ deletionStatus: 'pending', deletionAttemptCount: 0 });
        expect(harness.activeTransport.sentMessages).toContainEqual(expect.objectContaining({
          chatId: 'announce@g.us',
          kind: 'text',
          payload: expect.objectContaining({
            options: expect.objectContaining({ quotedMessageId: 'poll-open-edit-convert-old' })
          })
        }));
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'converted to an unplanned event')
        )).toBe(true);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps a failed open-poll edit announcement repair durable and enqueues editRepair', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-open-poll-edit-repair-db-'));
    try {
      const baseConfig = parseEventsConfig({ enabled: true });
      const baseProfile = baseConfig.eventProfiles[0]!;
      const harness = await createCreationHarness(rootDir, parseEventsConfig({
        ...baseConfig,
        eventProfiles: [{
          ...baseProfile,
          eventEditAnnouncement: {
            enabled: true,
            template: 'OPEN EDIT {eventId}'
          }
        }]
      }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-open-edit-repair',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-open-edit-repair-old',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const originalSendText = harness.activeTransport.sendText.bind(harness.activeTransport);
        vi.spyOn(harness.activeTransport, 'sendText').mockImplementation(
          async (chatId, text, options) => {
            if (chatId === 'announce@g.us') {
              throw new Error('announcement transport unavailable');
            }
            return originalSendText(chatId, text, options);
          }
        );

        await completeRegisteredOpenPollEdit(harness, eventId, 'flow-session-1');

        expect(getEvent(db, eventId)).toMatchObject({
          pollWaMsgId: 'poll-1',
          pollGeneration: 2
        });
        expect(getEventEditRepair(db, 'flow-session-1')).toMatchObject({
          status: 'pending',
          lastError: expect.stringContaining('announcement transport unavailable')
        });
        expect(getEventAnnouncementDeliveryClaim(
          db,
          eventId,
          'event_edit',
          'flow-session-1'
        )).toMatchObject({ status: 'uncertain' });
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.editRepair,
          payload: { operationId: 'flow-session-1', attempt: 0 },
          dedupeKey: `${EVENTS_JOBS.editRepair}:flow-session-1:initial`
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('periodically recovers a durable pending replacement when its initial queue handoff fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-open-poll-edit-pending-handoff-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-open-edit-pending-handoff',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-open-edit-pending-handoff-old',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        harness.pollAssistantLifecycleServiceCall.mockImplementation(async (request) => {
          if (request.method === POLL_ASSISTANT_LIFECYCLE_INSPECT_METHOD) {
            return { kind: 'unavailable', reason: 'not_found' };
          }
          throw new Error('poll provider unavailable');
        });
        harness.enqueuePluginJob.mockRejectedValueOnce(new Error('queue unavailable'));

        await completeRegisteredOpenPollEdit(harness, eventId, 'flow-session-1');

        expect(getEvent(db, eventId)).toMatchObject({
          pollWaMsgId: 'poll-open-edit-pending-handoff-old',
          pollGeneration: 1,
          groupLifecycleStatus: 'poll_open'
        });
        expect(getEventPollReplacement(db, 'flow-session-1')).toMatchObject({
          status: 'pending',
          failureCount: 1,
          lastError: 'poll provider unavailable'
        });
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.pollReplacement,
          payload: { operationId: 'flow-session-1' }
        }));

        const { queueAdd } = harness;
        queueAdd.mockClear();
        createEventsHooks(bindHostPluginJobs({
          ...harness.pluginContext,
          flowEngine: undefined,
          logger: { error: vi.fn() }
        }) as never, {
          recoverJobs: false,
          recoverJobHandoffs: true
        });
        await vi.advanceTimersByTimeAsync(EVENT_QUEUE_HANDOFF_RECOVERY_SWEEP_MS);

        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.pollReplacement,
            scopeId: 'scope-1',
            payload: { operationId: 'flow-session-1' }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(`${EVENTS_JOBS.pollReplacement}%3Aflow-session-1%3Astartup%3Acore`)
        }));
      } finally {
        vi.clearAllTimers();
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('periodically repairs close scheduling after both the direct and fallback enqueue fail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-open-poll-edit-close-repair-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-open-edit-close-repair',
          groupLifecycleStatus: 'poll_open',
          pollWaMsgId: 'poll-open-edit-close-repair-old',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        let closeRejected = false;
        let fallbackRejected = false;
        harness.enqueuePluginJob.mockImplementation(async (request) => {
          if (request.jobName === EVENTS_JOBS.close && !closeRejected) {
            closeRejected = true;
            throw new Error('close queue unavailable');
          }
          if (
            request.jobName === EVENTS_JOBS.pollReplacement &&
            request.dedupeKey?.includes(':close-repair:') &&
            !fallbackRejected
          ) {
            fallbackRejected = true;
            throw new Error('fallback queue unavailable');
          }
        });

        await completeRegisteredOpenPollEdit(harness, eventId, 'flow-session-1');

        expect(getEvent(db, eventId)).toMatchObject({
          pollWaMsgId: 'poll-1',
          pollGeneration: 2,
          groupLifecycleStatus: 'poll_open'
        });
        expect(harness.enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.pollReplacement,
          payload: { operationId: 'flow-session-1' },
          dedupeKey: `${EVENTS_JOBS.pollReplacement}:flow-session-1:close-repair:2`
        }));
        expect(closeRejected).toBe(true);
        expect(fallbackRejected).toBe(true);
        expect(harness.activeTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'did not synchronize')
        )).toBe(true);

        const { queueAdd } = harness;
        queueAdd.mockClear();
        await expect(recoverEventQueueHandoffs(bindHostPluginJobs({
          ...harness.pluginContext,
          flowEngine: undefined,
          logger: { error: vi.fn() }
        }) as never, {
          now: new Date('2026-07-01T12:00:30.000Z')
        })).resolves.toBe(2);
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.close,
            scopeId: 'scope-1',
            payload: {
              eventId,
              pollGeneration: 2,
              pollWaMsgId: 'poll-1'
            }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(`${EVENTS_JOBS.close}%3A${eventId}`)
        }));
        expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: EVENTS_PLUGIN_ID,
            jobName: EVENTS_JOBS.complete,
            scopeId: 'scope-1',
            payload: { eventId }
          })
        }, expect.objectContaining({
          jobId: expect.stringContaining(`${EVENTS_JOBS.complete}%3A${eventId}%3Astartup`)
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'cancelled', eventStatus: 'cancelled', groupLifecycleStatus: 'poll_closed' },
    { label: 'failed', eventStatus: 'failed', groupLifecycleStatus: 'poll_closed' },
    { label: 'missed', eventStatus: 'failed', groupLifecycleStatus: 'missed' }
  ] as const)(
    'does not select a $label event for a subgroup-originated /event edit',
    async ({ eventStatus, groupLifecycleStatus }) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), 'events-command-db-'));
      try {
        const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
        try {
          const db = eventsDatabase(harness.registry);
          insertEventFixture(db, {
            eventStatus,
            groupLifecycleStatus,
            pollWaMsgId: `poll-edit-${eventStatus}`,
            subgroupChatId: 'event-group@g.us',
            closedAt: '2026-07-11T00:30:00.000Z'
          });

          const result = await harness.run('/event edit', {
            chatId: 'event-group@g.us',
            senderWid: 'creator@c.us',
            authorWid: 'creator@c.us',
            context: 'group'
          });

          expect(result).toMatchObject({
            handled: true,
            response: {
              kind: 'text',
              text: eventsManifest.defaultMessages['official.community-events.edit.noEvents']
            }
          });
          expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        } finally {
          harness.registry.closeAll();
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    }
  );

  it('rejects an /event edit when the event becomes non-editable during location disambiguation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-edit-status-race-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-edit-status-race',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          subgroupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          closedAt: '2026-07-11T00:30:00.000Z',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const before = getEvent(db, eventId)!;
        const { activeTransport } = await startTitleUpdateToLocationPrompt(harness, {
          subgroupChatId: 'event-group@g.us',
          place: 'Cascais',
          localDate: '2026-08-04',
          localTime: '15:30',
          style: 'Trad'
        });

        db.run(
          `UPDATE event_records
              SET event_status = 'cancelled'
            WHERE id = ?`,
          eventId
        );
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          updatedAt: before.updatedAt
        });

        await completeLocationSelection(harness.flowEngine, activeTransport, [{
          id: '0',
          label: 'Cascais, Lisbon, Portugal',
          number: 1
        }], {
          place: 'Cascais',
          optionLabels: ['Cascais, Lisbon, Portugal']
        });

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'cancelled',
          groupTitle: before.groupTitle,
          subgroupTitle: before.subgroupTitle,
          answers: before.answers,
          eventLocation: before.eventLocation,
          updatedAt: before.updatedAt
        });
        expect(activeTransport.sentMessages).toContainEqual({
          chatId: 'creator@lid',
          kind: 'text',
          payload: {
            text: eventsManifest.defaultMessages['official.community-events.update.invalid']
          }
        });
        expect(activeTransport.sentMessages).not.toContainEqual(expect.objectContaining({ kind: 'setGroupSubject' }));
        expect(harness.enqueuePluginJob).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('announces one changed /event edit durably and suppresses retry and no-op duplicates', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-05T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-edit-announcement-command-db-'));
    try {
      const baseConfig = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
      const baseProfile = baseConfig.eventProfiles[0]!;
      const announcementTemplate = 'EDIT {eventId}: {previousGroupDisplayName} -> {groupDisplayName} by {editorDisplayName}';
      const harness = await createCreationHarness(rootDir, parseEventsConfig({
        enabled: true,
        timezone: 'Europe/Lisbon',
        calendars: baseConfig.calendars,
        eventProfiles: [{
          ...baseProfile,
          eventEditAnnouncement: {
            enabled: true,
            template: announcementTemplate
          }
        }]
      }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          id: 'evt-edit-announcement',
          pollWaMsgId: 'poll-edit-announcement',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Bouldering in Sintra: Mon, 10-08-26',
          subgroupTitle: 'Bouldering in Sintra: Mon, 10-08-26',
          answers: {
            place: 'Sintra',
            startDate: '2026-08-10',
            startTime: '09:30',
            style: 'Bouldering'
          },
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          },
          startsAt: '2026-08-10T08:30:00.000Z',
          startsAtUtc: '2026-08-10T08:30:00.000Z',
          localDate: '2026-08-10',
          localTime: '09:30',
          place: 'Sintra',
          closeAt: '2026-08-10T00:30:00.000Z',
          cleanupAt: '2026-08-12T08:30:00.000Z',
          calendarDurationMinutes: 240,
          calendarLocation: 'Sintra',
          closedAt: '2026-08-10T00:30:00.000Z'
        });
        harness.flowEngine.startFlow
          .mockReset()
          .mockImplementationOnce(eventFlowStartMock({ flowSessionId: 'flow-edit-changed' }).getMockImplementation()!)
          .mockImplementationOnce(eventFlowStartMock({ flowSessionId: 'flow-edit-noop' }).getMockImplementation()!);
        const activeTransport = new MockTransportAdapter();

        const completeEdit = async (flowSessionId: string, style: string) => {
          const started = await harness.run('/event edit', {
            chatId: 'event-group@g.us',
            senderWid: 'creator@lid',
            authorWid: 'creator@lid',
            senderDisplayName: 'Alice',
            context: 'group'
          });
          expect(started).toMatchObject({ handled: true });

          const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
          const definition = startInput.definition;
          let state: any = {
            currentStepId: definition.initialStepId,
            history: [],
            data: startInput.initialData
          };
          state = selectAllEventEditFields(definition, state);
          for (const answer of ['1', 'Sintra', '2026-08-10', '09:30', style]) {
            const resolution = resolveFlowStepInput(definition, state, answer);
            expect(resolution.status).toBe('continue');
            state = resolution.state;
          }
          const confirmation = resolveFlowStepInput(definition, state, '1');
          expect(confirmation.status).toBe('complete');
          harness.flowEngine.getSessionSnapshot.mockResolvedValue({
            id: flowSessionId,
            flowType: definition.flowType,
            scopeId: 'scope-1',
            chatId: 'creator@lid',
            state: confirmation.state
          });
          const handler = flowCompletionHandler(harness.flowEngine, definition.flowType);
          await expect(handler({ flowSessionId }, activeTransport)).resolves.toBe(true);
          return handler;
        };

        const changedHandler = await completeEdit('flow-edit-changed', 'Trad');
        const expectedAnnouncement =
          `EDIT ${eventId}: Bouldering in Sintra: Mon, 10-08-26 -> Trad in Sintra: Mon, 10-08-26, 09h30 by Alice`;
        const announcements = () => activeTransport.sentMessages.filter((entry) =>
          entry.chatId === 'announce@g.us' && entry.kind === 'text'
        );
        expect(announcements()).toEqual([{
          chatId: 'announce@g.us',
          kind: 'text',
          payload: {
            text: expectedAnnouncement,
            options: {
              idempotencyKey: `community-events:event_edit:${eventId}:flow-edit-changed`
            }
          }
        }]);
        expect(listEventAnnouncementMessages(db, eventId)).toEqual([
          expect.objectContaining({
            eventId,
            kind: 'event_edit',
            deliveryKey: 'flow-edit-changed',
            chatId: 'announce@g.us'
          })
        ]);

        await expect(changedHandler(
          { flowSessionId: 'flow-edit-changed' },
          activeTransport
        )).resolves.toBe(false);
        expect(announcements()).toHaveLength(1);

        await completeEdit('flow-edit-noop', 'Trad');
        expect(announcements()).toHaveLength(1);
        expect(listEventAnnouncementMessages(db, eventId)).toHaveLength(1);
        expect(activeTransport.sentMessages.some((entry) =>
          entry.chatId === 'creator@lid' &&
          entry.kind === 'text' &&
          sentTextIncludes(entry, 'No event changes were needed')
        )).toBe(true);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each([
    { place: 'Sintra', label: 'Sintra, Lisbon, Portugal', timezone: 'Europe/Lisbon', latitude: 38.8029, longitude: -9.3817 },
    { place: 'Ponta Delgada', label: 'Ponta Delgada, Azores, Portugal', timezone: 'Atlantic/Azores', latitude: 37.7412, longitude: -25.6756 }
  ])('disambiguates an event location change from $timezone before updating its local schedule', async (previousLocation) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-title-location-db-'));
    try {
      const ephemeralStore = new JsonRoundTripPluginEphemeralStore(EVENTS_PLUGIN_ID);
      const harness = await createCreationHarness(
        rootDir,
        parseEventsConfig({ enabled: true }),
        ephemeralStore
      );
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          timezone: previousLocation.timezone,
          pollWaMsgId: 'poll-title-location',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          subgroupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          closedAt: '2026-07-11T00:30:00.000Z',
          eventLocation: {
            source: 'question',
            displayLabel: previousLocation.place,
            resolvedLabel: previousLocation.label,
            latitude: previousLocation.latitude,
            longitude: previousLocation.longitude,
            timezone: previousLocation.timezone,
            query: previousLocation.place,
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const before = getEvent(db, eventId);

        const { activeTransport, promptInput } = await startTitleUpdateToLocationPrompt(harness, {
          subgroupChatId: 'event-group@g.us',
          place: 'Cascais',
          localDate: '2026-08-04',
          localTime: '15:30',
          style: 'Bouldering'
        });

        expect(harness.pluginServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: GEOCODER_SERVICE_ID,
          method: GEOCODER_RESOLVE_METHOD,
          scopeId: 'scope-1',
          actorIdentityId: 'identity-creator',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          input: expect.objectContaining({ query: 'Cascais' })
        }));
        expect(promptInput).toMatchObject({
          purpose: 'official.community-events.location.select',
          subjectType: 'CommunityEventLocation',
          subjectId: expect.any(String),
          question: renderEventLocationQuestion(
            eventsManifest.defaultMessages['official.community-events.location.select'] ?? '',
            'Cascais',
            'Cascais'
          ),
          options: [{ id: '0', label: 'Cascais, Lisbon, Portugal' }],
          freeTextOption: {
            id: 'location-query',
            label: eventsManifest.defaultMessages['official.community-events.location.freeText']
          },
          recipientWids: ['creator@lid'],
          eligibleVoterIdentityIds: ['identity-creator']
        });
        expect(promptInput).not.toHaveProperty('presentation');
        expect(promptInput.privateDeliveryFallback).toBeUndefined();
        expect(await ephemeralStore.get(`event-location-selection:${promptInput.subjectId}`)).toMatchObject({
          kind: 'update',
          eventId,
          responseChatId: 'creator@lid',
          displayPlace: 'Cascais',
          searchQuery: 'Cascais',
          candidates: [{ label: 'Cascais, Lisbon, Portugal' }]
        });
        expect(await ephemeralStore.get('event-location-selection-active-identity:identity-creator')).toBe(promptInput.subjectId);
        expect(getEvent(db, eventId)).toEqual(before);
        expect(activeTransport.sentMessages).not.toContainEqual(expect.objectContaining({ kind: 'setGroupSubject' }));

        await completeLocationSelection(harness.flowEngine, activeTransport, [{
          id: '0',
          label: 'Cascais, Lisbon, Portugal',
          number: 1
        }], {
          place: 'Cascais',
          optionLabels: ['Cascais, Lisbon, Portugal']
        });

        expect(getEvent(db, eventId)).toMatchObject({
          id: eventId,
          timezone: 'Europe/Lisbon',
          localDate: '2026-08-04',
          localTime: '15:30',
          startsAt: '2026-08-04T14:30:00.000Z',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Bouldering in Cascais: Tue, 04-08-26, 15h30',
          subgroupTitle: 'Bouldering in Cascais: Tue, 04-08-26, 15h30',
          answers: expect.objectContaining({ place: 'Cascais' }),
          eventLocation: {
            source: 'question',
            displayLabel: 'Cascais',
            resolvedLabel: 'Cascais, Lisbon, Portugal',
            latitude: 38.6968,
            longitude: -9.4215,
            timezone: 'Europe/Lisbon',
            query: 'Cascais',
            provider: 'nominatim',
            providerRef: '67890'
          }
        });
        expect(activeTransport.sentMessages).toContainEqual({
          chatId: 'event-group@g.us',
          kind: 'setGroupSubject',
          payload: { subject: 'Bouldering in Cascais: Tue, 04-08-26, 15h30' }
        });
        expect(await ephemeralStore.get(`event-location-selection:${promptInput.subjectId}`)).toBeUndefined();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps the /event edit display place while refining a non-empty geocoder search', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-title-location-refine-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-title-location-refine',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          subgroupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          closedAt: '2026-07-11T00:30:00.000Z',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const before = getEvent(db, eventId);
        const { activeTransport } = await startTitleUpdateToLocationPrompt(harness, {
          subgroupChatId: 'event-group@g.us',
          place: 'Merlin',
          localDate: '2026-08-04',
          localTime: '15:30',
          style: 'Bouldering'
        });

        await completeLocationSelection(harness.flowEngine, activeTransport, [{
          id: 'location-query',
          label: 'Colares, sintra',
          number: 0,
          isFreeText: true
        }], {
          place: 'Merlin'
        });

        expect(harness.pluginServiceCall).toHaveBeenCalledWith(expect.objectContaining({
          serviceId: GEOCODER_SERVICE_ID,
          method: GEOCODER_RESOLVE_METHOD,
          input: expect.objectContaining({ query: 'Colares, sintra' })
        }));
        const refinedPromptInput = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        expect(refinedPromptInput).toMatchObject({
          purpose: 'official.community-events.location.select',
          question: renderEventLocationQuestion(
            eventsManifest.defaultMessages['official.community-events.location.select'] ?? '',
            'Merlin',
            'Colares, sintra'
          ),
          options: [{ id: '0', label: 'Colares, Sintra, Lisbon, 2705-190, Portugal' }]
        });
        expect(await harness.ephemeralStore.get(
          `event-location-selection:${refinedPromptInput.subjectId}`
        )).toMatchObject({
          kind: 'update',
          eventId,
          displayPlace: 'Merlin',
          searchQuery: 'Colares, sintra'
        });
        expect(getEvent(db, eventId)).toEqual(before);

        await completeLocationSelection(harness.flowEngine, activeTransport, [{
          id: '0',
          label: 'Colares, Sintra, Lisbon, 2705-190, Portugal',
          number: 1
        }], {
          place: 'Merlin',
          searchQuery: 'Colares, sintra',
          optionLabels: ['Colares, Sintra, Lisbon, 2705-190, Portugal']
        });

        expect(getEvent(db, eventId)).toMatchObject({
          id: eventId,
          groupTitle: 'Bouldering in Merlin: Tue, 04-08-26, 15h30',
          subgroupTitle: 'Bouldering in Merlin: Tue, 04-08-26, 15h30',
          answers: expect.objectContaining({ place: 'Merlin' }),
          eventLocation: {
            source: 'question',
            displayLabel: 'Merlin',
            resolvedLabel: 'Colares, Sintra, Lisbon, 2705-190, Portugal',
            latitude: 38.7991,
            longitude: -9.4469,
            timezone: 'Europe/Lisbon',
            query: 'Colares, sintra',
            provider: 'nominatim',
            providerRef: 'colares-1'
          }
        });
        expect(activeTransport.sentMessages).toContainEqual({
          chatId: 'event-group@g.us',
          kind: 'setGroupSubject',
          payload: { subject: 'Bouldering in Merlin: Tue, 04-08-26, 15h30' }
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps a changed /event edit location open for free-text retry after zero geocoder results', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-title-location-empty-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-title-location-empty',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const before = getEvent(db, eventId);

        const { activeTransport, promptInput } = await startTitleUpdateToLocationPrompt(harness, {
          subgroupChatId: 'event-group@g.us',
          place: 'Nowhere',
          localDate: '2026-08-04',
          localTime: '15:30',
          style: 'Bouldering'
        });

        expect(promptInput).toMatchObject({
          purpose: 'official.community-events.location.select',
          subjectType: 'CommunityEventLocation',
          subjectId: expect.any(String),
          question: renderEventLocationQuestion(
            eventsManifest.defaultMessages['official.community-events.location.noResults'] ?? '',
            'Nowhere',
            'Nowhere'
          ),
          options: [],
          freeTextOption: {
            id: 'location-query',
            label: eventsManifest.defaultMessages['official.community-events.location.freeText']
          },
          recipientWids: ['creator@lid'],
          eligibleVoterIdentityIds: ['identity-creator']
        });
        expect(promptInput.question).toContain('still in progress — nothing failed');
        expect(promptInput.question).toContain('coordinates used for the weather forecast');
        expect(promptInput.question).toContain('Enter a more specific search');
        expect(promptInput.question).toContain('does not change the name or location shown in the event');
        expect(promptInput).not.toHaveProperty('presentation');
        expect(promptInput.privateDeliveryFallback).toBeUndefined();
        expect(await harness.ephemeralStore.get(`event-location-selection:${promptInput.subjectId}`)).toMatchObject({
          kind: 'update',
          eventId,
          responseChatId: 'creator@lid',
          displayPlace: 'Nowhere',
          searchQuery: 'Nowhere',
          candidates: []
        });
        expect(getEvent(db, eventId)).toEqual(before);
        expect(activeTransport.sentMessages).not.toContainEqual(expect.objectContaining({ kind: 'setGroupSubject' }));
        expect(activeTransport.sentMessages.some((entry) =>
          sentTextIncludes(entry, 'I could not find a result for “Nowhere”.')
        )).toBe(false);

        await completeLocationSelection(harness.flowEngine, activeTransport, [{
          id: 'location-query',
          label: 'Sintra',
          number: 0,
          isFreeText: true
        }], {
          place: 'Nowhere',
          optionLabels: [],
          questionKey: 'official.community-events.location.noResults'
        });

        const refinedPromptInput = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        expect(refinedPromptInput).toMatchObject({
          question: renderEventLocationQuestion(
            eventsManifest.defaultMessages['official.community-events.location.select'] ?? '',
            'Nowhere',
            'Sintra'
          ),
          options: [
            { id: '0', label: 'Sintra, Lisbon, Portugal' },
            { id: '1', label: 'Portela de Sintra, Sintra, Lisbon, Portugal' }
          ]
        });
        expect(await harness.ephemeralStore.get(
          `event-location-selection:${refinedPromptInput.subjectId}`
        )).toMatchObject({
          kind: 'update',
          eventId,
          displayPlace: 'Nowhere',
          searchQuery: 'Sintra'
        });
        expect(getEvent(db, eventId)).toEqual(before);

        await completeLocationSelection(harness.flowEngine, activeTransport, undefined, {
          place: 'Nowhere',
          searchQuery: 'Sintra'
        });

        expect(getEvent(db, eventId)).toMatchObject({
          id: eventId,
          groupTitle: 'Bouldering in Nowhere: Tue, 04-08-26, 15h30',
          subgroupTitle: 'Bouldering in Nowhere: Tue, 04-08-26, 15h30',
          answers: expect.objectContaining({ place: 'Nowhere' }),
          eventLocation: {
            source: 'question',
            displayLabel: 'Nowhere',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: 'already-expired cleanup deadline',
      now: '2026-08-03T12:00:00.000Z',
      expectedRunAt: undefined,
      expectedDedupePart: 'past-update:'
    },
    {
      label: 'past start with a future cleanup deadline',
      now: '2026-07-12T08:00:00.000Z',
      expectedRunAt: '2026-07-13T12:30:00.000Z',
      expectedDedupePart: 'updated:2026-07-13T12:30:00.000Z'
    }
  ])('marks an edited past event completed and queues canonical cleanup for $label', async ({
    now,
    expectedRunAt,
    expectedDedupePart
  }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-title-update-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-title-update',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Old event title',
          subgroupTitle: 'Old event title',
          updatedAt: now,
          closedAt: '2026-07-11T00:30:00.000Z',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const started = await harness.run('/event edit', {
          chatId: 'event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });
        expect(started).toMatchObject({ handled: true });

        const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
        const definition = startInput.definition;
        let state: any = {
          currentStepId: definition.initialStepId,
          history: [],
          data: startInput.initialData
        };
        state = selectAllEventEditFields(definition, state);
        for (const answer of ['1', 'Sintra', '2026-07-11', '09:30', 'Trad']) {
          const resolution = resolveFlowStepInput(definition, state, answer);
          expect(resolution.status).toBe('continue');
          state = resolution.state;
        }
        expect(definition.steps['confirm-climbing'].promptForState(state))
          .not.toContain('Managed subgroup cleanup:');
        expect(definition.steps['confirm-climbing'].promptForState(state))
          .toContain('Confirming marks the event completed now');
        const confirmation = resolveFlowStepInput(definition, state, '1');
        expect(confirmation.status).toBe('complete');
        state = confirmation.state;

        harness.flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-1',
          flowType: definition.flowType,
          scopeId: 'scope-1',
          chatId: 'creator@c.us',
          state
        });
        const handler = flowCompletionHandler(harness.flowEngine, definition.flowType);
        const activeTransport = new MockTransportAdapter();
        await expect(handler({ flowSessionId: 'flow-session-1' }, activeTransport)).resolves.toBe(true);

        expect(activeTransport.sentMessages).toContainEqual({
          chatId: 'event-group@g.us',
          kind: 'setGroupSubject',
          payload: { subject: 'Trad in Sintra: Sat, 11-07-26, 09h30' }
        });
        expect(activeTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'Event marked completed now') &&
          sentTextIncludes(entry, 'managed subgroup remains live until cleanup')
        )).toBe(true);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Trad in Sintra: Sat, 11-07-26, 09h30',
          subgroupTitle: 'Trad in Sintra: Sat, 11-07-26, 09h30',
          answers: expect.objectContaining({ style: 'Trad' }),
          cleanupAt: '2026-07-13T12:30:00.000Z'
        });
        expect(getEvent(db, eventId)?.updatedAt).toBe(
          new Date(new Date(now).getTime() + 1).toISOString()
        );
        expect(listCalendarEvents(db, 'scope-1', 'events')).toContainEqual(expect.objectContaining({
          id: eventId,
          groupTitle: 'Trad in Sintra: Sat, 11-07-26, 09h30',
          calendarStatus: 'included'
        }));
        const cleanupRequest = harness.enqueuePluginJob.mock.calls
          .map(([request]) => request)
          .find((request) => request.jobName === EVENTS_JOBS.cleanup);
        expect(cleanupRequest).toEqual(expect.objectContaining({
          jobName: EVENTS_JOBS.cleanup,
          scopeId: 'scope-1',
          payload: { eventId, attempt: 0 },
          dedupeKey: expect.stringContaining(`${EVENTS_JOBS.cleanup}:${eventId}:${expectedDedupePart}`)
        }));
        if (expectedRunAt) {
          expect(cleanupRequest?.runAt).toEqual(new Date(expectedRunAt));
        } else {
          expect(Object.hasOwn(cleanupRequest ?? {}, 'runAt')).toBe(false);
        }
        expect(harness.enqueuePluginJob).not.toHaveBeenCalledWith(expect.objectContaining({
          jobName: EVENTS_JOBS.weatherForecast
        }));
        expect(harness.createSubgroupServiceCall).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('treats confirmed past completion as a change when every structured field is unchanged', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-12T08:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unchanged-past-completion-db-'));
    try {
      const config = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
      const harness = await createCreationHarness(rootDir, config);
      try {
        const db = eventsDatabase(harness.registry);
        const profile = config.eventProfiles.find((candidate) => candidate.id === 'climbing')!;
        const rawAnswers = {
          place: 'Sintra',
          startDate: '2026-07-11',
          startTime: '09:30',
          style: 'Bouldering'
        };
        const answers = {
          profileId: profile.id,
          answers: rawAnswers,
          startsAt: new Date('2026-07-11T08:30:00.000Z'),
          localDate: '2026-07-11',
          localTime: '09:30'
        };
        const eventLocation = {
          source: 'question' as const,
          displayLabel: 'Sintra',
          resolvedLabel: 'Sintra, Lisbon, Portugal',
          latitude: 38.8029,
          longitude: -9.3817,
          timezone: 'Europe/Lisbon',
          query: 'Sintra',
          provider: 'nominatim',
          providerRef: '12345'
        };
        const materialized = materializeEventLifecycle({
          profile,
          answers,
          timezone: config.timezone,
          locale: 'en',
          creatorDisplayName: 'creator@c.us',
          eventLocation
        });
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: materialized.groupTitle,
          closedAt: materialized.closeAt.toISOString(),
          pollQuestion: materialized.pollQuestion,
          pollOptions: materialized.pollOptions,
          responseClasses: materialized.responseClasses,
          answers: materialized.answers,
          eventLocation,
          startsAt: materialized.startsAt.toISOString(),
          startsAtUtc: materialized.startsAt.toISOString(),
          timezone: config.timezone,
          localDate: materialized.localDate,
          localTime: materialized.localTime,
          place: materialized.place,
          closeAt: materialized.closeAt.toISOString(),
          cleanupAt: materialized.cleanupAt.toISOString(),
          groupTitle: materialized.groupTitle,
          calendarDurationMinutes: materialized.calendarDurationMinutes,
          calendarLocation: materialized.calendarLocation,
          calendarDescription: materialized.calendarDescription,
          updatedAt: '2026-07-11T00:30:00.000Z'
        });

        await harness.run('/event edit', {
          chatId: 'event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });
        const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
        const definition = startInput.definition;
        let state: any = {
          currentStepId: definition.initialStepId,
          history: [],
          data: startInput.initialData
        };
        state = selectAllEventEditFields(definition, state);
        for (const answer of ['=', '=', '=', '=', '=']) {
          const resolution = resolveFlowStepInput(definition, state, answer);
          expect(resolution.status).toBe('continue');
          state = resolution.state;
        }
        const confirmation = resolveFlowStepInput(definition, state, '1');
        expect(confirmation.status).toBe('complete');
        state = confirmation.state;
        harness.flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-1',
          flowType: definition.flowType,
          scopeId: 'scope-1',
          chatId: 'creator@c.us',
          state
        });
        const activeTransport = new MockTransportAdapter();
        await expect(flowCompletionHandler(harness.flowEngine, definition.flowType)({
          flowSessionId: 'flow-session-1'
        }, activeTransport)).resolves.toBe(true);

        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          cleanupAt: materialized.cleanupAt.toISOString()
        });
        expect(activeTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'Event marked completed now')
        )).toBe(true);
        expect(activeTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'No event fields changed')
        )).toBe(false);

        harness.flowEngine.startFlow.mockClear();
        harness.flowEngine.startFlow.mockImplementationOnce(
          eventFlowStartMock({ flowSessionId: 'flow-session-2' }).getMockImplementation()!
        );
        const completedEdit = await harness.run('/event edit', {
          chatId: 'event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });
        expect(completedEdit).toMatchObject({ handled: true });
        expect(harness.flowEngine.startFlow).toHaveBeenCalledOnce();
        const completedStartInput = harness.flowEngine.startFlow.mock.calls[0]?.[0];
        const completedDefinition = completedStartInput.definition;
        let completedState: any = {
          currentStepId: completedDefinition.initialStepId,
          history: [],
          data: completedStartInput.initialData
        };
        completedState = selectAllEventEditFields(completedDefinition, completedState);
        for (const answer of ['1', 'Sintra', '2026-07-11', '09:30', 'Trad']) {
          const resolution = resolveFlowStepInput(completedDefinition, completedState, answer);
          expect(resolution.status).toBe('continue');
          completedState = resolution.state;
        }
        const completedConfirmation = resolveFlowStepInput(completedDefinition, completedState, '1');
        expect(completedConfirmation.status).toBe('complete');
        completedState = completedConfirmation.state;
        harness.flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-2',
          flowType: completedDefinition.flowType,
          scopeId: 'scope-1',
          chatId: 'creator@c.us',
          state: completedState
        });
        const completedTransport = new MockTransportAdapter();
        await expect(flowCompletionHandler(harness.flowEngine, completedDefinition.flowType)({
          flowSessionId: 'flow-session-2'
        }, completedTransport)).resolves.toBe(true);
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'event-group@g.us',
          groupTitle: 'Trad in Sintra: Sat, 11-07-26, 09h30'
        });
        expect(completedTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'Event updated:')
        )).toBe(true);
        expect(completedTransport.sentMessages.some((entry) =>
          entry.kind === 'text' && sentTextIncludes(entry, 'Start /event edit again')
        )).toBe(false);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('requires restarting /event edit when an ordinarily confirmed event becomes past before completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-title-time-crossing-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        const eventId = insertEventFixture(db, {
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-title-time-crossing',
          subgroupChatId: 'event-group@g.us',
          subgroupTitle: 'Bouldering in Sintra: Mon, 03-08-26',
          closedAt: '2026-08-03T11:00:00.000Z',
          eventLocation: {
            source: 'question',
            displayLabel: 'Sintra',
            resolvedLabel: 'Sintra, Lisbon, Portugal',
            latitude: 38.8029,
            longitude: -9.3817,
            timezone: 'Europe/Lisbon',
            query: 'Sintra',
            provider: 'nominatim',
            providerRef: '12345'
          }
        });
        const before = getEvent(db, eventId);
        await harness.run('/event edit', {
          chatId: 'event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });

        const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
        const definition = startInput.definition;
        let state: any = {
          currentStepId: definition.initialStepId,
          history: [],
          data: startInput.initialData
        };
        state = selectAllEventEditFields(definition, state);
        for (const answer of ['1', 'Sintra', '2026-08-03', '13:01', 'Bouldering']) {
          const resolution = resolveFlowStepInput(definition, state, answer);
          expect(resolution.status).toBe('continue');
          state = resolution.state;
        }
        const confirmStep = definition.steps['confirm-climbing'];
        expect(confirmStep.promptForState(state)).not.toContain('Cleanup will start at the exact deadline');
        expect(confirmStep.optionsForState(state)).toContainEqual({ label: 'Yes', value: 'yes' });

        vi.setSystemTime(new Date('2026-08-03T16:02:00.000Z'));
        expect(confirmStep.optionsForState(state)).toContainEqual({ label: 'Yes', value: 'yes' });
        expect(confirmStep.optionsForState(state)).not.toContainEqual({ label: 'Yes', value: 'yes-complete' });
        const confirmation = resolveFlowStepInput(definition, state, '1');
        expect(confirmation.status).toBe('complete');
        state = confirmation.state;

        harness.flowEngine.getSessionSnapshot.mockResolvedValue({
          id: 'flow-session-1',
          flowType: definition.flowType,
          scopeId: 'scope-1',
          chatId: 'creator@c.us',
          state
        });
        const handler = flowCompletionHandler(harness.flowEngine, definition.flowType);
        const activeTransport = new MockTransportAdapter();
        await expect(handler({ flowSessionId: 'flow-session-1' }, activeTransport)).resolves.toBe(true);

        expect(activeTransport.sentMessages).toContainEqual({
          chatId: 'creator@c.us',
          kind: 'text',
          payload: {
            text: eventsManifest.defaultMessages['official.community-events.update.pastCompletionConfirmationRequired']
          }
        });
        expect(getEvent(db, eventId)).toEqual(before);
        expect(activeTransport.sentMessages).not.toContainEqual(expect.objectContaining({ kind: 'setGroupSubject' }));
        expect(harness.enqueuePluginJob).not.toHaveBeenCalled();
        expect(harness.flowEngine.promptChoice).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('resolves an event subgroup within its requested scope even when an older event in another scope uses the same subgroup id', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-subgroup-scope-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-other-scope-older',
          scopeId: 'scope-other',
          pollWaMsgId: 'poll-other-scope-older',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'shared-event-group@g.us',
          startsAt: '2026-06-01T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-requested-scope',
          scopeId: 'scope-1',
          pollWaMsgId: 'poll-requested-scope',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'shared-event-group@g.us',
          startsAt: '2026-07-11T08:30:00.000Z'
        });

        expect(listEventsBySubgroupChatId(
          db,
          'scope-1',
          'shared-event-group@g.us'
        )).toEqual([expect.objectContaining({
          id: 'evt-requested-scope',
          scopeId: 'scope-1'
        })]);
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('discovers the upcoming event for bare private /event edit without treating the managed target as subgroup origin', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-17T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-private-edit-discovery-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-talisma',
          pollWaMsgId: 'poll-talisma',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'group@g.us',
          subgroupTitle: 'Talismã',
          groupTitle: 'Talismã',
          answers: {
            place: 'Sintra',
            style: 'Bouldering',
            startDate: '2026-08-16',
            startTime: '09:30'
          },
          startsAt: '2026-08-16T08:30:00.000Z',
          localDate: '2026-08-16',
          localTime: '09:30',
          closeAt: '2026-08-16T00:30:00.000Z',
          cleanupAt: '2026-08-18T08:30:00.000Z',
          closedAt: '2026-08-16T00:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-f8c47111',
          pollWaMsgId: 'poll-future',
          groupTitle: 'Bouldering on August 23',
          answers: {
            place: 'Sintra',
            style: 'Bouldering',
            startDate: '2026-08-23',
            startTime: '09:30'
          },
          startsAt: '2026-08-23T08:30:00.000Z',
          localDate: '2026-08-23',
          localTime: '09:30',
          closeAt: '2026-08-23T00:30:00.000Z',
          cleanupAt: '2026-08-25T08:30:00.000Z'
        });

        const result = await harness.run('/event edit', {
          chatId: 'creator@lid',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          senderDisplayName: 'Alice',
          context: 'private'
        });

        expect(result.response).toEqual({ kind: 'none' });
        expect(harness.flowEngine.promptChoice).not.toHaveBeenCalled();
        expect(harness.flowEngine.startFlow).toHaveBeenCalledTimes(1);
        expect(harness.flowEngine.startFlow).toHaveBeenCalledWith(expect.objectContaining({
          origin: {
            chatId: 'creator@lid',
            context: 'private'
          }
        }));
        expect(harness.flowEngine.startFlow.mock.calls[0]?.[0].privateDeliveryFallback).toBeUndefined();
        expect(harness.dataStore.values()).toContainEqual(expect.objectContaining({
          eventId: 'evt-f8c47111'
        }));
        expect(harness.dataStore.values()).not.toContainEqual(expect.objectContaining({
          eventId: 'evt-talisma'
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('retains explicit private editing of a historical completed event', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-17T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-private-explicit-past-edit-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-talisma-completed',
          eventStatus: 'completed',
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-talisma-completed',
          subgroupChatId: 'group@g.us',
          subgroupTitle: 'Talismã',
          groupTitle: 'Talismã',
          answers: {
            place: 'Sintra',
            style: 'Bouldering',
            startDate: '2026-08-16',
            startTime: '09:30'
          },
          startsAt: '2026-08-16T08:30:00.000Z',
          localDate: '2026-08-16',
          localTime: '09:30',
          closeAt: '2026-08-16T00:30:00.000Z',
          cleanupAt: '2026-08-18T08:30:00.000Z',
          closedAt: '2026-08-16T00:30:00.000Z'
        });

        const result = await harness.run('/event edit evt-talisma-completed', {
          chatId: 'creator@lid',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          context: 'private'
        });

        expect(result.response).toEqual({ kind: 'none' });
        expect(harness.flowEngine.startFlow).toHaveBeenCalledTimes(1);
        expect(harness.dataStore.values()).toContainEqual(expect.objectContaining({
          eventId: 'evt-talisma-completed'
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('uses only upcoming events from the resolved scope for a bare edit in a non-event group', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-17T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-group-edit-discovery-scope-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-scope-one-august-23',
          pollWaMsgId: 'poll-scope-one-august-23',
          groupTitle: 'Scope one on August 23',
          startsAt: '2026-08-23T08:30:00.000Z',
          closeAt: '2026-08-23T00:30:00.000Z',
          cleanupAt: '2026-08-25T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-scope-one-august-24',
          pollWaMsgId: 'poll-scope-one-august-24',
          groupTitle: 'Scope one on August 24',
          startsAt: '2026-08-24T08:30:00.000Z',
          closeAt: '2026-08-24T00:30:00.000Z',
          cleanupAt: '2026-08-26T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-other-scope-august-25',
          scopeId: 'scope-other',
          groupId: 'group-other',
          groupWid: 'other-group@g.us',
          pollWaMsgId: 'poll-other-scope-august-25',
          groupTitle: 'Other scope on August 25',
          startsAt: '2026-08-25T08:30:00.000Z',
          closeAt: '2026-08-25T00:30:00.000Z',
          cleanupAt: '2026-08-27T08:30:00.000Z'
        });

        const result = await harness.run('/event edit', {
          chatId: 'non-event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });

        // The host sends the acknowledged handoff notice before this private selection prompt.
        expect(result.response).toEqual({ kind: 'none' });
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        const promptInput = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        expect(promptInput.options.map((option: { id: string }) => option.id)).toEqual([
          'evt-scope-one-august-24',
          'evt-scope-one-august-23'
        ]);
        expect(promptInput.options).not.toContainEqual(expect.objectContaining({
          id: 'evt-other-scope-august-25'
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not fall back to unrelated upcoming events from a terminal event subgroup', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-17T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-terminal-subgroup-edit-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-terminal-subgroup',
          eventStatus: 'cancelled',
          groupLifecycleStatus: 'poll_closed',
          pollWaMsgId: 'poll-terminal-subgroup',
          subgroupChatId: 'terminal-event-group@g.us',
          subgroupTitle: 'Terminal event',
          groupTitle: 'Terminal event',
          startsAt: '2026-08-16T08:30:00.000Z',
          closeAt: '2026-08-16T00:30:00.000Z',
          cleanupAt: '2026-08-18T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-unrelated-upcoming',
          pollWaMsgId: 'poll-unrelated-upcoming',
          groupTitle: 'Unrelated upcoming event',
          startsAt: '2026-08-23T08:30:00.000Z',
          closeAt: '2026-08-23T00:30:00.000Z',
          cleanupAt: '2026-08-25T08:30:00.000Z'
        });

        const result = await harness.run('/event edit', {
          chatId: 'terminal-event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });

        expect(result.response).toEqual({
          kind: 'text',
          text: eventsManifest.defaultMessages['official.community-events.edit.noEvents']
        });
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        expect(harness.flowEngine.promptChoice).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('interactively selects the exact authorized event before starting /event edit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-edit-selection-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-edit-older',
          pollWaMsgId: 'poll-edit-older',
          groupLifecycleStatus: 'poll_closed',
          groupTitle: 'Bouldering in Sintra',
          subgroupTitle: 'Bouldering in Sintra',
          startsAt: '2026-07-11T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-edit-newer',
          pollWaMsgId: 'poll-edit-newer',
          groupLifecycleStatus: 'poll_closed',
          groupTitle: 'Trad in Cascais',
          subgroupTitle: 'Trad in Cascais',
          startsAt: '2026-07-12T08:30:00.000Z'
        });

        const result = await harness.run('/event edit', {
          chatId: 'creator@lid',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          senderDisplayName: 'Alice',
          context: 'private'
        });

        expect(result.response).toEqual({ kind: 'none' });
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        const promptInput = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        expect(promptInput).toMatchObject({
          purpose: 'official.community-events.edit.select',
          subjectType: 'CommunityEventEditSelection',
          subjectId: expect.any(String),
          question: eventsManifest.defaultMessages['official.community-events.edit.select'],
          recipientWids: ['creator@lid'],
          eligibleVoterIdentityIds: ['identity-creator'],
          selectionRule: PollSelectionRule.SINGLE,
          minSelections: 1,
          maxSelections: 1,
          freeTextOption: {
            id: 'event-query',
            label: eventsManifest.defaultMessages['official.community-events.edit.refine']
          },
          expiresAt: expect.any(Date),
          t: expect.any(Function)
        });
        expect(promptInput.options.map((option: { id: string }) => option.id)).toEqual([
          'evt-edit-newer',
          'evt-edit-older'
        ]);
        expect(promptInput.options.every((option: { id: string; label: string }) =>
          option.label.includes(option.id) && Array.from(option.label).length <= 100
        )).toBe(true);

        const handler = eventEditSelectionHandler(harness.flowEngine);
        await expect(handler({
          flowPromptId: 'event-edit-selection-prompt',
          purpose: 'official.community-events.edit.select',
          subjectType: 'CommunityEventEditSelection',
          subjectId: promptInput.subjectId,
          voterIdentityId: 'identity-creator',
          voterWid: 'creator@lid',
          selectedOptions: [{
            id: 'evt-edit-older',
            label: promptInput.options[1].label,
            number: 2
          }],
          selectionRule: PollSelectionRule.SINGLE
        }, harness.activeTransport)).resolves.toBe(true);

        expect(harness.flowEngine.startFlow).toHaveBeenCalledTimes(1);
        expect(harness.flowEngine.startFlow).toHaveBeenCalledWith(expect.objectContaining({
          actorIdentityId: 'identity-creator',
          externalIdempotencyKey: expect.stringContaining(`:${promptInput.subjectId}:evt-edit-older`),
          origin: {
            chatId: 'creator@lid',
            context: 'private'
          }
        }));
        expect(harness.dataStore.values()).toContainEqual(expect.objectContaining({
          eventId: 'evt-edit-older',
          actorIdentityId: 'identity-creator'
        }));
        expect(harness.flowEngine.acknowledgePromptLock)
          .toHaveBeenCalledWith('event-edit-selection-prompt');
        expect(await harness.ephemeralStore.get(`event-edit-selection:${promptInput.subjectId}`))
          .toBeUndefined();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('filters unauthorized /event edit matches before deciding whether disambiguation is needed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-edit-authorization-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-edit-owned',
          pollWaMsgId: 'poll-edit-owned',
          groupLifecycleStatus: 'poll_closed',
          groupTitle: 'Owned event',
          startsAt: '2026-07-11T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-edit-private',
          pollWaMsgId: 'poll-edit-private',
          groupLifecycleStatus: 'poll_closed',
          actorWid: 'other@c.us',
          actorIdentityId: 'identity-other',
          groupTitle: 'Someone else event',
          startsAt: '2026-07-12T08:30:00.000Z'
        });
        harness.pluginContext.explainPermission.mockResolvedValue({
          allowed: false,
          reasons: []
        });

        const result = await harness.run('/event edit', {
          chatId: 'creator@lid',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          context: 'private'
        });

        expect(result.response).toEqual({ kind: 'none' });
        expect(harness.flowEngine.promptChoice).not.toHaveBeenCalled();
        expect(harness.flowEngine.startFlow).toHaveBeenCalledTimes(1);
        expect(harness.dataStore.values()).toContainEqual(expect.objectContaining({
          eventId: 'evt-edit-owned'
        }));
        expect(harness.pluginContext.explainPermission).toHaveBeenCalledTimes(1);
        expect(harness.pluginContext.explainPermission).toHaveBeenCalledWith(expect.objectContaining({
          actorIdentityId: 'identity-creator'
        }));
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps /event edit selection open when free-text refinement has no matches', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-edit-refinement-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        for (const [id, title, startsAt] of [
          ['evt-edit-refine-one', 'Bouldering in Sintra', '2026-07-11T08:30:00.000Z'],
          ['evt-edit-refine-two', 'Trad in Cascais', '2026-07-12T08:30:00.000Z']
        ] as const) {
          insertEventFixture(db, {
            id,
            pollWaMsgId: `poll-${id}`,
            groupLifecycleStatus: 'poll_closed',
            groupTitle: title,
            startsAt
          });
        }
        await harness.run('/event edit', {
          chatId: 'creator@lid',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          context: 'private'
        });
        const initialPrompt = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        const handler = eventEditSelectionHandler(harness.flowEngine);

        await expect(handler({
          flowPromptId: 'event-edit-initial-prompt',
          purpose: 'official.community-events.edit.select',
          subjectType: 'CommunityEventEditSelection',
          subjectId: initialPrompt.subjectId,
          voterIdentityId: 'identity-creator',
          voterWid: 'creator@lid',
          selectedOptions: [{
            id: 'event-query',
            label: 'Prison Break & Talismã',
            number: 3,
            isFreeText: true
          }],
          selectionRule: PollSelectionRule.SINGLE
        }, harness.activeTransport)).resolves.toBe(true);

        const refinedPrompt = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        expect(refinedPrompt.subjectId).not.toBe(initialPrompt.subjectId);
        expect(refinedPrompt).toMatchObject({
          question: (eventsManifest.defaultMessages['official.community-events.edit.noMatches'] ?? '')
            .replace('{query}', 'Prison Break & Talismã'),
          options: [],
          freeTextOption: {
            id: 'event-query',
            label: eventsManifest.defaultMessages['official.community-events.edit.refine']
          },
          eligibleVoterIdentityIds: ['identity-creator']
        });
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
        expect(harness.flowEngine.acknowledgePromptLock)
          .toHaveBeenCalledWith('event-edit-initial-prompt');
        expect(await harness.ephemeralStore.get(`event-edit-selection:${initialPrompt.subjectId}`))
          .toBeUndefined();
        expect(await harness.ephemeralStore.get(`event-edit-selection:${refinedPrompt.subjectId}`))
          .toBeDefined();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('cancels an active /event edit selector even when its prompt is already terminal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00.000Z'));
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-edit-selection-cancel-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        for (const id of ['evt-edit-cancel-one', 'evt-edit-cancel-two']) {
          insertEventFixture(db, {
            id,
            pollWaMsgId: `poll-${id}`,
            groupLifecycleStatus: 'poll_closed'
          });
        }
        await harness.run('/event edit', {
          chatId: 'creator@lid',
          senderWid: 'creator@lid',
          authorWid: 'creator@lid',
          context: 'private'
        });
        const promptInput = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
        harness.flowEngine.cancelPromptBySubject.mockResolvedValueOnce(0);
        const cancellation = harness.cancellationRegistrations.find((registration) =>
          registration.workflowId === 'event-edit-selection'
        );

        const result = await cancellation?.cancel({
          message: normalizedMessage({
            body: '/cancel',
            chatId: 'creator@lid',
            senderWid: 'creator@lid',
            authorWid: 'creator@lid',
            context: 'private'
          }),
          actor: testActor('creator@lid', ['creator@lid', 'creator@c.us']),
          actorIdentityId: 'identity-creator',
          actorWid: 'creator@lid',
          scopeIds: [],
          cancelledFlows: []
        });

        expect(result).toMatchObject({
          workflowId: 'event-edit-selection',
          cancelled: true,
          text: eventsManifest.defaultMessages['official.community-events.cancelled']
        });
        expect(harness.flowEngine.cancelPromptBySubject).toHaveBeenCalledWith({
          purpose: 'official.community-events.edit.select',
          subjectId: promptInput.subjectId
        });
        expect(await harness.ephemeralStore.get(`event-edit-selection:${promptInput.subjectId}`))
          .toBeUndefined();
        expect(await harness.ephemeralStore.get('event-edit-selection-active-identity:identity-creator'))
          .toBeUndefined();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      vi.useRealTimers();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('blocks /event edit when the requested scope contains multiple eligible events for the subgroup', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-subgroup-ambiguity-db-'));
    try {
      const harness = await createCreationHarness(rootDir, parseEventsConfig({ enabled: true }));
      try {
        const db = eventsDatabase(harness.registry);
        insertEventFixture(db, {
          id: 'evt-same-scope-first',
          pollWaMsgId: 'poll-same-scope-first',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'ambiguous-event-group@g.us',
          startsAt: '2026-07-11T08:30:00.000Z'
        });
        insertEventFixture(db, {
          id: 'evt-same-scope-second',
          pollWaMsgId: 'poll-same-scope-second',
          groupLifecycleStatus: 'poll_closed',
          subgroupChatId: 'ambiguous-event-group@g.us',
          startsAt: '2026-07-12T08:30:00.000Z'
        });

        expect(listEventsBySubgroupChatId(
          db,
          'scope-1',
          'ambiguous-event-group@g.us'
        )).toHaveLength(2);
        const result = await harness.run('/event edit', {
          chatId: 'ambiguous-event-group@g.us',
          senderWid: 'creator@c.us',
          authorWid: 'creator@c.us',
          context: 'group'
        });
        expect(result).toMatchObject({
          handled: true,
          response: {
            kind: 'text',
            text: eventsManifest.defaultMessages['official.community-events.update.ambiguous']
          }
        });
        expect(harness.flowEngine.startFlow).not.toHaveBeenCalled();
      } finally {
        harness.registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

async function completeRegisteredOpenPollEdit(
  harness: Awaited<ReturnType<typeof createCreationHarness>>,
  eventId: string,
  flowSessionId: string
): Promise<void> {
  await harness.run(`/event edit ${eventId}`, {
    chatId: 'source@g.us',
    senderWid: 'creator@lid',
    authorWid: 'creator@lid',
    senderDisplayName: 'Alice',
    context: 'group'
  });
  const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
  const definition = startInput.definition;
  let state: any = {
    currentStepId: definition.initialStepId,
    history: [],
    data: startInput.initialData
  };
  state = selectAllEventEditFields(definition, state);
  for (const answer of ['1', 'Sintra', '2026-07-11', '10:30', 'Trad']) {
    const resolution = resolveFlowStepInput(definition, state, answer);
    expect(resolution.status).toBe('continue');
    state = resolution.state;
  }
  const confirmation = resolveFlowStepInput(definition, state, '1');
  expect(confirmation.status).toBe('complete');
  harness.flowEngine.getSessionSnapshot.mockResolvedValue({
    id: flowSessionId,
    flowType: definition.flowType,
    scopeId: 'scope-1',
    chatId: 'creator@lid',
    state: confirmation.state
  });
  await expect(flowCompletionHandler(harness.flowEngine, definition.flowType)({
    flowSessionId
  }, harness.activeTransport)).resolves.toBe(true);
}

function i18nForEvents(): I18nService {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
  return i18n;
}

function sentTextIncludes(entry: { payload: unknown }, text: string): boolean {
  return typeof entry.payload === 'object' &&
    entry.payload !== null &&
    typeof (entry.payload as { text?: unknown }).text === 'string' &&
    (entry.payload as { text: string }).text.includes(text);
}

async function waitForFakeTimerCount(minimum: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (vi.getTimerCount() >= minimum) {
      return;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error(`Expected at least ${minimum} pending fake timer(s), found ${vi.getTimerCount()}.`);
}

function eventInputDateHoursFromNow(hours: number): [string, string] {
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
  return [
    `${value('year')}-${value('month')}-${value('day')}`,
    `${value('hour')}:${value('minute')}`
  ];
}

function eventsConfigWithCalendarHint(
  hint: Partial<ReturnType<typeof parseEventsConfig>['eventProfiles'][number]['calendar']['hint']>,
  subscriptionToken = 'calendar-token'
): ReturnType<typeof parseEventsConfig> {
  const base = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' });
  const profile = base.eventProfiles[0]!;
  const calendar = base.calendars[0]!;
  return {
    ...base,
    calendars: [{ ...calendar, subscriptionToken }],
    eventProfiles: [{
      ...profile,
      calendar: {
        ...profile.calendar,
        hint: {
          ...profile.calendar.hint,
          ...hint
        }
      }
    }]
  };
}

async function successfulCommunitySubgroupServiceCall(request: PluginServiceCallInput) {
  const input = request.input as {
    title?: string | undefined;
    chatId?: string | undefined;
    participantWids?: string[] | undefined;
    participants?: Record<string, {
      statusCode?: number | undefined;
      message?: string | undefined;
      isGroupCreator: boolean;
      isInviteV4Sent: boolean;
    }> | undefined;
    parentCommunityWid?: string | undefined;
  };
  if (request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD) {
    return {
      created: {
        chatId: 'event-group@g.us',
        title: input.title ?? 'Event group',
        participants: {},
        intendedParentCommunityJid: input.parentCommunityWid ?? 'community@g.us'
      }
    };
  }
  if (
    request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD ||
    request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
  ) {
    return {
      created: {
        chatId: input.chatId ?? 'event-group@g.us',
        title: input.title ?? 'Event group',
        participants: input.participants ?? {}
      }
    };
  }
  if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
    const participantWids = input.participantWids ?? [];
    return {
      created: {
        chatId: input.chatId ?? 'event-group@g.us',
        title: input.title ?? 'Event group',
        participants: {
          ...(input.participants ?? {}),
          ...Object.fromEntries(participantWids.map((wid) => [
            wid,
            {
              statusCode: 200,
              message: 'added',
              isGroupCreator: false,
              isInviteV4Sent: false
            }
          ]))
        }
      },
      participantCount: participantWids.length
    };
  }
  throw new Error(`Unexpected subgroup service method ${request.method}.`);
}

function pollAssistantLifecycleEnsureOutput(request: PluginServiceCallInput) {
  const input = request.input as PollAssistantLifecycleEnsureInput;
  const definition = input.definition;
  const closesAt = definition.closing.kind === 'deadline'
    && definition.closing.deadline.mode === 'at'
    ? definition.closing.deadline.closesAt
    : null;
  const allowMultipleAnswers = definition.purpose === 'measure'
    && definition.rule.kind === 'distribution'
    && definition.rule.allowMultipleAnswers;
  return {
    kind: 'created' as const,
    sourcePluginId: EVENTS_PLUGIN_ID,
    sourceIdempotencyKey: input.sourceIdempotencyKey,
    organizerIdentityId: request.actorIdentityId,
    groupWid: input.groupWid,
    pollId: 'poll-assistant-poll-1',
    roundId: 'poll-assistant-round-1',
    pollStatus: 'active' as const,
    roundStatus: 'open' as const,
    presentationOwner: input.presentationOwner,
    question: definition.question,
    allowMultipleAnswers,
    pollWaMessageId: 'poll-1',
    closesAt,
    options: definition.options.map(({ id, label, ordinal }) => ({ id, label, ordinal })),
    snapshot: null,
    snapshotSha256: null
  };
}

async function createCreationHarness(
  rootDir: string,
  config: ReturnType<typeof parseEventsConfig>,
  ephemeralStore = new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
  options: {
    subgroupServiceCall?: ReturnType<typeof vi.fn> | undefined;
    i18n?: I18nService | undefined;
  } = {}
) {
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
  const router = new CommandRouter({
    authorize: vi.fn(async (context: { message: { context: string; chatId: string } }) => ({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: context.message.context === 'group' ? context.message.chatId : 'group@g.us',
      managementMode: 'MANAGE'
    }))
  } as never, undefined, false, options.i18n ?? i18nForEvents());
  const startFlow = eventFlowStartMock({ flowSessionId: 'flow-session-1' });
  const flowEngine = {
    registerDefinitionResolver: vi.fn(),
    startFlow,
    startFlowForIdentity: startFlow,
    registerPromptHandler: vi.fn(),
    getSessionSnapshot: vi.fn(),
    acknowledgePromptLock: vi.fn().mockResolvedValue(true),
    cancelPromptBySubject: vi.fn().mockResolvedValue(1),
    promptChoice: vi.fn().mockResolvedValue({
      flowPromptId: 'location-prompt',
      messageIds: ['location-prompt-message']
    })
  };
  const activeTransport = new MockTransportAdapter();
  const pollAssistantLifecycleServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
    if (request.method === POLL_ASSISTANT_LIFECYCLE_INSPECT_METHOD) {
      return { kind: 'unavailable', reason: 'not_found' };
    }
    if (request.method === POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD) {
      return pollAssistantLifecycleEnsureOutput(request);
    }
    throw new Error(`Unexpected Poll Assistant lifecycle method ${request.method}.`);
  });
  const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
  const createSubgroupServiceCall = options.subgroupServiceCall ??
    vi.fn(successfulCommunitySubgroupServiceCall);
  const pluginServiceCall = vi.fn(async (request: PluginServiceCallInput) => {
    if (request.serviceId === GEOCODER_SERVICE_ID && request.method === 'choose') {
      const input = request.input as { reply: string; candidates: GeocodeOutput['results'] };
      const index = Number(input.reply) - 1;
      return input.candidates[index] ? { status: 'selected', index, place: input.candidates[index] } : { status: 'invalid' };
    }
    if (request.serviceId === GEOCODER_SERVICE_ID && request.method === 'remember') return { places: 1, changed: true };
    if (request.serviceId === GEOCODER_SERVICE_ID && request.method === GEOCODER_RESOLVE_METHOD) {
      const query = String((request.input as { query?: unknown } | undefined)?.query ?? '');
      const normalizedQuery = query.trim().toLowerCase();
      if (normalizedQuery === 'cascais') {
        return geocoderResolution(request, cascaisGeocodeOutput() as GeocodeOutput);
      }
      if (normalizedQuery === 'colares, sintra') {
        return geocoderResolution(request, colaresGeocodeOutput() as GeocodeOutput);
      }
      if (normalizedQuery === 'nowhere') {
        return geocoderResolution(request, noResultsGeocodeOutput() as GeocodeOutput);
      }
      return geocoderResolution(request, sintraGeocodeOutput() as GeocodeOutput);
    }
    if (request.serviceId === POLL_ASSISTANT_LIFECYCLE_SERVICE_ID) {
      return pollAssistantLifecycleServiceCall(request);
    }
    if (request.serviceId === COMMUNITY_SUBGROUPS_SERVICE_ID) {
      return createSubgroupServiceCall(request as never);
    }
    throw new Error(`Unexpected service call: ${request.serviceId}.${request.method}`);
  });

  const dataStore = new MemoryPluginDataStore();
  const enqueuePluginJob = vi.fn<NonNullable<PluginCommandContext['enqueuePluginJob']>>(async (input) => {
    await enqueueHostPluginJob(pluginContext.queue, { ...input, pluginId: EVENTS_PLUGIN_ID });
  });
  const queueAdd = vi.fn().mockResolvedValue(undefined);
  const pluginContext = bindHostPluginJobs({
    router,
    permissions: {} as never,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: rootDir,
      RUNTIME_BINDING_ID: 'runtime-1',
      piwigoCalendarPublicationSecret: 'test-calendar-publication-secret',
      OPERATOR_CONSOLE_PUBLIC_ORIGIN: 'https://operator.example'
    } as never,
    flowEngine: flowEngine as never,
    queue: { add: queueAdd } as never,
    i18n: options.i18n ?? i18nForEvents(),
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    dataStore,
    ephemeralStore,
    databases: registry,
    services: { call: pluginServiceCall },
    releasePollSendReceipt,
    configFor: vi.fn().mockResolvedValue(config),
    enabledFor: vi.fn().mockResolvedValue(true),
    setConfig: vi.fn().mockResolvedValue(undefined),
    catalog: {
      listManifests: vi.fn(() => [eventsManifest]),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({})
    },
    communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
    communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us'),
    ensureChatArchivePolicyForScope: vi.fn().mockResolvedValue({ scopeIds: ['scope-1'] }),
    getGroupInviteCode: vi.fn().mockResolvedValue('invite-code'),
    resolveIdentityAddress: vi.fn(async (wid: string) => testIdentityAddress(wid)),
    resolveStableIdentityById: vi.fn(async (identityId: string) =>
      testIdentityAddress(`${identityId.replace(/^identity-/, '')}@c.us`)),
    explainPermission: vi.fn(async () => ({ allowed: true, reasons: [] })),
    enqueuePluginJob
  }, true);

  eventsPlugin.registerCommands?.(pluginContext as never);
  const cancellationRegistrations = eventsPlugin.registerCancellations?.(pluginContext as never) ?? [];

  const startLegacyEventFlowToLocationPrompt = async (hours: number, options: {
    spanKind?: 'day_trip' | 'multi_day' | undefined;
    pollPhase?: 'poll' | 'unplanned' | undefined;
    place?: string | undefined;
    expectedLocationOptions?: string[] | undefined;
    expectedLocationQuestionKey?: string | undefined;
    expectedLocationQuestionTemplate?: string | undefined;
  } = {}) => {
    const body = '/event new';
    const message = normalizedMessage({
      body,
      chatId: 'group@g.us',
      senderWid: 'creator@lid',
      authorWid: 'creator@lid',
      senderDisplayName: 'Alice',
      context: 'group'
    });
    const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
    if (!command) {
      throw new Error('Expected /event to parse as a command.');
    }
    const result = await router.route({
      message,
      command,
      transport: new MockTransportAdapter(),
      actor: testActor('creator@lid', ['creator@lid', 'creator@c.us'])
    });
    expect(result.response).toEqual({ kind: 'none' });

    const startInput = flowEngine.startFlow.mock.calls[0]?.[0];
    // Exercise the retained deferred-location recovery path with a completed
    // questionnaire from before location selection moved ahead of dates.
    const definition = deferredLocationQuestionnaire(startInput, config);
    expect(definition.completionReply).toBe(false);
    let state: any = {
      currentStepId: definition.initialStepId,
      history: [],
      data: startInput.initialData
    };
    state = selectAllEventEditFields(definition, state);
    const place = options.place ?? 'Sintra';
    const creationAnswers = options.spanKind === 'multi_day'
      ? ['2', place, eventInputDateHoursFromNow(hours)[0]!, 'Bouldering', ...eventInputDateHoursFromNow(hours + 48), '1']
      : ['1', place, ...eventInputDateHoursFromNow(hours), 'Bouldering', '1'];
    for (const answer of creationAnswers) {
      const resolution = resolveFlowStepInput(definition, state, answer);
      expect(['continue', 'complete']).toContain(resolution.status);
      state = resolution.state;
    }
    flowEngine.getSessionSnapshot.mockResolvedValue({
      id: 'flow-session-1',
      flowType: definition.flowType,
      scopeId: 'scope-1',
      state
    });
    const handler = flowCompletionHandler(flowEngine, definition.flowType);
    await expect(handler({ flowSessionId: 'flow-session-1' }, activeTransport)).resolves.toBe(true);
    const promptInput = flowEngine.promptChoice.mock.calls.at(-1)?.[0];
    const locationOptions = options.expectedLocationOptions ?? [
      'Sintra, Lisbon, Portugal',
      'Portela de Sintra, Sintra, Lisbon, Portugal'
    ];
    const questionKey = options.expectedLocationQuestionKey ?? 'official.community-events.location.select';
    const questionTemplate = options.expectedLocationQuestionTemplate ?? eventsManifest.defaultMessages[questionKey] ?? '';
    expect(promptInput).toMatchObject({
      purpose: 'official.community-events.location.select',
      subjectType: 'CommunityEventLocation',
      subjectId: expect.any(String),
      question: renderEventLocationQuestion(questionTemplate, place, place),
      options: locationOptions.map((label, index) => ({
        id: String(index),
        label
      })),
      freeTextOption: {
        id: 'location-query',
        label: eventsManifest.defaultMessages['official.community-events.location.freeText']
      },
      recipientWids: ['creator@lid'],
      eligibleVoterIdentityIds: ['identity-creator']
    });
    expect(promptInput).not.toHaveProperty('presentation');
    expect(promptInput.privateDeliveryFallback).toBeUndefined();
    return { promptInput };
  };

  const completeEventFlow = async (hours: number, options: {
    spanKind?: 'day_trip' | 'multi_day' | undefined;
    pollPhase?: 'poll' | 'unplanned' | undefined;
    place?: string | undefined;
    locationSelectedOptions?: Array<{
      id: string;
      label: string;
      number: number;
      isFreeText?: boolean | undefined;
    }> | undefined;
    expectedLocationOptions?: string[] | undefined;
    expectedLocationQuestionKey?: string | undefined;
  } = {}) => {
    await startLegacyEventFlowToLocationPrompt(hours, options);
    await completeLocationSelection(flowEngine, activeTransport, options.locationSelectedOptions, {
      place: options.place,
      pollPhase: options.pollPhase ?? (options.spanKind === 'multi_day' ? 'unplanned' : 'poll'),
      ...(options.expectedLocationOptions ? { optionLabels: options.expectedLocationOptions } : {}),
      ...(options.expectedLocationQuestionKey ? { questionKey: options.expectedLocationQuestionKey } : {})
    });
  };

  return {
    registry,
    flowEngine,
    activeTransport,
    ephemeralStore,
    cancellationRegistrations,
    pluginServiceCall,
    pollAssistantLifecycleServiceCall,
    releasePollSendReceipt,
    createSubgroupServiceCall,
    dataStore,
    enqueuePluginJob,
    queueAdd,
    pluginContext,
    startLegacyEventFlowToLocationPrompt,
    completeEventFlow,
    async run(body: string, messageOverrides: Parameters<typeof normalizedMessage>[0] = {}) {
      const message = normalizedMessage({ body, ...messageOverrides });
      const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
      if (!command) {
        throw new Error(`Expected ${body} to parse as a command.`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter(),
        actor: testActor(message.senderWid, message.senderWid.endsWith('@lid')
          ? [message.senderWid, 'creator@c.us']
          : [message.senderWid])
      });
    }
  };
}

class JsonRoundTripPluginEphemeralStore extends MemoryPluginEphemeralStore {
  override async set(key: string, value: unknown, ttlSeconds?: number | undefined): Promise<void> {
    await super.set(key, JSON.parse(JSON.stringify(value)), ttlSeconds);
  }
}

async function createCancellationHarness(rootDir: string, overrides: {
  explainPermission?: ReturnType<typeof vi.fn> | undefined;
  dismantleManagedGroup?: ReturnType<typeof vi.fn> | undefined;
} = {}) {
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
  const router = new CommandRouter({
    authorize: vi.fn().mockResolvedValue({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    })
  } as never, undefined, false, i18nForEvents());
  const dataStore = new MemoryPluginDataStore();
  const startFlow = eventFlowStartMock({ flowSessionId: 'flow-session-1' });
  const flowEngine = {
    registerDefinitionResolver: vi.fn(),
    startFlow,
    startFlowForIdentity: startFlow,
    registerPromptHandler: vi.fn(),
    getSessionSnapshot: vi.fn()
  };
  const activeTransport = new MockTransportAdapter();
  const explainPermission = overrides.explainPermission ?? vi.fn(async () => ({
    allowed: false,
    reasons: ['denied']
  }));
  const resolveIdentityAddress = vi.fn(async (wid: string) => testIdentityAddress(wid));

  eventsPlugin.registerCommands?.(bindHostPluginJobs({
    router,
    permissions: {} as never,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: rootDir
    } as never,
    flowEngine: flowEngine as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: i18nForEvents(),
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    dataStore,
    ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
    databases: registry,
    configFor: vi.fn().mockResolvedValue({ enabled: true, timezone: 'Europe/Lisbon' }),
    enabledFor: vi.fn().mockResolvedValue(true),
    setConfig: vi.fn().mockResolvedValue(undefined),
    communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
    resolveIdentityAddress,
    resolveStableIdentityById: vi.fn(async (identityId: string) =>
      testIdentityAddress(`${identityId.replace(/^identity-/, '')}@c.us`)),
    explainPermission,
    enqueuePluginJob: vi.fn().mockResolvedValue(undefined),
    ...(overrides.dismantleManagedGroup ? { dismantleManagedGroup: overrides.dismantleManagedGroup } : {})
  }, true));

  return {
    registry,
    db: eventsDatabase(registry),
    flowEngine,
    activeTransport,
    explainPermission,
    resolveIdentityAddress,
    dataStore,
    async run(
      body: string,
      messageOverrides: Parameters<typeof normalizedMessage>[0] = {},
      actor?: ReturnType<typeof testActor>
    ) {
      const message = normalizedMessage({ body, ...messageOverrides });
      const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
      if (!command) {
        throw new Error(`Expected ${body} to parse as a command.`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter(),
        actor: actor ?? testActor(message.senderWid)
      });
    }
  };
}

async function completeCancelFlow(harness: Awaited<ReturnType<typeof createCancellationHarness>>, selection = '1') {
  const startInput = harness.flowEngine.startFlow.mock.calls[0]?.[0];
  const definition = startInput.definition;
  const state = {
    currentStepId: definition.initialStepId,
    history: [],
    data: startInput.initialData ?? {}
  };
  let resolution = resolveFlowStepInput(definition, state, selection);
  if (resolution.status === 'continue') {
    resolution = resolveFlowStepInput(definition, resolution.state, '1');
  }
  expect(resolution.status).toBe('complete');
  harness.flowEngine.getSessionSnapshot.mockResolvedValue({
    id: 'flow-session-1',
    flowType: definition.flowType,
    scopeId: 'scope-1',
    state: resolution.state
  });
  const handler = flowCompletionHandler(harness.flowEngine, definition.flowType);
  await expect(handler({ flowSessionId: 'flow-session-1' }, harness.activeTransport)).resolves.toBe(true);
}

async function startTitleUpdateToLocationPrompt(
  harness: Awaited<ReturnType<typeof createCreationHarness>>,
  input: {
    subgroupChatId: string;
    place: string;
    localDate: string;
    localTime: string;
    style: string;
  }
) {
  const started = await harness.run('/event edit', {
    chatId: input.subgroupChatId,
    senderWid: 'creator@lid',
    authorWid: 'creator@lid',
    senderDisplayName: 'Alice',
    context: 'group'
  });
  expect(started).toMatchObject({
    handled: true,
    response: { kind: 'none' }
  });

  const startInput = harness.flowEngine.startFlow.mock.calls.at(-1)?.[0];
  // Replay a completed older edit questionnaire to exercise deferred-location recovery.
  const prefix = 'official.community-events.update';
  const definition = createEventFlowDefinition({
    t: startInput.definition.t!, profiles: parseEventsConfig({ enabled: true }).eventProfiles,
    initialData: startInput.initialData, askPrefilledQuestions: true, editFields: ['__all'],
    timezone: 'Europe/Lisbon', locale: 'en', flowVersion: 2,
    flowTypePrefix: prefix, flowInstanceId: startInput.definition.flowType.slice(prefix.length + 1),
    completeMessageKey: false
  });
  let state: any = {
    currentStepId: definition.initialStepId,
    history: [],
    data: startInput.initialData
  };
  state = selectAllEventEditFields(definition, state);
  for (const answer of ['1', input.place, input.localDate, input.localTime, input.style]) {
    const resolution = resolveFlowStepInput(definition, state, answer);
    expect(resolution.status).toBe('continue');
    state = resolution.state;
  }
  const confirmation = resolveFlowStepInput(definition, state, '1');
  expect(confirmation.status).toBe('complete');

  harness.flowEngine.getSessionSnapshot.mockResolvedValue({
    id: 'flow-session-1',
    flowType: definition.flowType,
    scopeId: 'scope-1',
    chatId: 'creator@lid',
    state: confirmation.state
  });
  const handler = flowCompletionHandler(harness.flowEngine, definition.flowType);
  const activeTransport = new MockTransportAdapter();
  await expect(handler({ flowSessionId: 'flow-session-1' }, activeTransport)).resolves.toBe(true);

  const promptInput = harness.flowEngine.promptChoice.mock.calls.at(-1)?.[0];
  expect(promptInput).toBeDefined();
  return { activeTransport, promptInput };
}

function flowCompletionHandler(flowEngine: {
  registerPromptHandler: ReturnType<typeof vi.fn>;
}, flowType: string) {
  const call = flowEngine.registerPromptHandler.mock.calls.find(([purpose]) =>
    typeof purpose === 'string' && purpose.startsWith(`flow.${flowType}.`)
  );
  expect(call, `Expected a completion handler for ${flowType}`).toBeDefined();
  return call?.[1] as (...args: any[]) => Promise<boolean>;
}

async function completeLocationSelection(
  flowEngine: {
    registerPromptHandler: ReturnType<typeof vi.fn>;
    promptChoice: ReturnType<typeof vi.fn>;
  },
  activeTransport: MockTransportAdapter,
  selectedOptions: Array<{
    id: string;
    label: string;
    number: number;
    isFreeText?: boolean | undefined;
  }> = [{
    id: '0',
    label: 'Sintra, Lisbon, Portugal',
    number: 1
  }],
  expected: {
    place?: string | undefined;
    searchQuery?: string | undefined;
    optionLabels?: string[] | undefined;
    questionKey?: string | undefined;
    pollPhase?: 'poll' | 'unplanned' | undefined;
  } = {}
): Promise<void> {
  const promptInput = flowEngine.promptChoice.mock.calls.at(-1)?.[0];
  const place = expected.place ?? 'Sintra';
  const searchQuery = expected.searchQuery ?? place;
  const optionLabels = expected.optionLabels ?? [
    'Sintra, Lisbon, Portugal',
    'Portela de Sintra, Sintra, Lisbon, Portugal'
  ];
  const questionTemplate = eventsManifest.defaultMessages[expected.questionKey ?? 'official.community-events.location.select'] ?? '';
  expect(promptInput).toMatchObject({
    purpose: 'official.community-events.location.select',
    subjectType: 'CommunityEventLocation',
    subjectId: expect.any(String),
    question: renderEventLocationQuestion(questionTemplate, place, searchQuery),
    options: optionLabels.map((label, index) => ({
      id: String(index),
      label
    })),
    freeTextOption: {
      id: 'location-query',
      label: eventsManifest.defaultMessages['official.community-events.location.freeText']
    }
  });
  const handler = locationSelectionHandler(flowEngine);
  await expect(handler({
    flowPromptId: 'location-prompt',
    purpose: 'official.community-events.location.select',
    subjectType: 'CommunityEventLocation',
    subjectId: promptInput.subjectId,
    voterIdentityId: 'identity-creator',
    voterWid: 'creator@lid',
    selectedOptions,
    selectionRule: PollSelectionRule.SINGLE
  }, activeTransport)).resolves.toBe(true);
  await completePublicationChoice(flowEngine, activeTransport, expected.pollPhase);
}

async function completePublicationChoice(flowEngine: { registerPromptHandler: ReturnType<typeof vi.fn> }, activeTransport: MockTransportAdapter, pollPhase?: 'poll' | 'unplanned'): Promise<void> {
  const engine = flowEngine as typeof flowEngine & { startFlowForIdentity: ReturnType<typeof vi.fn>; getSessionSnapshot: ReturnType<typeof vi.fn> };
  const finalStart = engine.startFlowForIdentity?.mock.calls.at(-1)?.[0];
  if (finalStart?.definition.flowType.startsWith('official.community-events.publish.')) {
    const definition = finalStart.definition;
    const resolution = resolveFlowStepInput(definition, { currentStepId: definition.initialStepId, history: [], data: finalStart.initialData }, pollPhase === 'unplanned' ? '2' : '1');
    expect(resolution.status).toBe('complete');
    engine.getSessionSnapshot.mockResolvedValue({ id: 'publication-session', flowType: definition.flowType, identityId: 'identity-creator', scopeId: 'scope-1', status: 'COMPLETED', chatId: finalStart.initialData.__eventPublication.responseChatId, state: resolution.state });
    await expect(flowCompletionHandler(engine, definition.flowType)({ flowSessionId: 'publication-session', flowPromptId: 'publication-prompt', voterIdentityId: 'identity-creator' }, activeTransport)).resolves.toBe(true);
  }
}

function renderEventLocationQuestion(
  template: string,
  displayPlace: string,
  searchQuery: string
): string {
  return template
    .replaceAll('{displayPlace}', displayPlace)
    .replaceAll('{searchQuery}', searchQuery);
}

function locationSelectionHandler(flowEngine: {
  registerPromptHandler: ReturnType<typeof vi.fn>;
}) {
  const handlerCall = flowEngine.registerPromptHandler.mock.calls.find(([purpose]) =>
    purpose === 'official.community-events.location.select'
  );
  expect(handlerCall).toBeDefined();
  return handlerCall?.[1] as (...args: any[]) => Promise<boolean>;
}

function eventEditSelectionHandler(flowEngine: {
  registerPromptHandler: ReturnType<typeof vi.fn>;
}) {
  const handlerCall = flowEngine.registerPromptHandler.mock.calls.find(([purpose]) =>
    purpose === 'official.community-events.edit.select'
  );
  expect(handlerCall).toBeDefined();
  expect(handlerCall?.[2]).toEqual({ recoverLocked: true });
  return handlerCall?.[1] as (...args: any[]) => Promise<boolean>;
}

/** Rehydrate the older questionnaire whose location selection followed completion. */
function deferredLocationQuestionnaire(start: { definition: Parameters<typeof resolveFlowStepInput>[0]; initialData: Record<string, unknown> },
  config = parseEventsConfig({ enabled: true, timezone: 'Europe/Lisbon' })) {
  return restoreEventFlowDefinition({ flowType: start.definition.flowType, t: start.definition.t!,
    profiles: config.eventProfiles, initialData: start.initialData, timezone: config.timezone, locale: 'en', flowVersion: 2 });
}

function selectAllEventEditFields(definition: Parameters<typeof resolveFlowStepInput>[0], state: Parameters<typeof resolveFlowStepInput>[1]) {
  if (state.currentStepId !== 'edit-fields') return state;
  const choices = definition.steps[state.currentStepId]!.options!;
  const index = choices.findIndex(option => option.value === '__all');
  expect(index).toBeGreaterThanOrEqual(0);
  const result = resolveFlowStepInput(definition, state, String(index + 1));
  expect(result.status).toBe('continue');
  return result.state;
}

function geocoderResolution(request: PluginServiceCallInput, output: GeocodeOutput) {
  const query = String((request.input as { query: string }).query);
  const labels = output.results.map(place => place.label);
  return {
    status: output.results.length === 0 ? 'not_found' : output.results.length === 1 ? 'resolved' : 'ambiguous',
    query, searchQuery: query, remembered: false,
    provider: output.provider, fetchedAt: output.fetchedAt,
    candidates: output.results.map(place => ({ place, shortLabel: place.label, remembered: false, nameMatch: false })),
    presentation: { optionLabels: labels, optionLines: labels.map((label, index) => `${index + 1}. ${label}`) }
  };
}

function sintraGeocodeOutput() {
  return {
    provider: 'nominatim',
    fetchedAt: '2026-07-27T10:00:00.000Z',
    results: [{
      label: 'Sintra, Lisbon, Portugal',
      name: 'Sintra',
      timezone: 'Europe/Lisbon',
      point: {
        latitude: 38.8029,
        longitude: -9.3817
      },
      address: {
        city: 'Sintra',
        state: 'Lisbon',
        country: 'Portugal',
        countryCode: 'PT'
      },
      providerRef: '12345',
      attribution: {
        text: 'OpenStreetMap contributors',
        url: 'https://www.openstreetmap.org/copyright'
      }
    }, {
      label: 'Portela de Sintra, Sintra, Lisbon, Portugal',
      name: 'Portela de Sintra',
      timezone: 'Europe/Lisbon',
      point: {
        latitude: 38.7992,
        longitude: -9.367
      },
      address: {
        city: 'Sintra',
        state: 'Lisbon',
        country: 'Portugal',
        countryCode: 'PT'
      },
      providerRef: '12346',
      attribution: {
        text: 'OpenStreetMap contributors',
        url: 'https://www.openstreetmap.org/copyright'
      }
    }]
  };
}

function cascaisGeocodeOutput() {
  return {
    provider: 'nominatim',
    fetchedAt: '2026-07-27T10:00:00.000Z',
    results: [{
      label: 'Cascais, Lisbon, Portugal',
      name: 'Cascais',
      timezone: 'Europe/Lisbon',
      point: {
        latitude: 38.6968,
        longitude: -9.4215
      },
      address: {
        city: 'Cascais',
        state: 'Lisbon',
        country: 'Portugal',
        countryCode: 'PT'
      },
      providerRef: '67890',
      attribution: {
        text: 'OpenStreetMap contributors',
        url: 'https://www.openstreetmap.org/copyright'
      }
    }]
  };
}

function colaresGeocodeOutput() {
  return {
    provider: 'nominatim',
    fetchedAt: '2026-08-03T13:57:00.000Z',
    results: [{
      label: 'Colares, Sintra, Lisbon, 2705-190, Portugal',
      name: 'Colares',
      timezone: 'Europe/Lisbon',
      point: {
        latitude: 38.7991,
        longitude: -9.4469
      },
      address: {
        city: 'Colares',
        state: 'Lisbon',
        country: 'Portugal',
        countryCode: 'PT'
      },
      providerRef: 'colares-1',
      attribution: {
        text: 'OpenStreetMap contributors',
        url: 'https://www.openstreetmap.org/copyright'
      }
    }]
  };
}

function noResultsGeocodeOutput() {
  return {
    provider: 'nominatim',
    fetchedAt: '2026-07-27T10:00:00.000Z',
    results: []
  };
}

function eventFlowStartMock(result: {
  flowSessionId: string;
  privateDeliveryFallback?: {
    chatId: string;
    mentionedWids: string[];
    quotedMessageId?: string | undefined;
    reason: string;
  } | undefined;
}) {
  return vi.fn(async (input: any) => {
    await input.onSessionCreated?.({
      id: result.flowSessionId,
      flowType: input.definition.flowType,
      status: 'ACTIVE',
      chatId: input.actorIdentityId
        ? 'creator@c.us'
        : input.conversationChatId ?? input.message?.chatId ?? 'creator@c.us',
      originChatId: input.origin?.chatId ?? input.message?.chatId,
      conversationChatId: input.actorIdentityId
        ? 'creator@c.us'
        : input.conversationChatId ?? input.message?.chatId,
      identityId: input.actorIdentityId ?? 'identity-creator',
      scopeId: input.scopeId,
      state: {
        currentStepId: input.definition.initialStepId,
        history: [],
        data: input.initialData ?? {}
      },
      expiresAt: new Date('2026-08-05T12:30:00.000Z')
    });
    return result;
  });
}

function insertEventFixture(db: ReturnType<typeof eventsDatabase>, overrides: Partial<NewStoredEventRecord> = {}): string {
  const eventId = overrides.id ?? newEventId();
  insertEvent(db, {
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorWid: 'creator@c.us',
    actorLabel: 'creator@c.us',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'poll-1',
    pollQuestion: 'Bouldering in Sintra: Sat, 11-07-26 By: creator@c.us',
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
    groupTitle: 'Bouldering in Sintra: Sat, 11-07-26',
    calendarDurationMinutes: 180,
    calendarLocation: 'Sintra',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
    actorIdentityId: overrides.actorIdentityId ?? 'identity-creator',
    id: eventId,
    origin: overrides.origin ?? 'created'
  });
  return eventId;
}
