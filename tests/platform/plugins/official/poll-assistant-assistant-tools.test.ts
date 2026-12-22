import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginJobInput } from '../../../../packages/plugin-sdk/src/jobs';
import { enqueuePluginJob } from '../../../../src/platform/jobs/queue';
import type { AssistantTool, AssistantToolContext } from '../../../../.cache/official-plugin-tests/poll-assistant/node_modules/@wabs/plugin-sdk/dist/assistant-tools';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../fixtures/historicalDatabase';
import { pollAssistantPlugin } from '../../../../.cache/official-plugin-tests/poll-assistant/src';
import {
  POLL_ASSISTANT_PLUGIN_ID,
  pollAssistantDatabases
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/database';
import { pollBallotSchema, pollDefinitionSchema } from '../../../../.cache/official-plugin-tests/poll-assistant/src/domain';
import {
  capturePollElectorate,
  claimPollRoundPublication,
  createPoll,
  getPollAggregate,
  markPollRoundPublished,
  pollsDatabase,
  recordPollVoteEvent,
  startPollRoundPublicationAttempt
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/store';
import { testMessageActor } from '../../../identityAddressTestDouble';

const CREATED_AT = '2026-08-14T09:00:00.000Z';

describe('official.poll-assistant assistant tools', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('lists group polls, exposes configured provisional aggregates, and confirms an authorized close', async () => {
    const registry = await openRegistry(roots, registries);
    const db = pollsDatabase(registry);
    createPoll(db, {
      definition: pollDefinitionSchema.parse({
        schemaVersion: 1,
        id: 'poll-1',
        question: 'Where should we eat?',
        purpose: 'decide',
        options: [
          { id: 'option-a', label: 'Market', ordinal: 1 },
          { id: 'option-b', label: 'Beach', ordinal: 2 }
        ],
        rule: { kind: 'plurality' },
        closing: { kind: 'manual' },
        quorum: { kind: 'none' },
        tiePolicy: { kind: 'authorized_choice' },
        electorate: { kind: 'members_at_publication' }
      }),
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      groupId: 'group-1',
      creatorIdentityId: 'identity-creator',
      creatorWid: 'creator@s.whatsapp.net',
      creatorLabel: 'Creator',
      roundId: 'round-1',
      publishIdempotencyKey: 'publish-poll-1-round-1',
      maxActivePollsPerChat: 20,
      createdAt: CREATED_AT
    });
    publishPoll(db);
    recordPollVoteEvent(db, {
      ballot: pollBallotSchema.parse({
        roundId: 'round-1',
        voterIdentityId: 'identity-creator',
        voterWid: 'creator@s.whatsapp.net',
        selectedOptionIds: ['option-a'],
        source: { kind: 'transport_event', waMessageId: 'vote-1' },
        interactedAt: '2026-08-14T01:05:00.000Z'
      }),
      receivedAt: '2026-08-14T01:05:01.000Z'
    });

    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const queue = { add: queueAdd };
    const tools = pollAssistantPlugin.registerAssistantTools?.({
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      databases: registry,
      queue,
      enqueuePluginJob: (input: PluginJobInput) => enqueuePluginJob(queue as never, {
        ...input, unitId: (input as { scopeId?: string }).scopeId, pluginId: POLL_ASSISTANT_PLUGIN_ID
      }),
      configFor: vi.fn().mockResolvedValue({ assistantExposeProvisionalResults: true }),
      explainPermission: vi.fn().mockResolvedValue({ allowed: false, reasons: ['not granted'] })
    } as never) ?? [];
    const toolContext = assistantToolContext();
    const listTool = requiredTool(tools, 'official.poll-assistant.polls.list');
    const resultTool = requiredTool(tools, 'official.poll-assistant.results.get');
    const closeTool = requiredTool(tools, 'official.poll-assistant.poll.close');

    expect(listTool.descriptor).toMatchObject({ mutation: 'none', approval: 'never' });
    expect(await listTool.run(toolContext, {})).toMatchObject({
      content: {
        status: 'ok',
        polls: [{
          pollId: 'poll-1',
          question: 'Where should we eat?',
          roundStatus: 'open'
        }]
      }
    });
    expect(await resultTool.run(toolContext, { pollId: 'poll-1' })).toMatchObject({
      content: {
        status: 'found',
        availability: 'provisional_live',
        options: [
          { optionId: 'option-a', label: 'Market' },
          { optionId: 'option-b', label: 'Beach' }
        ],
        result: {
          responseCount: 1,
          tallies: [
            { optionId: 'option-a', count: 1 },
            { optionId: 'option-b', count: 0 }
          ]
        }
      }
    });

    expect(closeTool.descriptor).toMatchObject({
      mutation: 'durable',
      dangerous: true,
      approval: 'always'
    });
    const guestContext = assistantToolContext('guest@s.whatsapp.net', 'identity-guest');
    expect(await closeTool.requiresApproval?.(guestContext, { pollId: 'poll-1' })).toBe(false);
    expect(await closeTool.run(guestContext, { pollId: 'poll-1' })).toMatchObject({
      content: { status: 'permission_denied', pollId: 'poll-1' }
    });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(await closeTool.requiresApproval?.(toolContext, { pollId: 'poll-1' })).toBe(true);
    expect(await closeTool.run(toolContext, { pollId: 'poll-1' })).toMatchObject({
      content: {
        status: 'queued',
        pollId: 'poll-1',
        resultDelivery: 'originating_group'
      }
    });
    expect(getPollAggregate(db, 'poll-1')?.rounds[0]?.closesAt).toBeDefined();
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          pluginId: POLL_ASSISTANT_PLUGIN_ID,
          jobName: 'poll.finalize',
          unitId: 'scope-1',
          groupWid: 'group@g.us'
        })
      }),
      expect.any(Object)
    );
  });

  it('keeps live results unavailable unless the operator explicitly enables them', async () => {
    const registry = await openRegistry(roots, registries);
    const db = pollsDatabase(registry);
    createPoll(db, {
      definition: pollDefinitionSchema.parse({
        schemaVersion: 1,
        id: 'poll-private',
        question: 'Ready?',
        purpose: 'decide',
        options: [
          { id: 'yes', label: 'Yes', ordinal: 1 },
          { id: 'no', label: 'No', ordinal: 2 }
        ],
        rule: { kind: 'plurality' },
        closing: { kind: 'manual' },
        quorum: { kind: 'none' },
        tiePolicy: { kind: 'authorized_choice' },
        electorate: { kind: 'members_at_publication' }
      }),
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      groupId: 'group-1',
      creatorIdentityId: 'identity-creator',
      creatorWid: 'creator@s.whatsapp.net',
      creatorLabel: 'Creator',
      roundId: 'round-private',
      publishIdempotencyKey: 'publish-poll-private',
      maxActivePollsPerChat: 20,
      createdAt: CREATED_AT
    });
    publishPoll(db, 'round-private', 'wa-poll-private');

    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const tools = pollAssistantPlugin.registerAssistantTools?.({
      pluginId: POLL_ASSISTANT_PLUGIN_ID,
      databases: registry,
      queue,
      enqueuePluginJob: (input: PluginJobInput) => enqueuePluginJob(queue as never, {
        ...input, unitId: (input as { scopeId?: string }).scopeId, pluginId: POLL_ASSISTANT_PLUGIN_ID
      }),
      configFor: vi.fn().mockResolvedValue({ assistantExposeProvisionalResults: false })
    } as never) ?? [];
    const resultTool = requiredTool(tools, 'official.poll-assistant.results.get');

    expect(await resultTool.run(assistantToolContext(), { pollId: 'poll-private' }))
      .toMatchObject({
        content: {
          status: 'found',
          availability: 'not_finalized'
        }
      });
  });
});

function assistantToolContext(
  wid = 'creator@s.whatsapp.net',
  identityId = 'identity-creator'
): AssistantToolContext {
  return {
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE',
    actor: testMessageActor(wid, undefined, {
      identityId
    }),
    signal: new AbortController().signal
  } as never;
}

function requiredTool(tools: AssistantTool[], name: string): AssistantTool {
  const tool = tools.find((candidate) => candidate.descriptor.name === name);
  if (!tool) throw new Error(`Expected ${name} assistant tool.`);
  return tool;
}

async function openRegistry(
  roots: string[],
  registries: PluginDatabaseRegistry[]
): Promise<PluginDatabaseRegistry> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'poll-assistant-tools-'));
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
  return registry;
}

function publishPoll(
  db: ReturnType<typeof pollsDatabase>,
  roundId = 'round-1',
  pollWaMessageId = 'wa-poll-1'
): void {
  const claimToken = `publication-claim:${roundId}`;
  expect(claimPollRoundPublication(db, {
    roundId,
    claimToken,
    now: CREATED_AT,
    leaseExpiresAt: '2026-08-14T09:05:00.000Z'
  })).toBeDefined();
  capturePollElectorate(db, {
    roundId,
    claimToken,
    electorate: [
      {
        voterIdentityId: 'identity-creator',
        voterWid: 'creator@s.whatsapp.net',
        displayLabel: 'Creator'
      },
      {
        voterIdentityId: 'identity-guest',
        voterWid: 'guest@s.whatsapp.net',
        displayLabel: 'Guest'
      }
    ],
    capturedAt: CREATED_AT
  });
  startPollRoundPublicationAttempt(db, {
    roundId,
    claimToken,
    startedAt: CREATED_AT
  });
  expect(markPollRoundPublished(db, {
    roundId,
    claimToken,
    pollWaMessageId,
    acceptedAt: CREATED_AT
  })).toBe(true);
}
