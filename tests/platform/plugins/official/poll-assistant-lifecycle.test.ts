import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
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
import { deliverPollMessage } from '../../../../src/plugins/official/poll-assistant/delivery';
import {
  pollDefinitionSchema,
  type PollDefinition,
  type PollElector
} from '../../../../src/plugins/official/poll-assistant/domain';
import { finalizePollRound } from '../../../../src/plugins/official/poll-assistant/finalization';
import { handlePollAssistantVote } from '../../../../src/plugins/official/poll-assistant/hooks';
import { publishPollRound } from '../../../../src/plugins/official/poll-assistant/publication';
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
  pollsDatabase
} from '../../../../src/plugins/official/poll-assistant/store';

const CREATED_AT = '2026-08-10T09:00:00.000Z';
const CLOSES_AT = '2026-08-10T10:00:00.000Z';
const FINALIZED_AT = new Date('2026-08-10T10:01:00.000Z');

describe('official.poll-assistant ballot mapping and lifecycle', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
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

  it('freezes a stable non-bot electorate before publishing the exact wire snapshot', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(relativeDefinition()));
    const servicesCall = vi.fn().mockResolvedValue({ messageId: 'wa-poll-1' });
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const context = runtimeContext(fixture.registry, {
      queueAdd,
      servicesCall,
      participants: [
        { wid: 'bot@s.whatsapp.net', displayName: 'Bot', isAdmin: true, isSuperAdmin: false },
        { wid: '222@s.whatsapp.net', displayName: 'Two', isAdmin: false, isSuperAdmin: false },
        { wid: '111@s.whatsapp.net', displayName: 'One', isAdmin: false, isSuperAdmin: false }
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
    const context = runtimeContext(fixture.registry, { queueAdd, readback });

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
      expect.objectContaining({ jobId: expect.stringContaining('poll.deliver') })
    );

    const sendText = vi.fn().mockResolvedValue({ messageId: 'wa-result-1' });
    await deliverPollMessage(
      runtimeContext(fixture.registry, { queueAdd, sendText }),
      'poll-result:round-1',
      () => new Date('2026-08-10T10:02:00.000Z')
    );
    expect(sendText).toHaveBeenCalledWith(
      'group-1@g.us',
      expect.stringContaining('official.poll-assistant.result.summary'),
      { idempotencyKey: 'poll-assistant:result:poll-1:round-1:v1' }
    );
    expect(getPollDelivery(fixture.db, 'poll-result:round-1')).toMatchObject({
      status: 'sent',
      messageId: 'wa-result-1'
    });
  });

  it('fails closed and reschedules when historical coverage is incomplete', async () => {
    const fixture = await openDatabase(roots, registries);
    createPoll(fixture.db, createInput(decideDefinition()));
    publishStoredPoll(fixture.db);
    const context = runtimeContext(fixture.registry, {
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
  });
});

function runtimeContext(
  registry: PluginDatabaseRegistry,
  options: {
    queueAdd?: ReturnType<typeof vi.fn> | undefined;
    servicesCall?: ReturnType<typeof vi.fn> | undefined;
    readback?: ReturnType<typeof vi.fn> | undefined;
    sendText?: ReturnType<typeof vi.fn> | undefined;
    participants?: Array<{ wid: string; displayName?: string; isAdmin: boolean; isSuperAdmin: boolean }>;
  } = {}
): PluginRuntimeContext {
  const queueAdd = options.queueAdd ?? vi.fn().mockResolvedValue(undefined);
  const identity = (wid: string) => {
    const id = wid.startsWith('bot') ? 'identity-bot' : wid.startsWith('111') ? 'identity-1' : 'identity-2';
    return {
      identityId: id,
      originalWid: wid,
      deliveryChatId: wid,
      canonicalWid: wid,
      mentionWid: wid,
      addressBookWid: wid,
      phoneWids: [wid],
      lidWids: [],
      aliases: [wid],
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
    resolveIdentityAddress: vi.fn(async (wid: string) => identity(wid)),
    pollVoteReadbackFor: options.readback,
    sendText: options.sendText,
    configFor: vi.fn().mockResolvedValue({}),
    i18n: {
      translatorForScope: vi.fn().mockResolvedValue((key: string) => key)
    },
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    audit: { record: vi.fn().mockResolvedValue(undefined) }
  } as unknown as PluginRuntimeContext;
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
  expect(markPollRoundPublished(db, {
    roundId: 'round-1',
    claimToken,
    pollWaMessageId: 'wa-poll-1',
    publishedAt: CREATED_AT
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
