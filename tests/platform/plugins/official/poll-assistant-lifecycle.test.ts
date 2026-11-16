import { enqueuePluginJob } from '../../../../src/platform/jobs/queue';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import { PluginServiceRegistry } from '../../../../src/platform/pluginRuntime/runtime/pluginServiceRegistry';
import { PluginServiceNotInvokedError } from '../../../../src/platform/pluginRuntime/pluginServices';
import { TransportDeliveryError } from '../../../../src/platform/transport/transportErrors';
import { logger } from '../../../../src/platform/logging/logger';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { mapPluginPollVoteToBallot } from '../../../../.cache/official-plugin-tests/poll-assistant/src/ballotMapping';
import {
  POLL_ASSISTANT_PLUGIN_ID,
  pollAssistantDatabases
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/database';
import {
  cleanupPollBallots,
  deliverPollMessage
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/delivery';
import {
  ensurePollActivationAnnouncement,
  ensurePollPublicationAnnouncement
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/announcements';
import {
  pollBallotSchema,
  pollDefinitionSchema,
  type PollDefinition,
  type PollElector
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/domain';
import { finalizePollRound } from '../../../../.cache/official-plugin-tests/poll-assistant/src/finalization';
import {
  handlePollAssistantParticipantChange,
  handlePollAssistantVote
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/hooks';
import {
  enqueuePollFinalizeJob,
  enqueuePollPublishJob
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/jobs';
import { publishPollRound } from '../../../../.cache/official-plugin-tests/poll-assistant/src/publication';
import { publishPrivatePollIssuance } from '../../../../.cache/official-plugin-tests/poll-assistant/src/privatePublication';
import { pollAssistantManifest } from '../../../../.cache/official-plugin-tests/poll-assistant/src/manifest';
import { registerPollAssistantServices } from '../../../../.cache/official-plugin-tests/poll-assistant/src/service';
import {
  pollAssistantSourceSurveyDefinitionSchema
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/lifecycleServiceApi';
import { recoverPollAssistantJobs } from '../../../../.cache/official-plugin-tests/poll-assistant/src/recovery';
import { calculatePollResult } from '../../../../.cache/official-plugin-tests/poll-assistant/src/resultCalculator';
import {
  POLL_RESULT_MESSAGE_MAX_CODEPOINTS,
  renderPollResult,
  renderPollResultMessages
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/resultRendering';
import {
  capturePollElectorate,
  cancelPoll,
  claimPollRoundFinalization,
  claimPollRoundPublication,
  createPoll,
  completeActorPollOutcome,
  getPollAggregate,
  getPollDelivery,
  ensurePollLifecycleDelivery,
  suppressPollActivationAnnouncement,
  listPollRoundIdsMissingAnnouncements,
  getPollLifecycleSnapshot,
  getPollRandomDrawAudit,
  getPollResult,
  listPollPrivateIssuancesByRound,
  listPollBallots,
  markPollRoundPublished,
  overridePollWorkingHours,
  pollsDatabase,
  processPollRoundActivation,
  recordPollVoteEvent,
  startPollRoundPublicationAttempt
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/store';
import { doasManifest } from '../../../../src/plugins/official/doas/manifest';
import { registerDoasServices } from '../../../../src/plugins/official/doas/service';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import { MockTransportAdapter } from '../../../support/transportTypes';

const CREATED_AT = '2026-08-10T09:00:00.000Z';
const CLOSES_AT = '2026-08-10T10:00:00.000Z';
const FINALIZED_AT = new Date('2026-08-10T10:01:00.000Z');

describe('official.poll-assistant ballot mapping and lifecycle', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('maps only the immutable exact wire label and ordinal snapshot', () => {
    const target = {
      roundId: 'round-1',
      pollWaMessageId: 'wa-poll-1',
      allowMultipleAnswers: false,
      options: [
        { optionId: 'option-a', ordinal: 1, wireLabel: '1) Option A' },
        { optionId: 'option-b', ordinal: 2, wireLabel: '2) Option B' }
      ]
    };
    expect(mapPluginPollVoteToBallot({
      voterIdentityId: 'identity-1',
      voterWid: '111@s.whatsapp.net',
      pollWaMsgId: 'wa-poll-1',
      sourceWaMsgId: 'vote-1',
      selectedOptions: [{ name: '1) Option A', number: 1 }],
      selectedOptionIds: [],
      selectedOptionNames: ['1) Option A'],
      selectedOptionNumbers: [1],
      interactedAt: new Date('2026-08-10T09:30:00.000Z')
    }, target)).toMatchObject({
      voterIdentityId: 'identity-1',
      selectedOptionIds: ['option-a'],
      source: { kind: 'transport_event', waMessageId: 'vote-1' }
    });
    expect(() => mapPluginPollVoteToBallot({
      voterIdentityId: 'identity-1',
      voterWid: '111@s.whatsapp.net',
      pollWaMsgId: 'wa-poll-1',
      sourceWaMsgId: 'vote-2',
      selectedOptions: [{ name: 'Option A', number: 1 }],
      selectedOptionIds: [],
      selectedOptionNames: ['Option A'],
      selectedOptionNumbers: [1],
      interactedAt: new Date('2026-08-10T09:31:00.000Z')
    }, target)).toThrow(/immutable option snapshot/i);
  });

  it('maps transport-numbered votes for source surveys with exact stored labels', () => {
    expect(mapPluginPollVoteToBallot({
      voterIdentityId: 'identity-1',
      voterWid: '111@s.whatsapp.net',
      pollWaMsgId: 'wa-source-survey-1',
      sourceWaMsgId: 'vote-source-1',
      selectedOptions: [{ name: '1) Going', number: 1 }],
      selectedOptionIds: [],
      selectedOptionNames: ['1) Going'],
      selectedOptionNumbers: [1],
      interactedAt: new Date('2026-08-10T09:30:00.000Z')
    }, {
      roundId: 'source-survey-round-1',
      pollWaMessageId: 'wa-source-survey-1',
      allowMultipleAnswers: false,
      options: [
        { optionId: 'going', ordinal: 1, wireLabel: 'Going' },
        { optionId: 'not-going', ordinal: 2, wireLabel: 'Not going' }
      ]
    })).toMatchObject({
      voterIdentityId: 'identity-1',
      selectedOptionIds: ['going']
    });
  });

  it('freezes one stable elector per PN/LID identity and excludes every bot alias', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const servicesCall = successfulPublicationService();
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall,
      participants: [
        { wid: 'bot@s.whatsapp.net', displayName: 'Bot', isAdmin: true, isSuperAdmin: false },
        { wid: 'bot@lid', displayName: 'Bot alias', isAdmin: true, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false },
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false },
        { wid: '111@lid', displayName: 'One alias', isAdmin: false, isSuperAdmin: false }
      ]
    });

    await publishPollRound(context, 'poll-1', 'round-1', () => new Date(CREATED_AT));

    expect(servicesCall).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      input: expect.objectContaining({
        options: ['1) Option A', '2) Option B'],
        idempotencyKey: 'publish-poll-1-round-1'
      })
    }));
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [
        { voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' },
        { voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net' }
      ],
      rounds: [{
        status: 'open',
        pollWaMessageId: 'wa-poll-1',
        publicationStartedAt: CREATED_AT,
        publishedAt: CREATED_AT,
        closesAt: '2026-08-10T10:00:00.000Z'
      }]
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.finalize' }) }),
      expect.any(Object)
    );
  });

  it('anchors provider invocation after electorate observation and identity resolution', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const servicesCall = successfulPublicationService('2026-08-10T09:00:10.000Z');
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall,
      snapshotObservedAt: new Date('2026-08-10T08:55:00.000Z'),
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    expect(servicesCall).toHaveBeenCalledWith(expect.objectContaining({
      method: 'publish',
      input: expect.objectContaining({ notAfter: '2026-08-10T10:00:00.000Z' })
    }));
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      rounds: [{
        electorateCapturedAt: '2026-08-10T08:55:00.000Z',
        publicationStartedAt: CREATED_AT,
        publishedAt: '2026-08-10T09:00:10.000Z',
        closesAt: '2026-08-10T10:00:10.000Z'
      }]
    });
  });

  it('atomically arms the response window once and never restarts it after replay or retraction', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db);

    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      activationDeadlineAt: '2026-08-10T11:00:00.000Z'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.closesAt).toBeUndefined();

    expect(recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'vote-first', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:01.000Z'
    })).toBe('materialized');
    expect(recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-2', ['option-b'], 'vote-concurrent', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:01.000Z'
    })).toBe('materialized');
    expect(recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'vote-first', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:02.000Z'
    })).toBe('duplicate');
    expect(recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', [], 'vote-retracted', '2026-08-10T09:11:00.000Z'),
      receivedAt: '2026-08-10T09:11:01.000Z'
    })).toBe('materialized');

    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      activatedAt: '2026-08-10T09:10:01.000Z',
      closesAt: '2026-08-10T10:10:01.000Z',
      activationTriggerKind: 'participant_response',
      activationTriggerIdentityId: 'identity-1'
    });
  });

  it('promotes a creator-only ballot at the persisted timeout after delayed recovery', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db, [
      ...electorate(),
      { voterIdentityId: 'identity-creator', voterWid: 'creator@s.whatsapp.net' }
    ]);
    recordPollVoteEvent(fixture.db, {
      ballot: pollBallotSchema.parse({
        roundId: 'round-1',
        voterIdentityId: 'identity-creator',
        voterWid: 'creator@s.whatsapp.net',
        selectedOptionIds: ['option-a'],
        source: { kind: 'transport_event', waMessageId: 'creator-vote' },
        interactedAt: '2026-08-10T09:15:00.000Z'
      }),
      receivedAt: '2026-08-10T09:15:01.000Z'
    });

    expect(processPollRoundActivation(fixture.db, {
      roundId: 'round-1',
      now: '2026-08-10T10:59:59.000Z'
    })).toEqual({ kind: 'waiting' });
    expect(processPollRoundActivation(fixture.db, {
      roundId: 'round-1',
      now: '2026-08-10T11:30:00.000Z'
    })).toEqual({
      kind: 'armed',
      activatedAt: '2026-08-10T11:00:00.000Z',
      closesAt: '2026-08-10T12:00:00.000Z',
      triggerKind: 'creator_timeout'
    });
  });

  it('preserves the exact no-response timeout after delayed recovery', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db);

    expect(processPollRoundActivation(fixture.db, {
      roundId: 'round-1',
      now: '2026-08-10T11:30:00.000Z'
    })).toEqual({
      kind: 'no_response',
      closesAt: '2026-08-10T11:00:00.000Z'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      activatedAt: '2026-08-10T11:00:00.000Z',
      closesAt: '2026-08-10T11:00:00.000Z',
      activationTriggerKind: 'no_response_timeout'
    });
  });

  it('snapshots automation working hours and rejects a bypass change on idempotent replay', async () => {
    const fixture = await openDatabase(roots, registries);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const auditRecord = vi.fn().mockResolvedValue(undefined);
    const serviceContext = {
      ...runtimeContext(fixture.registry, { queueAdd, auditRecord }),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ timezone: 'UTC' })
    };
    const ensure = registerPollAssistantServices(serviceContext as never)[0]!.methods.find(
      (method) => method.name === 'ensurePoll'
    )!;
    const call = {
      scopeId: 'scope-1',
      callerPluginId: 'official.community-events',
      actorIdentityId: 'identity-creator',
      actorWid: 'creator@s.whatsapp.net',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us'
    };
    const definition = pollDefinitionSchema.parse({
      ...firstResponseDefinition(),
      id: 'poll-automated'
    });
    const request = {
      groupWid: 'group-1@g.us',
      sourceIdempotencyKey: 'event-round-1',
      workingHoursTimezone: 'Europe/Lisbon',
      definition
    };

    await expect(ensure.handler(request, call as never)).resolves.toMatchObject({
      kind: 'created',
      publicationNotBefore: '2026-08-10T11:00:00.000Z',
      activationDeadlineAt: null,
      closesAt: null,
      workingHoursPolicy: {
        timezone: 'Europe/Lisbon',
        bypassWorkingHours: false
      }
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.publish' }) }),
      expect.objectContaining({ delay: 2 * 60 * 60_000 })
    );
    await expect(ensure.handler({ ...request, bypassWorkingHours: true }, call as never))
      .rejects.toThrow(/different canonical poll input/i);
    await expect(ensure.handler({
      ...request,
      workingHoursTimezone: 'America/New_York'
    }, call as never)).rejects.toThrow(/different canonical poll input/i);

    const legacyDefinition = pollDefinitionSchema.parse({ ...definition, id: 'poll-legacy' });
    const legacyRequest = {
      groupWid: request.groupWid,
      sourceIdempotencyKey: 'event-round-legacy',
      definition: legacyDefinition
    };
    await expect(ensure.handler(legacyRequest, call as never)).resolves.toMatchObject({
      kind: 'created',
      workingHoursPolicy: { timezone: 'UTC' }
    });
    await expect(ensure.handler({
      ...legacyRequest,
      workingHoursTimezone: 'Europe/Lisbon'
    }, call as never)).resolves.toMatchObject({
      kind: 'existing',
      workingHoursPolicy: { timezone: 'UTC' }
    });

    const bypassDefinition = pollDefinitionSchema.parse({ ...definition, id: 'poll-bypassed' });
    await expect(ensure.handler({
      ...request,
      definition: bypassDefinition,
      sourceIdempotencyKey: 'event-round-2',
      bypassWorkingHours: true
    }, call as never)).resolves.toMatchObject({
      publicationNotBefore: CREATED_AT,
      workingHoursPolicy: { bypassWorkingHours: true }
    });
    expect(auditRecord).toHaveBeenLastCalledWith(expect.objectContaining({
      metadataJson: expect.objectContaining({ bypassWorkingHours: true })
    }));
  });

  it('arms a waiting out-of-hours response immediately after a persisted schedule override', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, automatedFirstResponseInput());
    publishStoredPoll(fixture.db);
    recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'deferred-vote', '2026-08-10T10:30:00.000Z'),
      receivedAt: '2026-08-10T10:30:01.000Z'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      activationNotBefore: '2026-08-17T08:00:00.000Z',
      activationTriggerKind: 'participant_response'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.closesAt).toBeUndefined();

    expect(overridePollWorkingHours(fixture.db, {
      pollId: 'poll-1',
      roundId: 'round-1',
      actorIdentityId: 'identity-creator',
      overriddenAt: '2026-08-10T10:35:00.000Z'
    })).toBe('activation');
    expect(processPollRoundActivation(fixture.db, {
      roundId: 'round-1',
      now: '2026-08-10T10:35:00.000Z'
    })).toEqual({
      kind: 'armed',
      activatedAt: '2026-08-10T10:35:00.000Z',
      closesAt: '2026-08-10T11:35:00.000Z',
      triggerKind: 'participant_response'
    });
  });

  it('persists an activation override until the next qualifying response arrives', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, automatedFirstResponseInput());
    publishStoredPoll(fixture.db);
    expect(overridePollWorkingHours(fixture.db, {
      pollId: 'poll-1',
      roundId: 'round-1',
      actorIdentityId: 'identity-creator',
      overriddenAt: '2026-08-10T10:30:00.000Z'
    })).toBe('activation');

    recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-2', ['option-b'], 'post-override-vote', '2026-08-10T10:40:00.000Z'),
      receivedAt: '2026-08-10T10:40:01.000Z'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      poll: {
        workingHoursOverrideAt: '2026-08-10T10:30:00.000Z',
        workingHoursOverrideByIdentityId: 'identity-creator'
      },
      rounds: [{
        activatedAt: '2026-08-10T10:40:01.000Z',
        closesAt: '2026-08-10T11:40:01.000Z',
        activationTriggerIdentityId: 'identity-2'
      }]
    });
  });

  it('durably orders a compact publication before an explicitly enabled anonymous activation notice', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(pollDefinitionSchema.parse({
      ...firstResponseDefinition(),
      ballotDelivery: 'private',
      voterDisclosure: 'hidden',
      electorate: { kind: 'group_members_until_cutoff' }
    })));
    publishStoredPoll(fixture.db);
    recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'announcement-vote', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:01.000Z'
    });
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const sendText = vi.fn().mockResolvedValue({ messageId: 'announcement-message' });
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      sendText,
      config: { timezone: 'Europe/Lisbon', messages: { activationEnabled: true } },
      translate: defaultPollTranslator
    });

    expect(await ensurePollActivationAnnouncement(
      context,
      'round-1',
      new Date('2026-08-10T09:10:02.000Z')
    )).toBe(false);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(await ensurePollPublicationAnnouncement(
      context,
      'round-1',
      new Date('2026-08-10T09:10:03.000Z')
    )).toBe(true);

    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:published')).toMatchObject({
      kind: 'announcement',
      chatId: 'group-1@g.us',
      deliveryBatchKey: 'poll-announcements:round-1',
      deliverySequence: 0,
      text: expect.stringContaining('Question: Which option?')
    });
    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:published')?.text).toContain(
      '1. Option A\n2. Option B'
    );
    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:published')?.text).toContain(
      '60 minutes after the first non-creator response'
    );
    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:published')?.text).toContain(
      'voting takes place in private messages.'
    );
    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:activated')).toMatchObject({
      kind: 'activation',
      deliveryBatchKey: 'poll-announcements:round-1',
      deliverySequence: 1
    });

    await deliverPollMessage(
      context,
      'poll-announcement:round-1:published',
      () => new Date('2026-08-10T09:10:04.000Z')
    );
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenLastCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          jobName: 'poll.deliver',
          payload: { deliveryId: 'poll-announcement:round-1:activated' }
        })
      }),
      expect.any(Object)
    );
    await deliverPollMessage(
      context,
      'poll-announcement:round-1:activated',
      () => new Date('2026-08-10T09:10:05.000Z')
    );
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls[1]?.[1]).not.toContain('111@s.whatsapp.net');
    expect(sendText.mock.calls[1]?.[1]).toContain('11:10');
    expect(suppressPollActivationAnnouncement(fixture.db, 'round-1', '2026-08-10T09:10:06.000Z')).toBe(false);
  });

  it('reuses frozen publication text and real mention metadata before loading edited configuration', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db);
    const id = 'poll-announcement:round-1:published';
    const delivery = {
      id, kind: 'announcement' as const, deliveryKey: `${id}:v1`, chatId: 'group-1@g.us',
      text: 'Saved publication', mentionedWids: ['222@s.whatsapp.net', '111@s.whatsapp.net', '222@s.whatsapp.net'],
      idempotencyKey: `poll-assistant:${id}:v1`, deliveryBatchKey: 'poll-announcements:round-1', deliverySequence: 0
    };
    const stored = ensurePollLifecycleDelivery(fixture.db, { pollId: 'poll-1', roundId: 'round-1', delivery, createdAt: CREATED_AT });
    expect(stored.mentionedWids).toEqual(['111@s.whatsapp.net', '222@s.whatsapp.net']);
    expect(() => ensurePollLifecycleDelivery(fixture.db, { pollId: 'poll-1', roundId: 'round-1', delivery: { ...delivery, mentionedWids: ['333@s.whatsapp.net'] }, createdAt: CREATED_AT })).toThrow('different content');
    expect(ensurePollLifecycleDelivery(fixture.db, { pollId: 'poll-1', roundId: 'round-1', delivery: { ...delivery, text: 'Edited during concurrent creation', mentionedWids: [] }, createdAt: CREATED_AT, reuseExistingAnnouncement: true, activationAnnouncementEnabled: false })).toEqual(stored);
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.activationAnnouncementSuppressedAt).toBeUndefined();
    recordPollVoteEvent(fixture.db, { ballot: lifecycleBallot('identity-1', ['option-a'], 'frozen-after-activation', '2026-08-10T09:10:00Z'), receivedAt: '2026-08-10T09:10:01Z' });
    fixture.registry.closeAll();
    const configFor = vi.fn().mockRejectedValue(new Error('Current configuration is unavailable'));
    const sendText = vi.fn().mockResolvedValue({ messageId: 'saved-announcement' });
    const context = runtimeContext(fixture.registry, { configFor, sendText });
    expect(await ensurePollPublicationAnnouncement(context, 'round-1')).toBe(true);
    expect(configFor).not.toHaveBeenCalled();
    await deliverPollMessage(context, id, () => new Date('2026-08-10T09:01:00Z'));
    expect(sendText).toHaveBeenCalledWith('group-1@g.us', 'Saved publication', {
      mentionedWids: ['111@s.whatsapp.net', '222@s.whatsapp.net'], idempotencyKey: delivery.idempotencyKey, requiredProviderId: 'whatsmeow'
    });
    expect(getPollDelivery(pollsDatabase(fixture.registry), id)?.status).toBe('sent');
  });

  it.each([true, false])('captures eligible mention recipients with mention toggle=%s and keeps activation disabled after config edits', async (mentionEligible) => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db, [...electorate(), { voterIdentityId: 'identity-bot', voterWid: 'bot@lid', displayLabel: 'Bot' }]);
    const configFor = vi.fn().mockResolvedValue({ messages: { mentionEligible } });
    const sendText = vi.fn().mockResolvedValue({ messageId: 'publication-receipt' });
    const context = runtimeContext(fixture.registry, { configFor, sendText, translate: defaultPollTranslator });
    await ensurePollPublicationAnnouncement(context, 'round-1', new Date(CREATED_AT));
    const id = 'poll-announcement:round-1:published';
    const saved = getPollDelivery(fixture.db, id)!;
    expect(saved.text).not.toContain('@all');
    expect(saved.mentionedWids ?? []).toEqual(mentionEligible ? ['111@s.whatsapp.net', '222@s.whatsapp.net'] : []);
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.activationAnnouncementSuppressedAt).toBe(CREATED_AT);
    recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'after-edit', '2026-08-10T09:10:00.000Z'), receivedAt: '2026-08-10T09:10:01.000Z'
    });
    configFor.mockResolvedValue({ messages: { mentionEligible: !mentionEligible, activationEnabled: true, publication: 'Edited publication' } });
    await ensurePollPublicationAnnouncement(context, 'round-1');
    expect(await ensurePollActivationAnnouncement(context, 'round-1')).toBe(false);
    expect(getPollDelivery(fixture.db, id)).toEqual(saved);
    expect(listPollRoundIdsMissingAnnouncements(fixture.db)).not.toContainEqual({ roundId: 'round-1', kind: 'activation' });
    await deliverPollMessage(context, id, () => new Date('2026-08-10T09:11:00Z'));
    expect(sendText).toHaveBeenCalledWith('group-1@g.us', saved.text, {
      idempotencyKey: saved.idempotencyKey, requiredProviderId: 'whatsmeow',
      ...(mentionEligible ? { inlineMentions: true, mentionedWids: ['111@s.whatsapp.net', '222@s.whatsapp.net'] } : {})
    });
  });

  it('keeps an enabled activation decision from an existing publication when the new default disables it', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db);
    ensurePollLifecycleDelivery(fixture.db, { pollId: 'poll-1', roundId: 'round-1', createdAt: CREATED_AT,
      delivery: { id: 'poll-announcement:round-1:published', kind: 'announcement', deliveryKey: 'legacy', chatId: 'group-1@g.us', text: 'Legacy announcement', idempotencyKey: 'legacy', deliveryBatchKey: 'poll-announcements:round-1', deliverySequence: 0 }
    });
    recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'legacy-activation', '2026-08-10T09:10:00.000Z'), receivedAt: '2026-08-10T09:10:01.000Z'
    });
    await ensurePollActivationAnnouncement(runtimeContext(fixture.registry, { translate: defaultPollTranslator }), 'round-1');
    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:activated')?.text).toContain('Closing time');
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.activationAnnouncementSuppressedAt).toBeUndefined();
  });

  it('atomically freezes the activation decision with a new publication', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db);
    ensurePollLifecycleDelivery(fixture.db, {
      pollId: 'poll-1', roundId: 'round-1', createdAt: CREATED_AT, activationAnnouncementEnabled: false,
      delivery: { id: 'poll-announcement:round-1:published', kind: 'announcement', deliveryKey: 'publication', chatId: 'group-1@g.us', text: 'Publication', idempotencyKey: 'publication' }
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.activationAnnouncementSuppressedAt).toBe(CREATED_AT);
    expect(getPollDelivery(fixture.db, 'poll-announcement:round-1:published')?.text).toBe('Publication');
  });

  it('retains activation suppression across reopening and excludes it from recovery batches', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(firstResponseDefinition()));
    publishStoredPoll(fixture.db);
    recordPollVoteEvent(fixture.db, {
      ballot: lifecycleBallot('identity-1', ['option-a'], 'suppressed-activation', '2026-08-10T09:10:00.000Z'),
      receivedAt: '2026-08-10T09:10:01.000Z'
    });
    expect(listPollRoundIdsMissingAnnouncements(fixture.db)).toContainEqual({ roundId: 'round-1', kind: 'activation' });
    expect(suppressPollActivationAnnouncement(fixture.db, 'round-1', '2026-08-10T09:10:02.000Z')).toBe(true);
    fixture.registry.closeAll();
    const reopened = pollsDatabase(fixture.registry);
    expect(listPollRoundIdsMissingAnnouncements(reopened)).not.toContainEqual({ roundId: 'round-1', kind: 'activation' });
    const configFor = vi.fn().mockRejectedValue(new Error('Edited configuration must not reactivate this delivery'));
    expect(await ensurePollActivationAnnouncement(runtimeContext(fixture.registry, { configFor }), 'round-1')).toBe(false);
    expect(configFor).not.toHaveBeenCalled();
    expect(() => ensurePollLifecycleDelivery(reopened, {
      pollId: 'poll-1', roundId: 'round-1', createdAt: CREATED_AT,
      delivery: { id: 'poll-announcement:round-1:activated', kind: 'activation', deliveryKey: 'activation', chatId: 'group-1@g.us', text: 'Late activation', idempotencyKey: 'activation', deliveryBatchKey: 'poll-announcements:round-1', deliverySequence: 1 }
    })).toThrow('suppressed');
    expect(getPollAggregate(reopened, 'poll-1')?.rounds[0]?.activationAnnouncementSuppressedAt).toBe('2026-08-10T09:10:02.000Z');
  });

  it('paces a capped rolling private electorate and updates it for joins and leaves', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(privateDefinition('hidden')));
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      config: { maxPrivateElectorateSize: 3 },
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    });

    await publishPollRound(context, 'poll-1', 'round-1', () => new Date(CREATED_AT));

    const issuanceJobs = queueAdd.mock.calls.filter(([, job]) =>
      job.payload.jobName === 'poll.private-issue');
    expect(issuanceJobs).toHaveLength(2);
    expect(issuanceJobs.map(([, , options]) => options.delay)).toEqual([0, 2_000]);
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')).toHaveLength(2);

    const joinedAt = new Date('2026-08-10T09:10:00.000Z');
    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: joinedAt,
      eventId: 'join-3',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-3',
        sourceWid: '333@s.whatsapp.net',
        deliveryChatId: '333@s.whatsapp.net',
        canonicalWid: '333@s.whatsapp.net',
        mentionWid: '333@s.whatsapp.net',
        addressBookWid: '333@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'join'
    });
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')).toHaveLength(3);

    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:12:00.000Z'),
      eventId: 'join-over-cap',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-4',
        sourceWid: '444@s.whatsapp.net',
        deliveryChatId: '444@s.whatsapp.net',
        canonicalWid: '444@s.whatsapp.net',
        mentionWid: '444@s.whatsapp.net',
        addressBookWid: '444@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'join'
    });
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')).toHaveLength(3);

    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:15:00.000Z'),
      eventId: 'leave-1',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-1',
        sourceWid: '111@s.whatsapp.net',
        deliveryChatId: '111@s.whatsapp.net',
        canonicalWid: '111@s.whatsapp.net',
        mentionWid: '111@s.whatsapp.net',
        addressBookWid: '111@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'leave'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.electorate.map((elector) =>
      elector.voterIdentityId)).toEqual(['identity-2', 'identity-3']);

    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:16:00.000Z'),
      eventId: 'rejoin-1',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-1',
        displayName: 'One returned',
        sourceWid: '111:2@s.whatsapp.net',
        deliveryChatId: '111:2@s.whatsapp.net',
        canonicalWid: '111@s.whatsapp.net',
        mentionWid: '111@s.whatsapp.net',
        addressBookWid: '111@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'join'
    });
    const rejoinedIssuance = listPollPrivateIssuancesByRound(fixture.db, 'round-1')
      .find((issuance) => issuance.voterIdentityId === 'identity-1');
    expect(rejoinedIssuance).toMatchObject({
      voterIdentityId: 'identity-1',
      voterWid: '111:2@s.whatsapp.net',
      status: 'pending'
    });
    expect(rejoinedIssuance?.lastError).toBeUndefined();
    expect(getPollAggregate(fixture.db, 'poll-1')?.electorate).toContainEqual(
      expect.objectContaining({ voterIdentityId: 'identity-1', displayLabel: 'One returned' })
    );

    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:17:00.000Z'),
      occurredAt: new Date('2026-08-10T09:15:30.000Z'),
      eventId: 'delayed-leave-1',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-1',
        sourceWid: '111@s.whatsapp.net',
        deliveryChatId: '111@s.whatsapp.net',
        canonicalWid: '111@s.whatsapp.net',
        mentionWid: '111@s.whatsapp.net',
        addressBookWid: '111@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'leave'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.electorate.map((elector) =>
      elector.voterIdentityId)).toContain('identity-1');

    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:18:00.000Z'),
      eventId: 'newer-leave-1',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-1',
        sourceWid: '111@s.whatsapp.net',
        deliveryChatId: '111@s.whatsapp.net',
        canonicalWid: '111@s.whatsapp.net',
        mentionWid: '111@s.whatsapp.net',
        addressBookWid: '111@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'leave'
    });
    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:19:00.000Z'),
      occurredAt: new Date('2026-08-10T09:17:30.000Z'),
      eventId: 'delayed-rejoin-1',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-1',
        sourceWid: '111@s.whatsapp.net',
        deliveryChatId: '111@s.whatsapp.net',
        canonicalWid: '111@s.whatsapp.net',
        mentionWid: '111@s.whatsapp.net',
        addressBookWid: '111@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'join'
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.electorate.map((elector) =>
      elector.voterIdentityId)).not.toContain('identity-1');
  });

  it('replaces Bernardo\'s retained failed issuance job without duplicating publication', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(privateDefinition('hidden')));

    type QueueState = 'waiting' | 'failed' | 'completed';
    const retainedJobStates = new Map<string, QueueState>();
    const queueAdd = vi.fn(async (
      _queueName: string,
      _job: { payload: { jobName: string } },
      options: { jobId?: string | undefined; delay?: number | undefined }
    ) => {
      if (options.jobId && !retainedJobStates.has(options.jobId)) {
        retainedJobStates.set(options.jobId, 'waiting');
      }
    });
    const queueGetJob = vi.fn(async (jobId: string) => retainedJobStates.has(jobId)
      ? { getState: vi.fn(async () => retainedJobStates.get(jobId) ?? 'unknown') }
      : undefined);
    const queueRemove = vi.fn(async (jobId: string) =>
      retainedJobStates.delete(jobId) ? 1 : 0);
    const queueContext = runtimeContext(fixture.registry, {
      queueAdd,
      queueGetJob,
      queueRemove,
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'Bernardo', isAdmin: false, isSuperAdmin: false }
      ]
    });

    await publishPollRound(queueContext, 'poll-1', 'round-1', () => new Date(CREATED_AT));
    expect(queueGetJob).not.toHaveBeenCalled();

    const issuance = listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]!;
    const initialPrivateJob = queueAdd.mock.calls.find(([, job]) =>
      job.payload.jobName === 'poll.private-issue');
    const retainedJobId = initialPrivateJob?.[2].jobId;
    if (!retainedJobId) {
      throw new Error('Expected the initial private issuance job to have a stable ID.');
    }
    retainedJobStates.set(retainedJobId, 'failed');
    expect(issuance).toMatchObject({
      voterIdentityId: 'identity-1',
      status: 'pending',
      attempt: 0
    });

    queueAdd.mockClear();
    const sweepAt = new Date('2026-08-10T09:00:30.000Z');
    vi.setSystemTime(sweepAt);
    await recoverPollAssistantJobs(queueContext, sweepAt);

    expect(queueGetJob).toHaveBeenCalledWith(retainedJobId);
    expect(queueRemove).toHaveBeenCalledWith(retainedJobId);
    const replacementJobs = queueAdd.mock.calls.filter(([, job]) =>
      job.payload.jobName === 'poll.private-issue');
    expect(replacementJobs).toHaveLength(1);
    expect(replacementJobs[0]?.[2]).toMatchObject({ jobId: retainedJobId, delay: 0 });
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]).toMatchObject({
      status: 'pending',
      attempt: 0
    });

    queueAdd.mockClear();
    await recoverPollAssistantJobs(queueContext, sweepAt);
    expect(queueAdd.mock.calls.filter(([, job]) =>
      job.payload.jobName === 'poll.private-issue')).toHaveLength(0);

    const servicesCall = vi.fn(async (request: {
      method: string;
      input: { idempotencyKey: string };
    }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      if (request.method === 'publish') {
        return {
          messageId: 'wa-private-bernardo',
          remoteChatId: '111@s.whatsapp.net',
          acceptedAt: '2026-08-10T09:00:31.000Z'
        };
      }
      throw new Error(`Unexpected private publication method ${request.method}.`);
    });
    const publicationContext = runtimeContext(fixture.registry, {
      queueAdd,
      queueGetJob,
      queueRemove,
      servicesCall
    });
    await publishPrivatePollIssuance(
      publicationContext,
      issuance.id,
      () => new Date('2026-08-10T09:00:31.000Z')
    );
    await publishPrivatePollIssuance(
      publicationContext,
      issuance.id,
      () => new Date('2026-08-10T09:00:32.000Z')
    );

    const reconcileCalls = servicesCall.mock.calls.filter(([request]) =>
      request.method === 'reconcilePoll');
    const providerPublishCalls = servicesCall.mock.calls.filter(([request]) =>
      request.method === 'publish');
    expect(reconcileCalls).toHaveLength(1);
    expect(providerPublishCalls).toHaveLength(1);
    expect(reconcileCalls[0]?.[0].input.idempotencyKey).toBe(issuance.publishIdempotencyKey);
    expect(providerPublishCalls[0]?.[0].input.idempotencyKey).toBe(issuance.publishIdempotencyKey);
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]).toMatchObject({
      status: 'sent',
      attempt: 1,
      pollWaMessageId: 'wa-private-bernardo'
    });

    queueAdd.mockClear();
    await recoverPollAssistantJobs(
      publicationContext,
      new Date('2026-08-10T09:01:00.000Z')
    );
    expect(queueAdd.mock.calls.filter(([, job]) =>
      job.payload.jobName === 'poll.private-issue')).toHaveLength(0);
    expect(servicesCall.mock.calls.filter(([request]) =>
      request.method === 'publish')).toHaveLength(1);
  });

  it('recovers rolling electorate joins and leaves from a pre-cutoff provider snapshot', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(privateDefinition('hidden')));
    await publishPollRound(runtimeContext(fixture.registry, {
      config: { maxPrivateElectorateSize: 3 },
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    const queueAdd = vi.fn().mockResolvedValue(undefined);
    await recoverPollAssistantJobs(runtimeContext(fixture.registry, {
      queueAdd,
      config: { maxPrivateElectorateSize: 3 },
      snapshotObservedAt: new Date('2026-08-10T09:20:00.000Z'),
      participants: [
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false },
        { wid: '333@s.whatsapp.net', displayName: 'Three', isAdmin: false, isSuperAdmin: false }
      ]
    }), new Date('2026-08-10T09:20:01.000Z'));

    expect(getPollAggregate(fixture.db, 'poll-1')?.electorate).toEqual([
      expect.objectContaining({ voterIdentityId: 'identity-2', displayLabel: 'Two' }),
      expect.objectContaining({ voterIdentityId: 'identity-3', displayLabel: 'Three' })
    ]);
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ voterIdentityId: 'identity-1', status: 'failed' }),
        expect.objectContaining({ voterIdentityId: 'identity-3', status: 'pending' })
      ])
    );
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.private-issue' }) }),
      expect.any(Object)
    );
  });

  it('fences an in-flight finalizer for a delayed membership event that occurred before cutoff', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(privateDefinition('hidden')));
    const context = runtimeContext(fixture.registry, {
      config: { maxPrivateElectorateSize: 3 },
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    });
    await publishPollRound(context, 'poll-1', 'round-1', () => new Date(CREATED_AT));
    expect(claimPollRoundFinalization(fixture.db, {
      roundId: 'round-1',
      claimToken: 'finalizer-before-delayed-join',
      now: FINALIZED_AT.toISOString(),
      leaseExpiresAt: '2026-08-10T10:03:00.000Z'
    })).toBeDefined();

    await handlePollAssistantParticipantChange(context, {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: FINALIZED_AT,
      occurredAt: new Date('2026-08-10T09:59:30.000Z'),
      eventId: 'delayed-pre-cutoff-join',
      chatId: 'group-1@g.us',
      affectedIdentities: [{
        identityId: 'identity-3',
        displayName: 'Three',
        sourceWid: '333@s.whatsapp.net',
        deliveryChatId: '333@s.whatsapp.net',
        canonicalWid: '333@s.whatsapp.net',
        mentionWid: '333@s.whatsapp.net',
        addressBookWid: '333@s.whatsapp.net'
      }],
      botIdentityIds: ['identity-bot'],
      action: 'join'
    });

    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: expect.arrayContaining([
        expect.objectContaining({ voterIdentityId: 'identity-3' })
      ]),
      rounds: [{
        status: 'open',
        finalizationNextAttemptAt: '2026-08-10T09:59:30.000Z'
      }]
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.finalizationClaimToken)
      .toBeUndefined();
  });

  it('reconciles every ambiguous private issuance before committing the cutoff result', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(privateDefinition('hidden')));
    await publishPollRound(runtimeContext(fixture.registry, {
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));
    const [first] = listPollPrivateIssuancesByRound(fixture.db, 'round-1');
    fixture.db.run(
      `UPDATE poll_private_issuances
          SET status = 'uncertain', publication_started_at = ?, last_error = 'acknowledgement_lost'
        WHERE id = ?`,
      CREATED_AT,
      first!.id
    );
    const servicesCall = vi.fn().mockResolvedValue({
      status: 'found',
      providerId: 'whatsmeow',
      messageId: 'wa-private-1',
      remoteChatId: '111@s.whatsapp.net',
      acceptedAt: '2026-08-10T09:00:01.000Z'
    });
    const readback = vi.fn().mockResolvedValue({
      pollWaMsgId: 'wa-private-1',
      coverage: 'complete',
      source: 'whatsmeow-history',
      completeThrough: new Date('2026-08-10T10:30:00.000Z'),
      votes: [{
        ...readbackVote('private-vote-1', '111@s.whatsapp.net', '1) Option A', 1),
        pollWaMsgId: 'wa-private-1'
      }]
    });
    const auditRecord = vi.fn()
      .mockRejectedValueOnce(new Error('audit sink temporarily unavailable'))
      .mockResolvedValue(undefined);

    await finalizePollRound(runtimeContext(fixture.registry, {
      servicesCall,
      readback,
      auditRecord
    }), 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(servicesCall).toHaveBeenCalledWith(expect.objectContaining({
      method: 'reconcilePoll',
      input: expect.objectContaining({
        recipientIdentityId: 'identity-1',
        recipientDeliveryChatId: '111@s.whatsapp.net'
      })
    }));
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        status: 'sent',
        pollWaMessageId: 'wa-private-1'
      }),
      expect.objectContaining({
        voterIdentityId: 'identity-2',
        status: 'failed',
        lastError: 'not_issued_before_cutoff'
      })
    ]);
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]?.publicationAuditSentAt)
      .toBeUndefined();
    expect(getPollResult(fixture.db, 'round-1')).toMatchObject({
      responseCount: 1,
      outcome: { status: 'selected', selectedOptionIds: ['option-a'] }
    });
    await recoverPollAssistantJobs(runtimeContext(fixture.registry, {
      auditRecord
    }), FINALIZED_AT);
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]).toMatchObject({
      publicationAuditSentAt: FINALIZED_AT.toISOString()
    });
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      action: 'poll-assistant.private_ballot.published'
    }));

    await deliverPollMessage(runtimeContext(fixture.registry, {
      sendText: vi.fn().mockResolvedValue({ messageId: 'wa-private-result' })
    }), 'poll-result:round-1', () => new Date('2026-08-10T10:02:00.000Z'));
    const releaseCall = vi.fn().mockResolvedValue({ released: true });
    await cleanupPollBallots(runtimeContext(fixture.registry, {
      servicesCall: releaseCall,
      config: { ballotRetentionDays: 1 }
    }), 'poll-1', () => new Date('2026-08-11T10:02:01.000Z'));
    expect(releaseCall).toHaveBeenCalledWith(expect.objectContaining({
      method: 'releasePoll',
      input: expect.objectContaining({ recipientDeliveryChatId: '111@s.whatsapp.net' })
    }));
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')).toEqual([]);
    expect(getPollAggregate(fixture.db, 'poll-1')?.electorate).toEqual([]);
  });

  it('revalidates the lifecycle after receipt reconciliation before sending a private ballot', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(privateDefinition('hidden')));
    await publishPollRound(runtimeContext(fixture.registry, {
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));
    const issuance = listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]!;
    let releaseReconcile!: () => void;
    let markReconcileStarted!: () => void;
    const reconcileStarted = new Promise<void>((resolve) => {
      markReconcileStarted = resolve;
    });
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method !== 'reconcilePoll') {
        throw new Error('private publish should have been fenced');
      }
      markReconcileStarted();
      await reconcileGate;
      return { status: 'absent', providerId: 'whatsmeow' };
    });
    const publishing = publishPrivatePollIssuance(
      runtimeContext(fixture.registry, { servicesCall }),
      issuance.id,
      () => new Date('2026-08-10T09:05:00.000Z')
    );
    await reconcileStarted;
    expect(cancelPoll(fixture.db, {
      pollId: 'poll-1',
      cancelledByIdentityId: 'identity-organizer',
      cancelledByWid: 'organizer@s.whatsapp.net',
      delivery: {
        id: 'cancel-private-race',
        kind: 'cancelled',
        deliveryKey: 'cancel-private-race',
        chatId: 'group-1@g.us',
        text: 'cancelled',
        idempotencyKey: 'cancel-private-race'
      },
      cancelledAt: '2026-08-10T09:05:30.000Z'
    })).toBe(true);
    releaseReconcile();
    await publishing;

    expect(servicesCall).toHaveBeenCalledTimes(1);
    expect(listPollPrivateIssuancesByRound(fixture.db, 'round-1')[0]).toMatchObject({
      status: 'failed'
    });
  });

  it.each(['group', 'private'] as const)('renders named %s ballots without identifiers and keeps hidden results aggregate-only', (ballotDelivery) => {
    const named = pollDefinitionSchema.parse({ ...privateDefinition('named'), ballotDelivery });
    const ballots = [{
      roundId: 'round-1',
      voterIdentityId: 'identity-1',
      voterWid: '111@s.whatsapp.net',
      selectedOptionIds: ['option-a'],
      source: { kind: 'transport_readback' as const, readbackId: 'readback-1' },
      interactedAt: '2026-08-10T09:30:00.000Z'
    }];
    const result = calculatePollResult({
      definition: named,
      roundId: 'round-1',
      electorateIdentityIds: ['identity-1'],
      ballots,
      cutoffAt: CLOSES_AT,
      computedAt: FINALIZED_AT.toISOString()
    });
    const t = ((key: string, params?: Record<string, unknown>) =>
      key === 'official.poll-assistant.result.namedBallot'
        ? `${params?.voter}: ${params?.options}`
        : key) as never;
    const electorate = [{
      voterIdentityId: 'identity-1',
      voterWid: '111@s.whatsapp.net',
      displayLabel: 'Ana\nFORGED RESULT'
    }];
    const namedText = renderPollResult({
      definition: named,
      result,
      ballots,
      electorate,
      cutoffAtLabel: '10:00',
      locale: 'pt-PT',
      t
    });
    expect(namedText).toContain('Option A: 1 response(s) (100% of respondents) (Ana FORGED RESULT)');
    expect(namedText).not.toContain('\nFORGED RESULT');
    expect(namedText).not.toContain('111@s.whatsapp.net');

    const hiddenText = renderPollResult({
      definition: privateDefinition('hidden'),
      result,
      ballots,
      electorate,
      cutoffAtLabel: '10:00',
      locale: 'pt-PT',
      t
    });
    expect(hiddenText).not.toContain('Ana');
    expect(hiddenText).not.toContain('111@s.whatsapp.net');
  });

  it('disambiguates duplicate names and lists a multiple-choice voter under every selected option', () => {
    const base = privateDefinition('named');
    const { tiePolicy: _tiePolicy, ...measureBase } = base as Extract<PollDefinition, { purpose: 'decide' }>;
    const definition = pollDefinitionSchema.parse({ ...measureBase, ballotDelivery: 'group', purpose: 'measure', rule: { kind: 'distribution', allowMultipleAnswers: true } });
    const electors = [{ voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net', displayLabel: 'Ana' }, { voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net', displayLabel: 'Ana' }];
    const ballots = [lifecycleBallot('identity-2', ['option-a'], 'dup-2', '2026-08-10T09:30:00Z'), lifecycleBallot('identity-1', ['option-a', 'option-b'], 'dup-1', '2026-08-10T09:30:00Z')];
    const result = calculatePollResult({ definition, roundId: 'round-1', electorateIdentityIds: electors.map(elector => elector.voterIdentityId), ballots, cutoffAt: CLOSES_AT, computedAt: FINALIZED_AT.toISOString() });
    const text = renderPollResult({ definition, result, ballots, electorate: electors, cutoffAtLabel: '12:22:57', locale: 'en', t: defaultPollTranslator });
    expect(text).toContain('Option A: 2 response(s) (100% of respondents) (Ana · 111@s.whatsapp.net, Ana · 222@s.whatsapp.net)');
    expect(text).toContain('Option B: 1 response(s) (50% of respondents) (Ana · 111@s.whatsapp.net)');
    expect(renderPollResultMessages({ definition, result, ballots, electorate: electors, cutoffAtLabel: '12:22:57', locale: 'en', t: defaultPollTranslator })).toHaveLength(1);
    const hidden = renderPollResult({ definition: { ...definition, voterDisclosure: 'hidden' }, result, ballots, electorate: electors, cutoffAtLabel: '12:22:57', locale: 'en', t: defaultPollTranslator, templates: { resultOption: '{option}{{#if voters}}: {voters}{{/if}}' } });
    expect(hidden).not.toMatch(/Ana|111@|222@/);
  });

  it('commits paginated actor outcomes atomically and keeps the accepted pages after reopening and replay', async () => {
    const fixture = await openDatabase(roots, registries);
    const definition = pollDefinitionSchema.parse({ ...decideDefinition(), electorate: { kind: 'actor' }, ballotDelivery: 'private', closing: { kind: 'manual' } });
    createPoll(fixture.db, createInput(definition));
    const ballot = lifecycleBallot('identity-creator', ['option-a'], 'actor-vote', '2026-08-10T09:30:00Z');
    const result = calculatePollResult({ definition, roundId: 'round-1', electorateIdentityIds: ['identity-creator'], ballots: [ballot], cutoffAt: CLOSES_AT, computedAt: FINALIZED_AT.toISOString() });
    const base = { pollId: 'poll-1', result, inputSha256: 'a'.repeat(64), actionIdempotencyKey: 'actor-resolution', actionRequestSha256: 'b'.repeat(64), actionResponse: { status: 'resolved' }, completedAt: FINALIZED_AT.toISOString() };
    const delivery = { id: 'actor-page-1', kind: 'result' as const, deliveryKey: 'actor-page-1', idempotencyKey: 'actor-page-1', chatId: 'group-1@g.us', text: 'First page', deliveryBatchKey: 'actor-result', deliverySequence: 0 };
    const second = { ...delivery, id: 'actor-page-2', deliveryKey: 'actor-page-2', idempotencyKey: 'actor-page-2', text: 'Second page', deliverySequence: 1 };
    expect(() => completeActorPollOutcome(fixture.db, { ...base, delivery, additionalDeliveries: [{ ...second, deliverySequence: 2 }] })).toThrow('contiguous');
    expect(getPollResult(fixture.db, 'round-1')).toBeUndefined();
    expect(completeActorPollOutcome(fixture.db, { ...base, delivery, additionalDeliveries: [second] })).toBe('completed');
    fixture.registry.closeAll();
    const db = pollsDatabase(fixture.registry);
    expect(getPollDelivery(db, 'actor-page-2')).toMatchObject({ text: 'Second page', deliveryBatchKey: 'actor-result', deliverySequence: 1 });
    expect(completeActorPollOutcome(db, { ...base, delivery: { ...delivery, text: 'Changed after accepted writes' }, additionalDeliveries: [second] })).toBe('existing');
    expect(getPollDelivery(db, 'actor-page-1')?.text).toBe('First page');
  });

  it('paginates large named results within the safe message limit without losing voters', () => {
    const definition = privateDefinition('named');
    const electorate = Array.from({ length: 180 }, (_, index) => ({
      voterIdentityId: `identity-${index + 1}`,
      voterWid: `${10_000 + index}@s.whatsapp.net`,
      displayLabel: `Participant ${String(index + 1).padStart(3, '0')} with a readable name`
    }));
    const ballots = electorate.map((elector, index) => ({
      roundId: 'round-1',
      voterIdentityId: elector.voterIdentityId,
      voterWid: elector.voterWid,
      selectedOptionIds: [index % 2 === 0 ? 'option-a' : 'option-b'],
      source: { kind: 'transport_readback' as const, readbackId: 'readback-large' },
      interactedAt: '2026-08-10T09:30:00.000Z'
    }));
    const result = calculatePollResult({
      definition,
      roundId: 'round-1',
      electorateIdentityIds: electorate.map((elector) => elector.voterIdentityId),
      ballots,
      cutoffAt: CLOSES_AT,
      computedAt: FINALIZED_AT.toISOString()
    });
    const t = ((key: string, params?: Record<string, unknown>) => {
      if (key === 'official.poll-assistant.result.namedBallot') {
        return `${params?.voter}: ${params?.options}`;
      }
      if (key === 'official.poll-assistant.result.namedBallotsPage') {
        return `Ballots page ${params?.page}`;
      }
      return key;
    }) as never;
    const messages = renderPollResultMessages({
      definition,
      result,
      ballots,
      electorate,
      cutoffAtLabel: '10:00',
      locale: 'en',
      t
    });

    expect(messages.length).toBeGreaterThan(2);
    expect(messages.every((message) =>
      [...message].length <= POLL_RESULT_MESSAGE_MAX_CODEPOINTS)).toBe(true);
    const rendered = messages.join('');
    for (const elector of electorate) {
      expect(rendered.match(new RegExp(elector.displayLabel, 'g'))).toHaveLength(1);
    }
  });

  it('audits a deterministic random draw that breaks a non-empty tie', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(randomDrawDefinition()));
    publishStoredPoll(fixture.db);
    const auditRecord = vi.fn().mockResolvedValue(undefined);
    const readback = vi.fn().mockResolvedValue({
      pollWaMsgId: 'wa-poll-1',
      coverage: 'complete',
      source: 'whatsmeow-history',
      completeThrough: new Date('2026-08-10T10:30:00.000Z'),
      votes: [
        readbackVote('vote-1', '111@s.whatsapp.net', '1) Option A', 1),
        readbackVote('vote-2', '222@s.whatsapp.net', '2) Option B', 2)
      ]
    });

    await finalizePollRound(runtimeContext(fixture.registry, {
      readback,
      auditRecord,
      snapshotObservedAt: new Date('2026-08-10T10:30:00.000Z'),
      participants: [
        { wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      action: 'poll-assistant.tie.random-draw',
      targetJson: { pollId: 'poll-1', roundId: 'round-1' },
      metadataJson: expect.objectContaining({
        eventKey: expect.stringMatching(/^poll-assistant:random-draw:round-1:/),
        organizerIdentityId: 'identity-creator',
        algorithm: 'sha256_lexicographic_v1',
        tiedOptionIds: ['option-a', 'option-b'],
        selectedOptionIds: [expect.stringMatching(/^option-[ab]$/)],
        drawDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        drawBasis: {
          pollId: 'poll-1',
          roundId: 'round-1',
          cutoffAt: CLOSES_AT
        }
      })
    }));
    expect(auditRecord.mock.calls[0]?.[0]).not.toHaveProperty('actorIdentityId');
    expect(getPollRandomDrawAudit(fixture.db, 'round-1')).toMatchObject({
      eventKey: expect.stringMatching(/^poll-assistant:random-draw:round-1:/),
      sentAt: FINALIZED_AT.toISOString()
    });
  });

  it('does not publish after its claim expires during pre-send reconciliation', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    let now = new Date(CREATED_AT);
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        now = new Date('2026-08-10T09:02:00.000Z');
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      throw new Error('An expired publication claim reached the provider mutation.');
    });

    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall,
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => now);

    expect(servicesCall).toHaveBeenCalledTimes(1);
    expect(servicesCall).toHaveBeenCalledWith(expect.objectContaining({ method: 'reconcilePoll' }));
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [],
      rounds: [{
        status: 'publish_pending',
        publicationAttempt: 1,
        publicationNextAttemptAt: '2026-08-10T09:02:05.000Z'
      }]
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.publicationStartedAt)
      .toBeUndefined();
  });

  it('never enters DoAs after total service timeout expires during registry preparation', async () => {
    vi.useFakeTimers();
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(pollDefinitionSchema.parse({
      ...decideDefinition(),
      closing: {
        kind: 'deadline',
        deadline: { mode: 'at', closesAt: '2099-08-10T10:00:00.000Z' }
      }
    })));
    let now = new Date(CREATED_AT);
    let releasePreparation!: () => void;
    const preparationGate = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    let markPreparationEntered!: () => void;
    const preparationEntered = new Promise<void>((resolve) => {
      markPreparationEntered = resolve;
    });
    let stallPublishPreparation = false;
    const transport = new MockTransportAdapter();
    const sendPoll = vi.spyOn(transport, 'sendPoll');
    Object.assign(transport, {
      getPollSendReceipt: vi.fn().mockImplementation(async () => {
        stallPublishPreparation = true;
        return {
          status: 'absent',
          providerId: 'whatsmeow'
        };
      })
    });
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const registrations = registerDoasServices({
      platform: { transport },
      audit,
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-stable-1',
        groupWid: 'group-1@g.us',
        managementMode: 'MANAGE'
      }])
    } as never);
    const publishRegistration = registrations[0]!.methods.find(
      (method) => method.name === 'publish'
    )!;
    // Test-only override: production Doas methods no longer inherit the registry default.
    (publishRegistration as { timeoutMs: number }).timeoutMs = 5;
    const originalPublish = publishRegistration.handler;
    const publishHandler = vi.fn(originalPublish);
    publishRegistration.handler = publishHandler;
    const serviceRegistry = new PluginServiceRegistry({
      pluginManager: {
        isEnabled: vi.fn(async (pluginId: string) => {
          if (stallPublishPreparation && pluginId === doasManifest.pluginId) {
            markPreparationEntered();
            await preparationGate;
          }
          return true;
        })
      },
      identityAddresses: {
        resolveStableIdentityById: vi.fn(async (identityId: string) =>
          identityAddressResolution(
            'creator@s.whatsapp.net',
            ['creator@s.whatsapp.net'],
            undefined,
            undefined,
            identityId
          ))
      },
      audit,
      logger,
      defaultTimeoutMs: 60_000
    });
    serviceRegistry.register(
      { manifest: pollAssistantManifest },
      registerPollAssistantServices({} as never)
    );
    serviceRegistry.register({ manifest: doasManifest }, registrations);
    const caller = serviceRegistry.forPlugin(POLL_ASSISTANT_PLUGIN_ID);
    const publication = publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: vi.fn((request) => caller.call(request)),
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => now);

    await preparationEntered;
    await vi.advanceTimersByTimeAsync(5);
    now = new Date('2026-08-10T09:03:00.000Z');
    expect(publishHandler).not.toHaveBeenCalled();
    expect(sendPoll).not.toHaveBeenCalled();
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-1' }],
      rounds: [{
        status: 'publishing',
        publicationStartedAt: CREATED_AT,
        publicationLeaseExpiresAt: '2026-08-10T09:02:00.000Z'
      }]
    });

    releasePreparation();
    await publication;
    expect(publishHandler).not.toHaveBeenCalled();
    expect(sendPoll).not.toHaveBeenCalled();
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [],
      rounds: [{
        status: 'publish_pending',
        publicationNextAttemptAt: '2026-08-10T09:03:05.000Z'
      }]
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.publicationStartedAt)
      .toBeUndefined();
  });

  it('recaptures membership after a crash before the first provider-attempt anchor', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const abandonedClaim = claimPollRoundPublication(fixture.db, {
      roundId: 'round-1',
      claimToken: 'abandoned-capture',
      now: CREATED_AT,
      leaseExpiresAt: '2026-08-10T09:02:00.000Z'
    });
    expect(abandonedClaim).toBeDefined();
    capturePollElectorate(fixture.db, {
      roundId: 'round-1',
      claimToken: 'abandoned-capture',
      electorate: [{ voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' }],
      capturedAt: CREATED_AT
    });
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-1' }]
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.publicationStartedAt)
      .toBeUndefined();

    const recoveredAt = new Date('2026-08-10T12:00:00.000Z');
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: successfulPublicationService(recoveredAt.toISOString()),
      snapshotObservedAt: recoveredAt,
      participants: [
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => recoveredAt);

    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net' }],
      rounds: [{
        status: 'open',
        electorateCapturedAt: recoveredAt.toISOString(),
        publicationStartedAt: recoveredAt.toISOString(),
        closesAt: '2026-08-10T13:00:00.000Z'
      }]
    });
  });

  it('fails before publication when the frozen electorate can overflow a Tally total', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(tallyOverflowDefinition()));
    const servicesCall = successfulPublicationService();
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall,
      participants: [
        { wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }
      ]
    });

    await publishPollRound(context, 'poll-1', 'round-1', () => new Date(CREATED_AT));

    expect(servicesCall).not.toHaveBeenCalled();
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      poll: { status: 'failed' },
      rounds: [{ status: 'failed' }]
    });
    expect(getPollDelivery(fixture.db, 'poll-publication-failure:round-1')).toMatchObject({
      kind: 'failure',
      status: 'pending'
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.deliver' }) }),
      expect.any(Object)
    );
  });

  it('advances retry job generations and refreshes publication-time facts after definite non-delivery', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const retainedJobIds = new Set<string>();
    const acceptedJobIds: string[] = [];
    const queueAdd = vi.fn(async (
      _name: string,
      _payload: unknown,
      options: { jobId?: string | undefined }
    ) => {
      if (options.jobId && !retainedJobIds.has(options.jobId)) {
        retainedJobIds.add(options.jobId);
        acceptedJobIds.push(options.jobId);
      }
    });
    const firstContext = runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall: vi.fn().mockImplementation(async (request: { method: string }) => {
        if (request.method === 'reconcilePoll') {
          return { status: 'absent', providerId: 'whatsmeow' };
        }
        throw new PluginServiceNotInvokedError(
          'provider rejected the publish call before invoking DoAs'
        );
      }),
      participants: [
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
      ]
    });
    await enqueuePollPublishJob(firstContext, {
      scopeId: 'scope-1',
      pollId: 'poll-1',
      roundId: 'round-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      attempt: 1
    });

    await publishPollRound(firstContext, 'poll-1', 'round-1', () => new Date(CREATED_AT));

    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [],
      rounds: [{
        status: 'publish_pending',
        publicationAttempt: 1,
        publicationNextAttemptAt: '2026-08-10T09:00:05.000Z'
      }]
    });
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]?.publicationStartedAt)
      .toBeUndefined();
    expect(acceptedJobIds.filter(jobId => jobId.startsWith('poll.publish'))).toEqual([
      'poll.publish%3Around-1%3A1',
      'poll.publish%3Around-1%3A2%3A2026-08-10T09%3A00%3A05.000Z'
    ]);

    const retryAt = new Date('2026-08-10T12:00:00.000Z');
    await publishPollRound(runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall: successfulPublicationService(retryAt.toISOString()),
      snapshotObservedAt: retryAt,
      participants: [
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => retryAt);

    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net' }],
      rounds: [{
        status: 'open',
        publicationStartedAt: retryAt.toISOString(),
        closesAt: '2026-08-10T13:00:00.000Z'
      }]
    });
    await enqueuePollFinalizeJob(firstContext, {
      scopeId: 'scope-1',
      pollId: 'poll-1',
      roundId: 'round-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      attempt: 1,
      runAt: new Date('2026-08-10T12:05:00.000Z')
    });
    expect(acceptedJobIds.filter((jobId) => jobId.startsWith('poll.finalize'))).toEqual([
      'poll.finalize%3Around-1%3A1%3A2026-08-10T13%3A00%3A00.000Z',
      'poll.finalize%3Around-1%3A1%3A2026-08-10T12%3A05%3A00.000Z'
    ]);
  });

  it('reconciles an ambiguous idempotent publication receipt without a fallback send', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const firstService = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      throw new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown');
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: firstService,
      participants: [{ wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }]
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-1' }],
      rounds: [{
        status: 'publish_pending',
        publicationOutcome: 'unknown',
        publicationStartedAt: CREATED_AT
      }]
    });

    const acceptedAt = '2026-08-10T09:00:30.000Z';
    const recoveredService = vi.fn().mockResolvedValue({
      status: 'found',
      providerId: 'whatsmeow',
      messageId: 'wa-poll-reconciled',
      remoteChatId: 'group-1@g.us',
      acceptedAt
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: recoveredService,
      participants: [{ wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }]
    }), 'poll-1', 'round-1', () => new Date('2026-08-10T09:01:00.000Z'));

    expect(recoveredService).toHaveBeenCalledTimes(1);
    expect(recoveredService).toHaveBeenCalledWith(expect.objectContaining({ method: 'reconcilePoll' }));
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      rounds: [{
        status: 'open',
        pollWaMessageId: 'wa-poll-reconciled',
        publicationOutcome: 'accepted',
        publishedAt: acceptedAt,
        closesAt: '2026-08-10T10:00:00.000Z'
      }]
    });
  });

  it('replays an unresolved deterministic send with its original conservative deadline anchor', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const participants = [
      { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
    ];
    const firstService = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      throw new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown');
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: firstService,
      participants
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    const recoveredAt = '2026-08-10T09:00:30.000Z';
    const recoveryService = vi.fn().mockImplementation(async (request: {
      method: string;
      input: unknown;
    }) => request.method === 'reconcilePoll'
      ? { status: 'unknown', providerId: 'whatsmeow' }
      : {
          messageId: 'wa-poll-replayed',
          remoteChatId: 'group-1@g.us',
          acceptedAt: recoveredAt
        });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: recoveryService,
      participants
    }), 'poll-1', 'round-1', () => new Date('2026-08-10T09:00:30.000Z'));

    expect(recoveryService).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: 'publish',
      input: expect.objectContaining({
        idempotencyKey: 'publish-poll-1-round-1',
        notAfter: '2026-08-10T10:00:00.000Z'
      })
    }));
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' }],
      rounds: [{
        status: 'open',
        pollWaMessageId: 'wa-poll-replayed',
        publishedAt: recoveredAt,
        publicationStartedAt: CREATED_AT,
        closesAt: '2026-08-10T10:00:00.000Z'
      }]
    });
  });

  it('reports an unresolved send as unconfirmed when its conservative window expires', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const participants = [
      { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
    ];
    const firstService = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      throw new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown');
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: firstService,
      participants
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    const retryService = vi.fn().mockResolvedValue({
      status: 'unknown',
      providerId: 'whatsmeow'
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: retryService,
      participants
    }), 'poll-1', 'round-1', () => new Date(CLOSES_AT));

    expect(retryService).toHaveBeenCalledTimes(1);
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      poll: { status: 'failed' },
      rounds: [{ status: 'failed', publicationStartedAt: CREATED_AT }]
    });
    expect(getPollDelivery(fixture.db, 'poll-publication-failure:round-1')).toMatchObject({
      kind: 'failure',
      text: 'official.poll-assistant.failure.publicationUnconfirmed'
    });
  });

  it('reports an unresolved absolute-deadline send as unconfirmed at its cutoff', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    const participants = [
      { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
    ];
    const firstService = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      throw new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown');
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: firstService,
      participants
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    const retryService = vi.fn().mockResolvedValue({
      status: 'unknown',
      providerId: 'whatsmeow'
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: retryService,
      participants
    }), 'poll-1', 'round-1', () => new Date(CLOSES_AT));

    expect(retryService).toHaveBeenCalledTimes(1);
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      poll: { status: 'failed' },
      rounds: [{ status: 'failed', publicationStartedAt: CREATED_AT }]
    });
    expect(getPollDelivery(fixture.db, 'poll-publication-failure:round-1')).toMatchObject({
      kind: 'failure',
      text: 'official.poll-assistant.failure.publicationUnconfirmed'
    });
  });

  it('preserves publication-time facts when receipt reconciliation is temporarily unavailable', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const participants = [
      { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
    ];
    const ambiguousService = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      throw new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown');
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: ambiguousService,
      participants
    }), 'poll-1', 'round-1', () => new Date(CREATED_AT));

    const unavailableReconciliation = vi.fn().mockRejectedValue(
      new PluginServiceNotInvokedError('receipt provider is temporarily unavailable')
    );
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: unavailableReconciliation,
      participants: [
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => new Date('2026-08-10T09:00:10.000Z'));

    expect(unavailableReconciliation).toHaveBeenCalledTimes(1);
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' }],
      rounds: [{
        status: 'publish_pending',
        publicationOutcome: 'unknown',
        publicationStartedAt: CREATED_AT
      }]
    });

    const acceptedAt = '2026-08-10T09:00:01.000Z';
    const recoveredService = vi.fn().mockResolvedValue({
      status: 'found',
      providerId: 'whatsmeow',
      messageId: 'wa-poll-original',
      remoteChatId: 'group-1@g.us',
      acceptedAt
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      servicesCall: recoveredService,
      participants: [
        { wid: '333@s.whatsapp.net', displayName: 'Three', isAdmin: false, isSuperAdmin: false }
      ]
    }), 'poll-1', 'round-1', () => new Date('2026-08-10T09:01:00.000Z'));

    expect(recoveredService).toHaveBeenCalledTimes(1);
    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      electorate: [{ voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' }],
      rounds: [{
        status: 'open',
        pollWaMessageId: 'wa-poll-original',
        publishedAt: acceptedAt,
        closesAt: '2026-08-10T10:00:00.000Z'
      }]
    });
  });

  it('gives startup recovery a fresh wake-up generation after a retained job was consumed', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const retainedJobIds = new Set<string>();
    const acceptedJobIds: string[] = [];
    const queueAdd = vi.fn(async (
      _name: string,
      _payload: unknown,
      options: { jobId?: string | undefined }
    ) => {
      if (options.jobId && !retainedJobIds.has(options.jobId)) {
        retainedJobIds.add(options.jobId);
        acceptedJobIds.push(options.jobId);
      }
    });
    const context = runtimeContext(fixture.registry, { queueAdd });
    await enqueuePollPublishJob(context, {
      scopeId: 'scope-1',
      pollId: 'poll-1',
      roundId: 'round-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      attempt: 1
    });

    await recoverPollAssistantJobs(context, new Date('2026-08-10T09:00:30.000Z'));

    expect(acceptedJobIds).toEqual([
      'poll.publish%3Around-1%3A1',
      'poll.publish%3Around-1%3A1%3A2026-08-10T09%3A00%3A30.000Z'
    ]);
  });

  it('continues cleanup recovery after one candidate fails to release its provider receipt', async () => {
    const fixture = await openDatabase(roots, registries);
    const makeFailedPollReadyForCleanup = async (pollId: string, roundId: string): Promise<void> => {
      const definition = pollDefinitionSchema.parse({
        ...tallyOverflowDefinition(),
        id: pollId
      });
      createPoll(fixture.db, {
        ...createInput(definition),
        roundId,
        publishIdempotencyKey: `publish-${pollId}-${roundId}`
      });
      await publishPollRound(runtimeContext(fixture.registry, {
        participants: [
          { wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false },
          { wid: '222@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }
        ]
      }), pollId, roundId, () => new Date(CREATED_AT));
      await deliverPollMessage(runtimeContext(fixture.registry, {
        sendText: vi.fn().mockResolvedValue({ messageId: `wa-failure-${pollId}` })
      }), `poll-publication-failure:${roundId}`, () => new Date('2026-08-10T09:01:00.000Z'));
    };
    await makeFailedPollReadyForCleanup('poll-a', 'round-a');
    await makeFailedPollReadyForCleanup('poll-b', 'round-b');

    const releasePollSendReceipt = vi.fn(async (_chatId: string, idempotencyKey: string) => {
      if (idempotencyKey === 'publish-poll-a-round-a') {
        throw new Error('provider cleanup unavailable for poll A');
      }
      return true;
    });
    const context = runtimeContext(fixture.registry, { releasePollSendReceipt });
    const sweepAt = new Date('2026-12-08T10:02:00.000Z');

    await expect(recoverPollAssistantJobs(context, sweepAt)).resolves.toBe(1);

    expect(releasePollSendReceipt.mock.calls).toEqual([
      ['group-1@g.us', 'publish-poll-a-round-a'],
      ['group-1@g.us', 'publish-poll-b-round-b']
    ]);
    expect(getPollAggregate(fixture.db, 'poll-a')?.poll.ballotsPurgedAt).toBeUndefined();
    expect(getPollAggregate(fixture.db, 'poll-b')?.poll.ballotsPurgedAt).toBe(sweepAt.toISOString());
    expect(context.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ pollId: 'poll-a', reviewDeferred: true }),
      'official.poll-assistant poll cleanup candidate failed'
    );
    expect(context.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'poll-assistant.cleanup.failed',
      targetJson: { pollId: 'poll-a' }
    }));

    await recoverPollAssistantJobs(context, sweepAt);
    expect(releasePollSendReceipt).toHaveBeenCalledTimes(2);
  });

  it('materializes subscribed live votes by stable voter identity', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    publishStoredPoll(fixture.db);
    await handlePollAssistantVote(runtimeContext(fixture.registry), {
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-stable-1',
      groupWid: 'group-1@g.us',
      receivedAt: new Date('2026-08-10T09:30:01.000Z'),
      vote: {
        voterIdentityId: 'identity-1',
        voterWid: '111@s.whatsapp.net',
        pollWaMsgId: 'wa-poll-1',
        sourceWaMsgId: 'live-vote-1',
        selectedOptions: [{ name: '2) Option B', number: 2 }],
        selectedOptionIds: [],
        selectedOptionNames: ['2) Option B'],
        selectedOptionNumbers: [2],
        interactedAt: new Date('2026-08-10T09:30:00.000Z')
      }
    });
    expect(listPollBallots(fixture.db, 'round-1')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        selectedOptionIds: ['option-b'],
        source: { kind: 'transport_event', waMessageId: 'live-vote-1' }
      })
    ]);
  });

  it('uses complete exact-cutoff readback, replaces live ballots, and delivers the immutable result', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    publishStoredPoll(fixture.db);
    const readback = vi.fn().mockResolvedValue({
      pollWaMsgId: 'wa-poll-1',
      coverage: 'complete',
      source: 'whatsmeow-history',
      completeThrough: new Date('2026-08-10T10:30:00.000Z'),
      votes: [{
        pollWaMsgId: 'wa-poll-1',
        sourceWaMsgId: 'vote-1',
        voterWid: '111@s.whatsapp.net',
        selectedOptions: [{ name: '1) Option A', number: 1 }],
        selectedOptionIds: [],
        selectedOptionNames: ['1) Option A'],
        selectedOptionNumbers: [1],
        interactedAt: new Date('2026-08-10T09:30:00.000Z')
      }]
    });
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const translate = vi.fn((key: string) => key);
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      readback,
      config: { timezone: 'Europe/Lisbon', messages: { result: 'Cutoff: {cutoffAt}\n{optionResults}' } },
      locale: 'pt-PT',
      translate
    });

    await finalizePollRound(context, 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(readback).toHaveBeenCalledWith('wa-poll-1', { asOf: new Date(CLOSES_AT) });
    expect(listPollBallots(fixture.db, 'round-1')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        selectedOptionIds: ['option-a'],
        source: expect.objectContaining({ kind: 'transport_readback' }),
        interactedAt: '2026-08-10T09:30:00.000Z'
      })
    ]);
    expect(getPollResult(fixture.db, 'round-1')).toMatchObject({
      responseCount: 1,
      cutoffAt: CLOSES_AT,
      outcome: { status: 'selected', selectedOptionIds: ['option-a'] }
    });
    expect(getPollDelivery(fixture.db, 'poll-result:round-1')).toMatchObject({
      status: 'pending',
      text: expect.stringContaining('Cutoff:')
    });
    expect(getPollDelivery(fixture.db, 'poll-result:round-1')?.text).toContain('11:00:00');
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.deliver' }) }),
      expect.objectContaining({ jobId: 'poll.deliver%3Apoll-result%3Around-1%3A1' })
    );

    await deliverPollMessage(
      runtimeContext(fixture.registry, {
        queueAdd,
        sendText: vi.fn().mockRejectedValue(new Error('acknowledgement lost'))
      }),
      'poll-result:round-1',
      () => new Date('2026-08-10T10:01:30.000Z')
    );
    expect(getPollDelivery(fixture.db, 'poll-result:round-1')).toMatchObject({
      status: 'uncertain',
      attempt: 1
    });
    queueAdd.mockClear();
    await recoverPollAssistantJobs(
      runtimeContext(fixture.registry, { queueAdd }),
      new Date('2026-08-10T10:01:31.000Z')
    );
    expect(getPollDelivery(fixture.db, 'poll-result:round-1')).toMatchObject({
      status: 'pending',
      idempotencyKey: 'poll-assistant:result:poll-1:round-1:v1'
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.deliver' }) }),
      expect.objectContaining({
        jobId: 'poll.deliver%3Apoll-result%3Around-1%3A2'
      })
    );

    const sendText = vi.fn().mockResolvedValue({ messageId: 'wa-result-1' });
    queueAdd.mockClear();
    await deliverPollMessage(
      runtimeContext(fixture.registry, { queueAdd, sendText }),
      'poll-result:round-1',
      () => new Date('2026-08-10T10:02:00.000Z')
    );
    expect(sendText).toHaveBeenCalledWith(
      'group-1@g.us',
      expect.stringContaining('Cutoff:'),
      {
        idempotencyKey: 'poll-assistant:result:poll-1:round-1:v1',
        requiredProviderId: 'whatsmeow'
      }
    );
    expect(getPollDelivery(fixture.db, 'poll-result:round-1')).toMatchObject({
      status: 'sent',
      messageId: 'wa-result-1'
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.cleanup' }) }),
      expect.objectContaining({
        jobId: 'poll.cleanup%3Apoll-1%3A2026-11-08T10%3A02%3A00.000Z'
      })
    );

    queueAdd.mockClear();
    await cleanupPollBallots(
      runtimeContext(fixture.registry, {
        queueAdd,
        config: { ballotRetentionDays: 120 }
      }),
      'poll-1',
      () => new Date('2026-11-08T10:02:00.000Z')
    );
    expect(listPollBallots(fixture.db, 'round-1')).toHaveLength(1);
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.cleanup' }) }),
      expect.objectContaining({
        jobId: 'poll.cleanup%3Apoll-1%3A2026-12-08T10%3A02%3A00.000Z'
      })
    );

    const failedRelease = vi.fn().mockRejectedValue(new Error('provider cleanup unavailable'));
    await expect(cleanupPollBallots(
      runtimeContext(fixture.registry, {
        config: { ballotRetentionDays: 120 },
        releasePollSendReceipt: failedRelease
      }),
      'poll-1',
      () => new Date('2026-12-08T10:02:00.000Z')
    )).rejects.toThrow('provider cleanup unavailable');
    expect(listPollBallots(fixture.db, 'round-1')).toHaveLength(1);

    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    await cleanupPollBallots(
      runtimeContext(fixture.registry, {
        config: { ballotRetentionDays: 120 },
        releasePollSendReceipt
      }),
      'poll-1',
      () => new Date('2026-12-08T10:02:00.000Z')
    );
    expect(releasePollSendReceipt).toHaveBeenCalledWith(
      'group-1@g.us',
      'publish-poll-1-round-1'
    );
    expect(listPollBallots(fixture.db, 'round-1')).toEqual([]);
  });

  it('keeps a committed authoritative readback stable when the voter delivery alias changes', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    publishStoredPoll(fixture.db);
    const readback = vi.fn().mockResolvedValue({
      pollWaMsgId: 'wa-poll-1',
      coverage: 'complete',
      source: 'whatsmeow-history',
      completeThrough: new Date('2026-08-10T10:30:00.000Z'),
      votes: [{
        pollWaMsgId: 'wa-poll-1',
        sourceWaMsgId: 'vote-1',
        voterWid: '111@s.whatsapp.net',
        selectedOptions: [{ name: '1) Option A', number: 1 }],
        selectedOptionIds: [],
        selectedOptionNames: ['1) Option A'],
        selectedOptionNumbers: [1],
        interactedAt: new Date('2026-08-10T09:30:00.000Z')
      }]
    });

    await finalizePollRound(runtimeContext(fixture.registry, {
      readback,
      configFor: vi.fn().mockRejectedValue(new Error('crash after readback commit'))
    }), 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(getPollResult(fixture.db, 'round-1')).toBeUndefined();
    expect(listPollBallots(fixture.db, 'round-1')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        voterWid: '111@s.whatsapp.net'
      })
    ]);

    await finalizePollRound(runtimeContext(fixture.registry, {
      readback,
      identityOneDeliveryWid: '111@lid'
    }), 'poll-1', 'round-1', () => new Date('2026-08-10T10:01:06.000Z'));

    expect(getPollResult(fixture.db, 'round-1')).toMatchObject({
      responseCount: 1,
      outcome: { status: 'selected', selectedOptionIds: ['option-a'] }
    });
    expect(listPollBallots(fixture.db, 'round-1')).toEqual([
      expect.objectContaining({
        voterIdentityId: 'identity-1',
        voterWid: '111@s.whatsapp.net'
      })
    ]);
  });

  it('fails closed and reschedules when historical coverage is incomplete', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    publishStoredPoll(fixture.db);
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      readback: vi.fn().mockResolvedValue({
        pollWaMsgId: 'wa-poll-1',
        coverage: 'incomplete',
        source: 'unsupported-provider',
        votes: [],
        reason: 'historical readback unavailable'
      })
    });

    await finalizePollRound(context, 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(getPollResult(fixture.db, 'round-1')).toBeUndefined();
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      status: 'open',
      finalizationAttempt: 1,
      finalizationNextAttemptAt: '2026-08-10T10:01:05.000Z'
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.finalize' }) }),
      expect.objectContaining({
        jobId: 'poll.finalize%3Around-1%3A2%3A2026-08-10T10%3A01%3A05.000Z'
      })
    );
  });

  it('rejects nominally complete historical coverage without a receipt frontier', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    publishStoredPoll(fixture.db);
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    await finalizePollRound(runtimeContext(fixture.registry, {
      queueAdd,
      readback: vi.fn().mockResolvedValue({
        pollWaMsgId: 'wa-poll-1',
        coverage: 'complete',
        source: 'unsupported-provider',
        votes: []
      })
    }), 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(getPollResult(fixture.db, 'round-1')).toBeUndefined();
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      status: 'open',
      finalizationAttempt: 1
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.finalize' }) }),
      expect.any(Object)
    );
  });
});

describe('official.poll-assistant source survey lifecycle service', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('accepts only named non-decision group surveys', () => {
    expect(pollAssistantSourceSurveyDefinitionSchema.safeParse(sourceSurveyDefinition()).success)
      .toBe(true);
    expect(pollAssistantSourceSurveyDefinitionSchema.safeParse({
      ...decideDefinition(),
      id: 'source-decision'
    }).success).toBe(false);
    expect(pollAssistantSourceSurveyDefinitionSchema.safeParse({
      ...sourceSurveyDefinition(),
      ballotDelivery: 'private',
      voterDisclosure: 'hidden'
    }).success).toBe(false);
  });

  it('publishes exact source content and returns one immutable named ballot snapshot without generic copy', async () => {
    const fixture = await openDatabase(roots, registries);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const serviceContext = {
      ...runtimeContext(fixture.registry, { queueAdd }),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ timezone: 'Europe/Lisbon' })
    };
    const lifecycle = registerPollAssistantServices(serviceContext as never)[1]!;
    const ensure = lifecycle.methods.find((method) => method.name === 'ensurePoll')!;
    const inspect = lifecycle.methods.find((method) => method.name === 'inspectPoll')!;
    const call = lifecycleCall();
    const input = lifecycleEnsureInput();

    const created = await ensure.handler(input, call as never) as {
      pollId: string;
      roundId: string;
    };
    expect(created).toMatchObject({
      kind: 'created',
      presentationOwner: 'source_plugin',
      question: 'Are you joining?',
      options: [
        { id: 'going', label: 'Going', ordinal: 1 },
        { id: 'not-going', label: 'Not going', ordinal: 2 }
      ]
    });
    expect(fixture.db.all<{ wire_label: string }>(
      'SELECT wire_label FROM poll_options WHERE poll_id = ? ORDER BY ordinal',
      created.pollId
    )).toEqual([{ wire_label: 'Going' }, { wire_label: 'Not going' }]);
    expect(getPollAggregate(fixture.db, created.pollId)).toMatchObject({
      poll: { sourceLifecycleKind: 'survey', presentationOwner: 'source_plugin' },
      rounds: [{ announcementsRequired: false }]
    });

    await expect(ensure.handler(input, call as never)).resolves.toMatchObject({ kind: 'existing' });
    await expect(ensure.handler({
      ...input,
      definition: { ...input.definition, question: 'Changed question' }
    }, call as never)).rejects.toThrow(/different canonical survey input/i);
    expect(inspect.handler({
      groupWid: input.groupWid,
      sourceIdempotencyKey: input.sourceIdempotencyKey
    }, { ...call, callerPluginId: 'official.other-plugin' } as never)).toEqual({
      kind: 'unavailable',
      reason: 'not_found'
    });

    const servicesCall = vi.fn().mockImplementation(async (request: {
      method: string;
      input: { question?: string; options?: string[] };
    }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      expect(request.input).toMatchObject({
        question: 'Are you joining?',
        options: ['Going', 'Not going']
      });
      return {
        messageId: 'wa-source-survey-1',
        remoteChatId: 'group-1@g.us',
        acceptedAt: CREATED_AT
      };
    });
    await publishPollRound(runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall,
      participants: [{
        wid: '111@s.whatsapp.net',
        displayName: 'One',
        isAdmin: false,
        isSuperAdmin: false
      }]
    }), created.pollId, created.roundId, () => new Date(CREATED_AT));

    await finalizePollRound(runtimeContext(fixture.registry, {
      queueAdd,
      readback: vi.fn().mockResolvedValue({
        pollWaMsgId: 'wa-source-survey-1',
        coverage: 'complete',
        source: 'whatsmeow-history',
        completeThrough: new Date('2026-08-10T10:00:01.000Z'),
        votes: [{
          pollWaMsgId: 'wa-source-survey-1',
          sourceWaMsgId: 'vote-source-1',
          voterWid: '111@s.whatsapp.net',
          selectedOptions: [{ name: '1) Going', number: 1 }],
          selectedOptionIds: [],
          selectedOptionNames: ['1) Going'],
          selectedOptionNumbers: [1],
          interactedAt: new Date('2026-08-10T09:30:00.000Z'),
          receivedAt: new Date('2026-08-10T09:30:01.000Z')
        }]
      })
    }), created.pollId, created.roundId, () => FINALIZED_AT);

    expect(getPollDelivery(fixture.db, `poll-result:${created.roundId}`)).toBeUndefined();
    expect(getPollDelivery(fixture.db, `poll-announcement:${created.roundId}:published`)).toBeUndefined();
    const storedSnapshot = getPollLifecycleSnapshot(fixture.db, created.roundId);
    expect(storedSnapshot).toMatchObject({
      snapshot: {
        sourcePluginId: 'official.community-events',
        sourceIdempotencyKey: 'event:evt-1:attendance:1',
        pollId: created.pollId,
        roundId: created.roundId,
        pollWaMessageId: 'wa-source-survey-1',
        cutoffAt: CLOSES_AT,
        ballots: [{
          voterIdentityId: 'identity-1',
          voterWid: '111@s.whatsapp.net',
          selectedOptionIds: ['going'],
          sourceWaMessageId: 'vote-source-1',
          interactedAt: '2026-08-10T09:30:00.000Z',
          receivedAt: '2026-08-10T09:30:01.000Z'
        }]
      },
      snapshotSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(inspect.handler({
      groupWid: input.groupWid,
      sourceIdempotencyKey: input.sourceIdempotencyKey
    }, call as never)).toMatchObject({
      kind: 'found',
      pollStatus: 'resolved',
      roundStatus: 'finalized',
      snapshotSha256: storedSnapshot!.snapshotSha256,
      snapshot: storedSnapshot!.snapshot
    });
  });

  it('retries source finalization when receipt evidence is missing', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, {
      ...createInput(sourceSurveyDefinition('poll-1')),
      source: {
        pluginId: 'official.community-events',
        idempotencyKey: 'event:evt-1:attendance:1',
        requestSha256: 'b'.repeat(64)
      },
      sourceLifecycleKind: 'survey',
      presentationOwner: 'source_plugin',
      exactOptionLabels: true,
      automationPolicy: {
        timezone: 'UTC',
        workingHours: {
          enabled: true,
          windows: [{ days: [0], start: '00:00', end: '23:59' }]
        },
        bypassWorkingHours: true
      }
    });
    publishStoredPoll(fixture.db, [{
      voterIdentityId: 'identity-1',
      voterWid: '111@s.whatsapp.net'
    }]);
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    await finalizePollRound(runtimeContext(fixture.registry, {
      queueAdd,
      readback: vi.fn().mockResolvedValue({
        pollWaMsgId: 'wa-poll-1',
        coverage: 'complete',
        source: 'legacy-readback-without-receipt',
        completeThrough: new Date('2026-08-10T10:00:01.000Z'),
        votes: [{
          ...readbackVote('vote-source-1', '111@s.whatsapp.net', '1) Going', 1),
          pollWaMsgId: 'wa-poll-1'
        }]
      })
    }), 'poll-1', 'round-1', () => FINALIZED_AT);

    expect(getPollResult(fixture.db, 'round-1')).toBeUndefined();
    expect(getPollLifecycleSnapshot(fixture.db, 'round-1')).toBeUndefined();
    expect(getPollAggregate(fixture.db, 'poll-1')?.rounds[0]).toMatchObject({
      status: 'open',
      finalizationAttempt: 1
    });
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.finalize' }) }),
      expect.any(Object)
    );
  });

  it('suppresses the generic failure delivery for source-owned presentation', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, {
      ...createInput(sourceSurveyDefinition('poll-1')),
      source: {
        pluginId: 'official.community-events',
        idempotencyKey: 'event:evt-1:attendance:1',
        requestSha256: 'c'.repeat(64)
      },
      sourceLifecycleKind: 'survey',
      presentationOwner: 'source_plugin',
      exactOptionLabels: true,
      automationPolicy: {
        timezone: 'UTC',
        workingHours: {
          enabled: true,
          windows: [{ days: [0], start: '00:00', end: '23:59' }]
        },
        bypassWorkingHours: true
      }
    });
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    await publishPollRound(runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall: vi.fn(),
      participants: [{ wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }]
    }), 'poll-1', 'round-1', () => new Date('2026-08-10T10:00:01.000Z'));

    expect(getPollAggregate(fixture.db, 'poll-1')).toMatchObject({
      poll: { status: 'failed' },
      rounds: [{ status: 'failed' }]
    });
    expect(getPollDelivery(fixture.db, 'poll-publication-failure:round-1')).toBeUndefined();
    expect(queueAdd).not.toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({ payload: expect.objectContaining({ jobName: 'poll.deliver' }) }),
      expect.any(Object)
    );
  });

  it.each([undefined, '2026-08-10T09:25:00.000Z'])('authorizes finalize and cancel, preserving an optional durable cutoff (%s)', async (cutoffAt) => {
    const fixture = await openDatabase(roots, registries);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(CREATED_AT));
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const serviceContext = {
      ...runtimeContext(fixture.registry, { queueAdd }),
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ timezone: 'UTC' })
    };
    const lifecycle = registerPollAssistantServices(serviceContext as never)[1]!;
    const ensure = lifecycle.methods.find((method) => method.name === 'ensurePoll')!;
    const finalize = lifecycle.methods.find((method) => method.name === 'finalizePoll')!;
    const cancel = lifecycle.methods.find((method) => method.name === 'cancelPoll')!;
    const call = lifecycleCall();
    const input = lifecycleEnsureInput();
    const created = await ensure.handler(input, call as never) as { pollId: string; roundId: string };
    await publishPollRound(runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall: vi.fn().mockImplementation(async (request: { method: string }) =>
        request.method === 'reconcilePoll'
          ? { status: 'absent', providerId: 'whatsmeow' }
          : {
              messageId: 'wa-source-survey-1',
              remoteChatId: 'group-1@g.us',
              acceptedAt: CREATED_AT
            }),
      participants: [{ wid: '111@s.whatsapp.net', isAdmin: false, isSuperAdmin: false }]
    }), created.pollId, created.roundId, () => new Date(CREATED_AT));
    vi.setSystemTime(new Date('2026-08-10T09:30:00.000Z'));
    const finalizeInput = {
      groupWid: input.groupWid,
      sourceIdempotencyKey: input.sourceIdempotencyKey,
      finalizationIdempotencyKey: 'event:evt-1:attendance:1:finalize',
      ...(cutoffAt ? { cutoffAt } : {})
    };
    await expect(finalize.handler(
      finalizeInput,
      { ...call, callerPluginId: 'official.other-plugin' } as never
    )).rejects.toThrow(/no owned/i);
    await expect(finalize.handler(finalizeInput, call as never)).resolves.toMatchObject({
      kind: 'queued',
      closesAt: cutoffAt ?? '2026-08-10T09:30:00.000Z'
    });
    await expect(finalize.handler(finalizeInput, call as never)).resolves.toMatchObject({
      kind: 'existing'
    });
    await expect(finalize.handler({
      ...finalizeInput,
      finalizationIdempotencyKey: 'different-finalize-key'
    }, call as never)).rejects.toThrow(/already bound to different input/i);

    const secondInput = {
      ...lifecycleEnsureInput(),
      sourceIdempotencyKey: 'event:evt-2:attendance:1',
      definition: sourceSurveyDefinition('poll-source-survey-2')
    };
    const second = await ensure.handler(secondInput, call as never) as { pollId: string };
    const cancelInput = {
      groupWid: secondInput.groupWid,
      sourceIdempotencyKey: secondInput.sourceIdempotencyKey,
      cancellationIdempotencyKey: 'event:evt-2:attendance:1:cancel'
    };
    await expect(cancel.handler(
      cancelInput,
      { ...call, callerPluginId: 'official.other-plugin' } as never
    )).rejects.toThrow(/no owned/i);
    await expect(cancel.handler(cancelInput, call as never)).resolves.toMatchObject({
      kind: 'cancelled',
      pollStatus: 'cancelled'
    });
    expect(getPollDelivery(
      fixture.db,
      `poll-assistant:lifecycle:cancel:${second.pollId}`
    )).toBeUndefined();
    await expect(cancel.handler(cancelInput, call as never)).resolves.toMatchObject({ kind: 'existing' });
    await expect(cancel.handler({
      ...cancelInput,
      cancellationIdempotencyKey: 'different-cancel-key'
    }, call as never)).rejects.toThrow(/already bound to different input/i);
  });
});

function runtimeContext(
  registry: PluginDatabaseRegistry,
  options: {
    queueAdd?: ReturnType<typeof vi.fn> | undefined;
    queueGetJob?: ReturnType<typeof vi.fn> | undefined;
    queueRemove?: ReturnType<typeof vi.fn> | undefined;
    servicesCall?: ReturnType<typeof vi.fn> | undefined;
    readback?: ReturnType<typeof vi.fn> | undefined;
    sendText?: ReturnType<typeof vi.fn> | undefined;
    releasePollSendReceipt?: ReturnType<typeof vi.fn> | undefined;
    configFor?: ReturnType<typeof vi.fn> | undefined;
    config?: Record<string, unknown> | undefined;
    locale?: string | undefined;
    translate?: ((key: string, params?: Record<string, unknown>) => string) | undefined;
    participants?: Array<{ wid: string; displayName?: string; isAdmin: boolean; isSuperAdmin: boolean }>;
    snapshotObservedAt?: Date | undefined;
    identityOneDeliveryWid?: string | undefined;
    auditRecord?: ReturnType<typeof vi.fn> | undefined;
  } = {}
): PluginRuntimeContext {
  const queueAdd = options.queueAdd ?? vi.fn().mockResolvedValue(undefined);
  const queue = { add: queueAdd, getJob: options.queueGetJob ?? vi.fn().mockResolvedValue(undefined), remove: options.queueRemove ?? vi.fn().mockResolvedValue(0) };
  const identity = (wid: string) => {
    const id = wid.startsWith('bot')
      ? 'identity-bot'
      : wid.startsWith('111')
        ? 'identity-1'
        : wid.startsWith('222')
          ? 'identity-2'
          : wid.startsWith('333')
            ? 'identity-3'
            : 'identity-4';
    const canonicalWid = id === 'identity-bot'
      ? 'bot@s.whatsapp.net'
      : id === 'identity-1'
        ? '111@s.whatsapp.net'
        : id === 'identity-2'
          ? '222@s.whatsapp.net'
          : id === 'identity-3'
            ? '333@s.whatsapp.net'
            : '444@s.whatsapp.net';
    const deliveryChatId = id === 'identity-1'
      ? options.identityOneDeliveryWid ?? canonicalWid
      : canonicalWid;
    return {
      identityId: id,
      originalWid: wid,
      deliveryChatId,
      canonicalWid,
      mentionWid: canonicalWid,
      addressBookWid: canonicalWid,
      phoneWids: [canonicalWid],
      lidWids: wid.endsWith('@lid') ? [wid] : [],
      aliases: wid === canonicalWid ? [wid] : [canonicalWid, wid],
      dedupeKey: id
    };
  };
  return {
    pluginId: POLL_ASSISTANT_PLUGIN_ID,
    databases: registry,
    queue,
    enqueuePluginJob: (input: import('../../../../packages/plugin-sdk/src/jobs').PluginJobInput) => enqueuePluginJob(queue as never, { ...input, pluginId: POLL_ASSISTANT_PLUGIN_ID }),
    services: { call: options.servicesCall ?? vi.fn() },
    getCurrentBotWid: vi.fn().mockResolvedValue('bot@s.whatsapp.net'),
    getGroupParticipants: vi.fn().mockResolvedValue(options.participants ?? []),
    getAuthoritativeGroupParticipantSnapshot: vi.fn().mockResolvedValue({
      participants: options.participants ?? [],
      providerId: 'whatsmeow',
      observedAt: options.snapshotObservedAt ?? new Date(CREATED_AT),
      botWid: 'bot@s.whatsapp.net'
    }),
    resolveIdentityAddress: vi.fn(async (wid: string) => identity(wid)),
    pollVoteReadbackFor: options.readback,
    releasePollSendReceipt: options.releasePollSendReceipt ?? vi.fn().mockResolvedValue(true),
    // Current publications confirm their introduction before crossing the poll provider boundary.
    sendText: options.sendText ?? vi.fn().mockResolvedValue({ messageId: 'wa-introduction-1' }),
    configFor: options.configFor ?? vi.fn().mockResolvedValue(options.config ?? {}),
    i18n: {
      translatorForScope: vi.fn().mockResolvedValue(options.translate ?? ((key: string) => key)),
      resolveScopeLocale: vi.fn().mockResolvedValue({ locale: options.locale ?? 'en', languagePackScopes: [] })
    },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    audit: { record: options.auditRecord ?? vi.fn().mockResolvedValue(undefined) }
  } as unknown as PluginRuntimeContext;
}

function successfulPublicationService(acceptedAt = CREATED_AT) {
  return vi.fn().mockImplementation(async (request: { method: string }) => request.method === 'reconcilePoll'
    ? { status: 'absent', providerId: 'whatsmeow' }
    : {
        messageId: 'wa-poll-1',
        remoteChatId: 'group-1@g.us',
        acceptedAt
      });
}

function decideDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    schemaVersion: 1,
    id: 'poll-1',
    question: 'Which option?',
    purpose: 'decide',
    options: [
      { id: 'option-a', label: 'Option A', ordinal: 1 },
      { id: 'option-b', label: 'Option B', ordinal: 2 }
    ],
    closing: { kind: 'deadline', deadline: { mode: 'at', closesAt: CLOSES_AT } },
    quorum: { kind: 'none' },
    electorate: { kind: 'members_at_publication' },
    rule: { kind: 'plurality' },
    tiePolicy: { kind: 'no_decision' }
  });
}

function relativeDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    ...decideDefinition(),
    closing: { kind: 'deadline', deadline: { mode: 'after_publish', durationMinutes: 60 } }
  });
}

function firstResponseDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    ...decideDefinition(),
    closing: {
      kind: 'deadline',
      deadline: {
        mode: 'after_first_non_creator_response',
        durationMinutes: 60,
        activationTimeoutMinutes: 120
      }
    }
  });
}

function privateDefinition(voterDisclosure: 'named' | 'hidden'): PollDefinition {
  return pollDefinitionSchema.parse({
    ...decideDefinition(),
    electorate: { kind: 'group_members_until_cutoff' },
    ballotDelivery: 'private',
    voterDisclosure
  });
}

function randomDrawDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    ...decideDefinition(),
    tiePolicy: { kind: 'random_draw' }
  });
}

function readbackVote(
  sourceWaMsgId: string,
  voterWid: string,
  optionName: string,
  optionNumber: number
) {
  return {
    pollWaMsgId: 'wa-poll-1',
    sourceWaMsgId,
    voterWid,
    selectedOptions: [{ name: optionName, number: optionNumber }],
    selectedOptionIds: [],
    selectedOptionNames: [optionName],
    selectedOptionNumbers: [optionNumber],
    interactedAt: new Date('2026-08-10T09:30:00.000Z')
  };
}

function tallyOverflowDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    schemaVersion: 1,
    id: 'poll-1',
    question: 'How many items?',
    purpose: 'count',
    options: [
      { id: 'one', label: 'One', ordinal: 1, numericValue: 1 },
      { id: 'maximum', label: 'Maximum', ordinal: 2, numericValue: Number.MAX_SAFE_INTEGER }
    ],
    closing: { kind: 'deadline', deadline: { mode: 'at', closesAt: CLOSES_AT } },
    quorum: { kind: 'none' },
    electorate: { kind: 'members_at_publication' },
    rule: { kind: 'sum', unit: 'items' }
  });
}

function sourceSurveyDefinition(id = 'poll-source-survey') {
  return pollAssistantSourceSurveyDefinitionSchema.parse({
    schemaVersion: 1,
    id,
    question: 'Are you joining?',
    purpose: 'measure',
    options: [
      { id: 'going', label: 'Going', ordinal: 1 },
      { id: 'not-going', label: 'Not going', ordinal: 2 }
    ],
    closing: { kind: 'deadline', deadline: { mode: 'at', closesAt: CLOSES_AT } },
    quorum: { kind: 'none' },
    electorate: { kind: 'members_at_publication' },
    ballotDelivery: 'group',
    voterDisclosure: 'named',
    rule: { kind: 'distribution', allowMultipleAnswers: false }
  });
}

function lifecycleEnsureInput() {
  return {
    groupWid: 'group-1@g.us',
    sourceIdempotencyKey: 'event:evt-1:attendance:1',
    definition: sourceSurveyDefinition(),
    presentationOwner: 'source_plugin' as const
  };
}

function lifecycleCall() {
  return {
    scopeId: 'scope-1',
    callerPluginId: 'official.community-events',
    actorIdentityId: 'identity-creator',
    actorWid: 'creator@s.whatsapp.net',
    groupId: 'group-stable-1',
    groupWid: 'group-1@g.us'
  };
}

function createInput(definition: PollDefinition) {
  return {
    definition,
    scopeId: 'scope-1',
    chatId: 'group-1@g.us',
    groupId: 'group-stable-1',
    creatorIdentityId: 'identity-creator',
    creatorWid: 'creator@s.whatsapp.net',
    creatorLabel: 'Creator',
    roundId: 'round-1',
    publishIdempotencyKey: 'publish-poll-1-round-1',
    maxActivePollsPerChat: 20,
    createdAt: CREATED_AT
  };
}

function automatedFirstResponseInput() {
  return {
    ...createInput(firstResponseDefinition()),
    source: {
      pluginId: 'official.community-events',
      idempotencyKey: 'event-round-1',
      requestSha256: 'a'.repeat(64)
    },
    automationPolicy: {
      timezone: 'Europe/Lisbon',
      workingHours: {
        enabled: true,
        windows: [{ days: [1], start: '09:00', end: '11:00' }]
      },
      bypassWorkingHours: false
    }
  };
}

function electorate(): PollElector[] {
  return [
    { voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' },
    { voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net' }
  ];
}

function publishStoredPoll(db: PluginDatabase, electors = electorate()): void {
  const claimToken = 'publication-claim';
  expect(claimPollRoundPublication(db, {
    roundId: 'round-1',
    claimToken,
    now: CREATED_AT,
    leaseExpiresAt: '2026-08-10T09:05:00.000Z'
  })).toBeDefined();
  capturePollElectorate(db, {
    roundId: 'round-1',
    claimToken,
    electorate: electors,
    capturedAt: CREATED_AT
  });
  startPollRoundPublicationAttempt(db, {
    roundId: 'round-1',
    claimToken,
    startedAt: CREATED_AT
  });
  expect(markPollRoundPublished(db, {
    roundId: 'round-1',
    claimToken,
    pollWaMessageId: 'wa-poll-1',
    acceptedAt: CREATED_AT
  })).toBe(true);
}

function lifecycleBallot(
  voterIdentityId: string,
  selectedOptionIds: string[],
  sourceWaMessageId: string,
  interactedAt: string
) {
  return pollBallotSchema.parse({
    roundId: 'round-1',
    voterIdentityId,
    voterWid: `${voterIdentityId.replace('identity-', '')}@s.whatsapp.net`,
    selectedOptionIds,
    source: { kind: 'transport_event', waMessageId: sourceWaMessageId },
    interactedAt
  });
}

function defaultPollTranslator(key: string, params: Record<string, unknown> = {}): string {
  const template = pollAssistantManifest.defaultMessages?.[key] ?? key;
  return template.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (token, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : token);
}

async function openDatabase(
  roots: string[],
  registries: PluginDatabaseRegistry[]
): Promise<{ db: PluginDatabase; registry: PluginDatabaseRegistry }> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'poll-assistant-lifecycle-'));
  roots.push(rootDir);
  const options = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: POLL_ASSISTANT_PLUGIN_ID,
    declarations: pollAssistantDatabases
  };
  await migratePluginDatabases({
    ...options,
    packageDir: path.resolve('.cache/official-plugin-tests/poll-assistant/src')
  });
  const registry = createPluginDatabaseRegistry(options);
  registries.push(registry);
  return { db: pollsDatabase(registry), registry };
}
