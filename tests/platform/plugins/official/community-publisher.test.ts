import { PermissionEffect, PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { FlowPromptLockHandler, FlowSessionSnapshot } from '../../../../src/adminBot/flows/flowEngine';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { I18nService } from '../../../../src/platform/i18n';
import { MockTransportAdapter, type GroupCapabilities } from '../../../../src/platform/transport/transportTypes';
import { communityPublisherPlugin } from '../../../../src/plugins/official/community-publisher';
import { registerCommunityPublisherCommands } from '../../../../src/plugins/official/community-publisher/commands';
import { createCommunityPublisherHooks } from '../../../../src/plugins/official/community-publisher/hooks';
import {
  COMMUNITY_PUBLISHER_PERMISSIONS,
  communityPublisherManifest
} from '../../../../src/plugins/official/community-publisher/manifest';
import { parseMentionPublish } from '../../../../src/plugins/official/community-publisher/parser';
import {
  getPublisherPoll,
  getPublisherPollDraft,
  savePublisherPoll,
  savePublisherPollDraft,
  type PublisherPollRecord
} from '../../../../src/plugins/official/community-publisher/pollStore';
import { commandHarness, MemoryPluginDataStore, normalizedMessage, runtimeContext } from './testUtils';

describe('official.community-publisher', () => {
  it('creates scheduled event publish actions', async () => {
    const harness = commandHarness(communityPublisherPlugin, {
      enabled: true,
      announcementGroupWid: 'announce@g.us',
      defaultTimezone: 'Europe/Lisbon'
    });

    const result = await harness.run('/publish event "Town hall" starts=2026-07-01T18:00:00+01:00 location="Main room"');

    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'message.sendScheduledEvent',
      chatId: 'announce@g.us',
      event: expect.objectContaining({
        title: 'Town hall',
        location: 'Main room',
        timezone: 'Europe/Lisbon',
        description: 'Posted for admin@c.us'
      })
    }));
  });

  it('starts guided /poll drafts in private chat from group invocation', async () => {
    const dataStore = new MemoryPluginDataStore();
    const startFlow = vi.fn(async () => 'flow-session-1');
    const router = commandRouterWithRuntime({
      dataStore,
      flowEngine: {
        startFlow,
        registerPromptHandler: vi.fn(),
        getSessionSnapshot: vi.fn()
      } as never,
      config: {
        enabled: true,
        announcementGroupWid: 'announce@g.us'
      }
    });

    const result = await routePluginCommand(router, '/poll');

    expect(result.response).toEqual({
      kind: 'text',
      text: 'official.community-publisher.pollDraftStartedGroup'
    });
    expect(startFlow).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      conversationChatId: 'user@c.us',
      conversationContext: 'private'
    }));
    await expect(getPublisherPollDraft(dataStore, 'scope-1', 'flow-session-1')).resolves.toMatchObject({
      flowSessionId: 'flow-session-1',
      actorWid: 'user@c.us',
      sourceChatId: 'group@g.us'
    });
  });

  it('publishes and tracks a guided poll after confirmation', async () => {
    const dataStore = new MemoryPluginDataStore();
    let handler: FlowPromptLockHandler | undefined;
    const enqueuePluginJob = vi.fn(async () => undefined);
    commandRouterWithRuntime({
      dataStore,
      enqueuePluginJob,
      flowEngine: {
        startFlow: vi.fn(),
        registerPromptHandler: vi.fn((_purpose, registered) => {
          handler = registered;
        }),
        getSessionSnapshot: vi.fn(async () => pollDraftSnapshot())
      } as never,
      config: {
        enabled: true,
        announcementGroupWid: 'announce@g.us',
        attribution: 'prefix'
      }
    });
    await savePublisherPollDraft(dataStore, {
      flowSessionId: 'flow-session-1',
      scopeId: 'scope-1',
      actorWid: 'user@c.us',
      actorLabel: 'User',
      sourceChatId: 'group@g.us',
      sourceMessageId: 'msg-1',
      createdAt: new Date('2026-06-21T10:00:00.000Z').toISOString()
    });
    const transport = new MockTransportAdapter();

    await handler?.(confirmationLock(), transport);

    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'announce@g.us',
      kind: 'poll',
      payload: expect.objectContaining({
        question: 'Posted for User: Lunch?',
        options: ['Tacos', 'Pizza']
      })
    }));
    expect(enqueuePluginJob).toHaveBeenCalledWith(expect.objectContaining({
      jobName: 'community-publisher.poll.close',
      scopeId: 'scope-1',
      payload: expect.objectContaining({ pollId: expect.stringMatching(/^poll-/) }),
      runAt: new Date('2026-07-01T18:00:00.000Z')
    }));
    const records = dataStore.values().filter((value): value is PublisherPollRecord =>
      Boolean(value && typeof value === 'object' && 'pollWaMsgId' in value)
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      status: 'open',
      announcementGroupWid: 'announce@g.us',
      pollWaMsgId: 'mock-poll-1',
      deadlineAt: '2026-07-01T18:00:00.000Z',
      outing: { enabled: false }
    });
  });

  it('delegates only requested publish permissions through PermissionManager', async () => {
    const setOverride = vi.fn(async () => mutationResult());
    const router = commandRouter({
      setOverride,
      clearOverride: vi.fn(),
      listOverrides: vi.fn()
    });

    const result = await router.route({
      message: normalizedMessage({
        body: '/pub allow @123 poll',
        mentionedWids: ['123@c.us']
      }),
      command: requiredCommand('/pub allow @123 poll', ['123@c.us']),
      transport: new MockTransportAdapter(),
      actor: { wid: 'admin@c.us', aliases: ['admin@c.us'], fromMe: false }
    });

    expect(result.handled).toBe(true);
    expect(setOverride).toHaveBeenCalledWith({
      actorWid: 'admin@c.us',
      targetWid: '123@c.us',
      action: COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll,
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1',
      reason: 'community publisher delegation'
    });
    expect(setOverride).toHaveBeenCalledTimes(1);
  });

  it('publishes text from bot mentions only when the caller has scoped publish permission', async () => {
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        config: {
          enabled: true,
          allowMentions: true,
          announcementGroupWid: 'announce@g.us'
        }
      }),
      explainPermission: vi.fn(async () => ({ allowed: true, reasons: ['ok'] })),
      botCapabilitiesFor: vi.fn(async () => capabilities())
    });

    const actions = await hooks.onMessage?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'source@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      actorWid: 'user@c.us',
      botWid: 'bot@c.us',
      isCommandLike: false,
      message: normalizedMessage({
        id: 'mention-1',
        chatId: 'source@g.us',
        body: '@bot text Lunch is moving to noon.',
        mentionedWids: ['bot@c.us']
      })
    });

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'announce@g.us',
      text: 'Posted for user@c.us: Lunch is moving to noon.'
    }));
  });

  it('closes guided polls and posts a tally on the deadline job', async () => {
    const dataStore = new MemoryPluginDataStore();
    const record = publisherPollRecord();
    await savePublisherPoll(dataStore, record);
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        dataStore
      }),
      pollVotesFor: vi.fn(async () => [
        pollVote('one@c.us', [1]),
        pollVote('two@c.us', [2]),
        pollVote('three@c.us', [1])
      ])
    });

    const actions = await hooks.onPluginJob?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      receivedAt: new Date(),
      jobName: 'community-publisher.poll.close',
      payload: { pollId: record.id },
      runAt: new Date('2026-07-01T18:00:00.000Z')
    });

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'announce@g.us',
      text: expect.stringContaining('1. Tacos: 2')
    }));
    await expect(getPublisherPoll(dataStore, 'scope-1', record.id)).resolves.toMatchObject({
      status: 'closed',
      tally: {
        totalVoters: 3,
        options: [
          expect.objectContaining({ number: 1, votes: 2 }),
          expect.objectContaining({ number: 2, votes: 1 })
        ]
      }
    });
  });

  it('creates a temporary outing group and event for attending voters after the deadline', async () => {
    const dataStore = new MemoryPluginDataStore();
    const record = outingPollRecord();
    const createGroup = vi.fn(async () => ({
      chatId: 'outing@g.us',
      title: 'Outing 2026-07-15 - Beach',
      participants: {}
    }));
    const registerManagedGroup = vi.fn(async () => undefined);
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        dataStore
      }),
      pollVotesFor: vi.fn(async () => [
        pollVote('one@c.us', [1]),
        pollVote('two@c.us', [2]),
        pollVote('three@c.us', [1])
      ]),
      botCapabilitiesFor: vi.fn(async () => capabilities()),
      communityGroupWidForScope: vi.fn(async () => 'community@g.us'),
      ensureChatArchivePolicyForScope: vi.fn(async () => ({ scopeIds: ['scope-1'], scopePolicies: {} })),
      createGroup,
      registerManagedGroup
    });
    await savePublisherPoll(dataStore, record);

    const actions = await hooks.onPluginJob?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'community@g.us',
      receivedAt: new Date(),
      jobName: 'community-publisher.poll.close',
      payload: { pollId: record.id },
      runAt: new Date('2026-07-01T18:00:00.000Z')
    });

    expect(createGroup).toHaveBeenCalledWith({
      title: 'Outing 2026-07-15 - Beach',
      participantWids: ['one@c.us', 'three@c.us'],
      parentGroupWid: 'community@g.us'
    });
    expect(registerManagedGroup).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      chatId: 'outing@g.us',
      displayName: 'Outing 2026-07-15 - Beach'
    });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendScheduledEvent',
      chatId: 'outing@g.us',
      event: expect.objectContaining({
        title: 'Outing 2026-07-15 - Beach',
        location: 'Beach',
        timezone: 'Europe/Lisbon'
      })
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'plugin.enqueueJob',
      jobName: 'community-publisher.outing.cleanup',
      runAt: new Date('2026-07-16T20:00:00.000Z')
    }));
    await expect(getPublisherPoll(dataStore, 'scope-1', record.id)).resolves.toMatchObject({
      status: 'closed',
      outing: {
        lifecycleStatus: 'active',
        groupWid: 'outing@g.us',
        participantWids: ['one@c.us', 'three@c.us'],
        cleanupStatus: 'pending'
      }
    });
  });

  it('cleans up temporary outing groups after the outing date', async () => {
    const dataStore = new MemoryPluginDataStore();
    const record: PublisherPollRecord = {
      ...outingPollRecord(),
      status: 'closed',
      outing: {
        ...outingPollRecord().outing,
        groupWid: 'outing@g.us',
        groupTitle: 'Outing 2026-07-15 - Beach',
        participantWids: ['one@c.us', 'three@c.us'],
        lifecycleStatus: 'active',
        cleanupStatus: 'pending',
        cleanupAt: '2026-07-16T20:00:00.000Z'
      }
    };
    const removeParticipant = vi.fn(async () => undefined);
    const leaveGroup = vi.fn(async () => undefined);
    const detachManagedGroup = vi.fn(async () => undefined);
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        dataStore
      }),
      ensureChatArchivePolicyForScope: vi.fn(async () => ({ scopeIds: ['scope-1'], scopePolicies: {} })),
      removeParticipant,
      leaveGroup,
      detachManagedGroup
    });
    await savePublisherPoll(dataStore, record);

    const actions = await hooks.onPluginJob?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      receivedAt: new Date(),
      jobName: 'community-publisher.outing.cleanup',
      payload: { pollId: record.id },
      runAt: new Date('2026-07-16T20:00:00.000Z')
    });

    expect(removeParticipant).toHaveBeenCalledWith('outing@g.us', 'one@c.us');
    expect(removeParticipant).toHaveBeenCalledWith('outing@g.us', 'three@c.us');
    expect(leaveGroup).toHaveBeenCalledWith('outing@g.us');
    expect(detachManagedGroup).toHaveBeenCalledWith({ scopeId: 'scope-1', chatId: 'outing@g.us' });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'community-publisher.outing.cleanup.completed'
    }));
    await expect(getPublisherPoll(dataStore, 'scope-1', record.id)).resolves.toMatchObject({
      outing: {
        lifecycleStatus: 'cleanup_completed',
        cleanupStatus: 'completed'
      }
    });
  });

  it('ignores non-bot mentions', async () => {
    const explainPermission = vi.fn();
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        config: {
          enabled: true,
          allowMentions: true,
          announcementGroupWid: 'announce@g.us'
        }
      }),
      explainPermission
    });

    const actions = await hooks.onMessage?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'source@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      actorWid: 'user@c.us',
      botWid: 'bot@c.us',
      isCommandLike: false,
      message: normalizedMessage({
        body: '@someone poll Lunch? | Tacos | Pizza',
        mentionedWids: ['someone@c.us']
      })
    });

    expect(actions).toBeUndefined();
    expect(explainPermission).not.toHaveBeenCalled();
  });

  it('parses mention event requests with key-value options', () => {
    expect(parseMentionPublish(
      '@bot event "Town hall" starts=2026-07-01T18:00:00+01:00 location="Main room"',
      'Europe/Lisbon'
    )).toMatchObject({
      ok: true,
      value: {
        kind: 'event',
        event: {
          title: 'Town hall',
          location: 'Main room',
          timezone: 'Europe/Lisbon'
        }
      }
    });
  });
});

function commandRouter(permissions: {
  setOverride: ReturnType<typeof vi.fn>;
  clearOverride: ReturnType<typeof vi.fn>;
  listOverrides: ReturnType<typeof vi.fn>;
}): CommandRouter {
  const router = new CommandRouter({
    authorize: vi.fn(async () => ({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }))
  } as never, undefined, false, new I18nService());
  registerCommunityPublisherCommands({
    router,
    permissions: permissions as never,
    config: {} as never,
    flowEngine: {} as never,
    queue: {} as never,
    i18n: new I18nService(),
    pluginId: communityPublisherManifest.pluginId,
    manifest: communityPublisherManifest,
    dataStore: {} as never,
    ephemeralStore: {} as never,
    configFor: async () => ({}),
    enabledFor: async () => true,
    setConfig: async () => undefined,
    enqueuePluginJob: async () => undefined
  });
  return router;
}

function commandRouterWithRuntime(input: {
  dataStore: MemoryPluginDataStore;
  flowEngine: never;
  config: Record<string, unknown>;
  enqueuePluginJob?: ReturnType<typeof vi.fn> | undefined;
}): CommandRouter {
  const router = new CommandRouter({
    authorize: vi.fn(async () => ({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }))
  } as never, undefined, false, new I18nService());
  registerCommunityPublisherCommands({
    router,
    permissions: { setOverride: vi.fn(), clearOverride: vi.fn(), listOverrides: vi.fn() } as never,
    config: {} as never,
    flowEngine: input.flowEngine,
    queue: {} as never,
    i18n: new I18nService(),
    pluginId: communityPublisherManifest.pluginId,
    manifest: communityPublisherManifest,
    dataStore: input.dataStore,
    ephemeralStore: {} as never,
    configFor: async () => input.config,
    enabledFor: async () => true,
    setConfig: async () => undefined,
    enqueuePluginJob: input.enqueuePluginJob ?? vi.fn().mockResolvedValue(undefined),
    botCapabilitiesFor: vi.fn(async () => capabilities())
  });
  return router;
}

async function routePluginCommand(router: CommandRouter, body: string) {
  const message = normalizedMessage({ body });
  return router.route({
    message,
    command: requiredCommand(body, message.mentionedWids),
    transport: new MockTransportAdapter(),
    actor: { wid: 'user@c.us', aliases: ['user@c.us'], fromMe: false }
  });
}

function requiredCommand(body: string, mentions: string[] = []) {
  const command = parseCommand(body, mentions);
  if (!command) {
    throw new Error(`Expected command for ${body}`);
  }
  return command;
}

function mutationResult() {
  return {
    ok: true,
    targetWid: '123@c.us',
    action: COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll,
    effect: PermissionEffect.ALLOW,
    scopeId: 'scope-1',
    scopeName: 'Scope',
    reasonStored: false
  };
}

function capabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function pollDraftSnapshot(): FlowSessionSnapshot {
  return {
    id: 'flow-session-1',
    flowType: 'official.community-publisher.pollDraft',
    status: 'COMPLETED',
    chatId: 'user@c.us',
    identityId: 'user@c.us',
    scopeId: 'scope-1',
    expiresAt: new Date('2026-06-21T11:00:00.000Z'),
    state: {
      currentStepId: 'confirm',
      history: ['question', 'options', 'deadline', 'outing', 'confirm'],
      data: {
        question: 'Lunch?',
        options: 'Tacos\nPizza',
        deadline: '2026-07-01T18:00:00.000Z',
        outing: [false],
        confirm: ['publish']
      }
    }
  };
}

function confirmationLock() {
  return {
    flowPromptId: 'flow-prompt-1',
    flowSessionId: 'flow-session-1',
    stepId: 'confirm',
    purpose: 'flow.official.community-publisher.pollDraft.confirm',
    voterWid: 'user@c.us',
    selectedOptions: [{ id: 'option-1', label: 'Publish', number: 1 }],
    selectionRule: PollSelectionRule.SINGLE
  };
}

function publisherPollRecord(): PublisherPollRecord {
  return {
    id: 'poll-1',
    scopeId: 'scope-1',
    announcementGroupWid: 'announce@g.us',
    actorWid: 'user@c.us',
    sourceChatId: 'group@g.us',
    pollWaMsgId: 'poll-message-1',
    question: 'Lunch?',
    attributedQuestion: 'Posted for user@c.us: Lunch?',
    options: ['Tacos', 'Pizza'],
    deadlineAt: '2026-07-01T18:00:00.000Z',
    outing: { enabled: false },
    status: 'open',
    createdAt: '2026-06-21T10:00:00.000Z',
    updatedAt: '2026-06-21T10:00:00.000Z'
  };
}

function outingPollRecord(): PublisherPollRecord {
  return {
    ...publisherPollRecord(),
    outing: {
      enabled: true,
      dateAt: '2026-07-15T20:00:00.000Z',
      location: 'Beach',
      attendingOptionNumber: 1,
      timezone: 'Europe/Lisbon',
      communityGroupWid: 'community@g.us',
      lifecycleStatus: 'pending'
    }
  };
}

function pollVote(voterWid: string, selectedOptionNumbers: number[]) {
  return {
    pollWaMsgId: 'poll-message-1',
    voterWid,
    selectedOptions: selectedOptionNumbers.map((number) => ({ number })),
    selectedOptionIds: [],
    selectedOptionNames: [],
    selectedOptionNumbers
  };
}
