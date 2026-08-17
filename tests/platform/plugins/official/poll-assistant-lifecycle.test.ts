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
import { mapPluginPollVoteToBallot } from '../../../../src/plugins/official/poll-assistant/ballotMapping';
import {
  POLL_ASSISTANT_PLUGIN_ID,
  pollAssistantDatabases
} from '../../../../src/plugins/official/poll-assistant/database';
import {
  cleanupPollBallots,
  deliverPollMessage
} from '../../../../src/plugins/official/poll-assistant/delivery';
import {
  pollDefinitionSchema,
  type PollDefinition,
  type PollElector
} from '../../../../src/plugins/official/poll-assistant/domain';
import { finalizePollRound } from '../../../../src/plugins/official/poll-assistant/finalization';
import { handlePollAssistantVote } from '../../../../src/plugins/official/poll-assistant/hooks';
import {
  enqueuePollFinalizeJob,
  enqueuePollPublishJob
} from '../../../../src/plugins/official/poll-assistant/jobs';
import { publishPollRound } from '../../../../src/plugins/official/poll-assistant/publication';
import { pollAssistantManifest } from '../../../../src/plugins/official/poll-assistant/manifest';
import { recoverPollAssistantJobs } from '../../../../src/plugins/official/poll-assistant/recovery';
import {
  capturePollElectorate,
  claimPollRoundPublication,
  createPoll,
  getPollAggregate,
  getPollDelivery,
  getPollResult,
  listPollBallots,
  markPollRoundPublished,
  pollsDatabase,
  startPollRoundPublicationAttempt
} from '../../../../src/plugins/official/poll-assistant/store';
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
    serviceRegistry.register({ manifest: pollAssistantManifest }, undefined);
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
    expect(acceptedJobIds).toEqual([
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
      config: { timezone: 'Europe/Lisbon' },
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
      text: expect.stringContaining('official.poll-assistant.result.summary')
    });
    expect(translate).toHaveBeenCalledWith(
      'official.poll-assistant.result.summary',
      expect.objectContaining({ cutoffAt: expect.stringMatching(/11:00/) })
    );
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
        jobId: 'poll.deliver%3Apoll-result%3Around-1%3A2%3A2026-08-10T10%3A01%3A31.000Z'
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
      expect.stringContaining('official.poll-assistant.result.summary'),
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

function runtimeContext(
  registry: PluginDatabaseRegistry,
  options: {
    queueAdd?: ReturnType<typeof vi.fn> | undefined;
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
  } = {}
): PluginRuntimeContext {
  const queueAdd = options.queueAdd ?? vi.fn().mockResolvedValue(undefined);
  const identity = (wid: string) => {
    const id = wid.startsWith('bot') ? 'identity-bot' : wid.startsWith('111') ? 'identity-1' : 'identity-2';
    const canonicalWid = id === 'identity-bot'
      ? 'bot@s.whatsapp.net'
      : id === 'identity-1'
        ? '111@s.whatsapp.net'
        : '222@s.whatsapp.net';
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
    queue: { add: queueAdd },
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
    sendText: options.sendText,
    configFor: options.configFor ?? vi.fn().mockResolvedValue(options.config ?? {}),
    i18n: {
      translatorForScope: vi.fn().mockResolvedValue(options.translate ?? ((key: string) => key)),
      resolveScopeLocale: vi.fn().mockResolvedValue({ locale: options.locale ?? 'en' })
    },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    audit: { record: vi.fn().mockResolvedValue(undefined) }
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

function tallyOverflowDefinition(): PollDefinition {
  return pollDefinitionSchema.parse({
    schemaVersion: 1,
    id: 'poll-1',
    question: 'How many items?',
    purpose: 'count',
    options: [
      { id: 'zero', label: 'None', ordinal: 1, numericValue: 0 },
      { id: 'maximum', label: 'Maximum', ordinal: 2, numericValue: Number.MAX_SAFE_INTEGER }
    ],
    closing: { kind: 'deadline', deadline: { mode: 'at', closesAt: CLOSES_AT } },
    quorum: { kind: 'none' },
    electorate: { kind: 'members_at_publication' },
    rule: { kind: 'sum', unit: 'items' }
  });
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

function electorate(): PollElector[] {
  return [
    { voterIdentityId: 'identity-1', voterWid: '111@s.whatsapp.net' },
    { voterIdentityId: 'identity-2', voterWid: '222@s.whatsapp.net' }
  ];
}

function publishStoredPoll(db: PluginDatabase): void {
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
    electorate: electorate(),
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
    packageDir: path.resolve('src/plugins/official/poll-assistant')
  });
  const registry = createPluginDatabaseRegistry(options);
  registries.push(registry);
  return { db: pollsDatabase(registry), registry };
}
