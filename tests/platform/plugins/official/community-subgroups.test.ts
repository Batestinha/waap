import { describe, expect, it, vi } from 'vitest';
import { PollSelectionRule } from '@prisma/client';
import type { FlowDefinition } from '../../../../src/adminBot/flows/flowTypes';
import type { FlowPromptLockHandler, FlowSessionSnapshot } from '../../../../src/adminBot/flows/flowEngine';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { I18nService } from '../../../../src/platform/i18n';
import { MockTransportAdapter, type GroupMetadataSnapshot, type NormalizedMessage } from '../../../support/transportTypes';
import { MemoryPluginDataStore, normalizedMessage } from './testUtils';
import { communitySubgroupsPlugin } from '../../../../src/plugins/official/community-subgroups';
import { defaultCommunitySubgroupCreationPolicy } from '../../../../src/plugins/official/community-subgroups/creationPolicy';
import { PIN_DURATION_OPTIONS, parseParticipantWids } from '../../../../src/plugins/official/community-subgroups/flow';
import { transportCapabilitySet } from '../../../../src/platform/transport/capabilities';
import { createTransportRouter } from '../../../../src/platform/transport/router';
import {
  COMMUNITY_SUBGROUPS_CREATE_METHOD,
  COMMUNITY_SUBGROUPS_CREATE_TIMEOUT_MS,
  COMMUNITY_SUBGROUPS_RESUME_METHOD,
  COMMUNITY_SUBGROUPS_RESUME_TIMEOUT_MS,
  COMMUNITY_SUBGROUPS_SERVICE_ID
} from '../../../../src/plugins/official/community-subgroups/serviceApi';

describe('official.community-subgroups', () => {
  it('declares long timeouts for managed subgroup creation and resumption', () => {
    expect(communitySubgroupsPlugin.manifest.services?.[0]?.methods).toContainEqual(expect.objectContaining({
      name: COMMUNITY_SUBGROUPS_CREATE_METHOD,
      timeoutMs: COMMUNITY_SUBGROUPS_CREATE_TIMEOUT_MS
    }));
    expect(communitySubgroupsPlugin.manifest.services?.[0]?.methods).toContainEqual(expect.objectContaining({
      name: COMMUNITY_SUBGROUPS_RESUME_METHOD,
      timeoutMs: COMMUNITY_SUBGROUPS_RESUME_TIMEOUT_MS
    }));
  });

  it('parses mentioned members, WIDs, and phone-like tokens', () => {
    expect(parseParticipantWids('@15551234567 alice@c.us +351 912 345 678', ['mentioned@c.us'])).toEqual([
      'mentioned@c.us',
      '15551234567@c.us',
      'alice@c.us',
      '351912345678@c.us'
    ]);
  });

  it('emits title and description plugin actions only for community child groups', async () => {
    const harness = createHarness();

    await expect(harness.run('/title Launch Crew')).resolves.toMatchObject({
      pluginActions: [{
        type: 'group.setSubject',
        groupWid: 'group@g.us',
        subject: 'Launch Crew'
      }]
    });
    await expect(harness.run('/description Launch coordination')).resolves.toMatchObject({
      pluginActions: [{
        type: 'group.setDescription',
        groupWid: 'group@g.us',
        description: 'Launch coordination'
      }]
    });

    const nonChild = createHarness({ metadata: { chatId: 'group@g.us', metadataKeys: [], source: 'chat.groupMetadata' } });
    const result = await nonChild.run('/title Parent Name');
    expect(result.pluginActions).toBeUndefined();
  });

  it('delegates event-owned title changes before emitting a subject action', async () => {
    const handleGroupTitleChangeIntent = vi.fn(async () => ({
      handled: true,
      text: 'event update started'
    }));
    const harness = createHarness({ handleGroupTitleChangeIntent });

    const result = await harness.run('/title Bloco em Eden: terca-feira 14-07-26');

    expect(result.pluginActions).toBeUndefined();
    expect(result.text).toBe('event update started');
    expect(handleGroupTitleChangeIntent).toHaveBeenCalledWith(expect.objectContaining({
      sourcePluginId: communitySubgroupsPlugin.manifest.pluginId,
      requestedTitle: 'Bloco em Eden: terca-feira 14-07-26',
      commandContext: expect.objectContaining({
        groupWid: 'group@g.us'
      })
    }));
  });

  it('requires quoted replies for unpin and emits message unpin actions', async () => {
    const harness = createHarness();

    const missingQuote = await harness.run('/unpin');
    expect(missingQuote.pluginActions).toBeUndefined();
    await expect(harness.run('/unpin', { replyTo: { messageId: 'quoted-message-1' } })).resolves.toMatchObject({
      pluginActions: [{
        type: 'message.unpin',
        messageId: 'quoted-message-1'
      }]
    });
  });

  it('starts quoted pin as a duration choice flow and applies the selected duration', async () => {
    const harness = createHarness();
    const started = await harness.run('/pin', { id: 'pin-command-1', replyTo: { messageId: 'message-to-pin' } });
    expect(started.pluginActions).toBeUndefined();
    expect(started.response).toBeUndefined();
    expect(harness.flowEngine.startFlow).toHaveBeenCalledTimes(1);
    const definition = startedDefinition(harness.flowEngine);
    const durationStep = definition.steps.duration;
    if (!durationStep) {
      throw new Error('Expected duration flow step.');
    }
    expect(durationStep).toMatchObject({
      kind: 'choice',
      prompt: 'Choose pin duration.',
      minSelections: 1,
      maxSelections: 1
    });
    expect(durationStep.mentionedWidsForState).toBeUndefined();
    expect(durationStep.promptSendOptionsForState?.({ currentStepId: 'duration', history: [], data: {} })).toEqual({
      quotedMessageId: 'pin-command-1'
    });
    expect(definition.completionReply).toBe(false);
    expect(durationStep.options?.map((option) => option.value)).toEqual(PIN_DURATION_OPTIONS.map((option) => option.seconds));

    harness.flowEngine.getSessionSnapshot.mockResolvedValue({
      id: 'flow-1',
      flowType: definition.flowType,
      status: 'ACTIVE',
      chatId: 'group@g.us',
      identityId: 'user@c.us',
      scopeId: 'scope-1',
      state: {
        currentStepId: 'duration',
        history: ['duration'],
        data: { duration: [604800] }
      },
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    });
    const handler = registeredPromptHandler(harness.flowEngine);
    const transport = new MockTransportAdapter();

    await expect(handler({
      flowPromptId: 'prompt-1',
      purpose: 'flow.test.duration',
      flowSessionId: 'flow-1',
      stepId: 'duration',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).resolves.toBe(true);

    expect(transport.sentMessages).toMatchObject([
      { kind: 'pinMessage', payload: { messageId: 'message-to-pin', durationSeconds: 604800 } },
      { kind: 'text', chatId: 'group@g.us', payload: { options: { quotedMessageId: 'message-to-pin' } } }
    ]);
  });

  it('pins a quoted group message when the command quote uses PN and the provider message key uses the sender LID alias', async () => {
    const harness = createHarness();
    const quotedMessageId = 'false_group@g.us_message-to-pin_351900000001@c.us';
    const acceptedMessageId = 'false_group@g.us_message-to-pin_118000720031768@lid';
    await harness.run('/pin', { id: 'pin-command-1', replyTo: { messageId: quotedMessageId } });
    const definition = startedDefinition(harness.flowEngine);
    harness.flowEngine.getSessionSnapshot.mockResolvedValue({
      id: 'flow-1',
      flowType: definition.flowType,
      status: 'ACTIVE',
      chatId: 'group@g.us',
      identityId: 'user@c.us',
      scopeId: 'scope-1',
      state: {
        currentStepId: 'duration',
        history: ['duration'],
        data: { duration: [604800] }
      },
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    });
    const handler = registeredPromptHandler(harness.flowEngine);
    const primary = new MockTransportAdapter();
    const pinProvider = new PinAliasTransport(acceptedMessageId);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: pinProvider,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage']),
        kind: 'socket',
        eventMode: 'silent'
      }
    ], {
      mode: 'hybrid',
      messageActionParticipantAliasResolver: async () => [
        '351900000001@c.us',
        '118000720031768@lid'
      ]
    });

    await expect(handler({
      flowPromptId: 'prompt-1',
      purpose: 'flow.test.duration',
      flowSessionId: 'flow-1',
      stepId: 'duration',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).resolves.toBe(true);

    expect(pinProvider.pinAttempts).toEqual([
      quotedMessageId,
      acceptedMessageId
    ]);
    expect(primary.sentMessages).toMatchObject([
      { kind: 'text', chatId: 'group@g.us', payload: { options: { quotedMessageId } } }
    ]);
  });

  it('uses localized pin failure reasons instead of raw transport errors', async () => {
    const harness = createHarness();
    await harness.run('/pin', { replyTo: { messageId: 'message-to-pin' } });
    const definition = startedDefinition(harness.flowEngine);
    harness.flowEngine.getSessionSnapshot.mockResolvedValue({
      id: 'flow-1',
      flowType: definition.flowType,
      status: 'ACTIVE',
      chatId: 'group@g.us',
      identityId: 'user@c.us',
      scopeId: 'scope-1',
      state: {
        currentStepId: 'duration',
        history: ['duration'],
        data: { duration: [604800] }
      },
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    });
    const handler = registeredPromptHandler(harness.flowEngine);
    class FailingPinTransport extends MockTransportAdapter {
      override async pinMessage(): Promise<void> {
        throw new Error('Transport cannot pin uncached message: secret-message-id');
      }
    }
    const transport = new FailingPinTransport();

    await expect(handler({
      flowPromptId: 'prompt-1',
      purpose: 'flow.test.duration',
      flowSessionId: 'flow-1',
      stepId: 'duration',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).resolves.toBe(true);

    expect(transport.sentMessages.at(-1)).toMatchObject({
      kind: 'text',
      chatId: 'group@g.us',
      payload: {
        text: 'Could not pin the message: WhatsApp did not accept the pin request'
      }
    });
  });

  it('creates managed subgroups from confirmed flow answers', async () => {
    const createSubgroupServiceCall = vi.fn(async () => ({
      created: { chatId: 'child@g.us', title: 'Launch Crew', participants: {} },
      participantCount: 2
    }));
    const harness = createHarness({
      config: { creationPolicy: { autoSendInviteV4: false }, maxParticipants: 5 },
      createSubgroupServiceCall
    });

    await harness.run('/subgroup create');
    const definition = startedDefinition(harness.flowEngine);
    harness.flowEngine.getSessionSnapshot.mockResolvedValue({
      id: 'flow-1',
      flowType: definition.flowType,
      status: 'ACTIVE',
      chatId: 'group@g.us',
      identityId: 'user@c.us',
      scopeId: 'scope-1',
      state: {
        currentStepId: 'confirm',
        history: ['title', 'description', 'members', 'confirm'],
        data: {
          title: 'Launch Crew',
          description: 'Launch coordination',
          members: ['friend@c.us'],
          confirm: ['yes']
        }
      },
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    });
    const handler = registeredPromptHandler(harness.flowEngine);

    await expect(handler({
      flowPromptId: 'prompt-1',
      purpose: 'flow.test.confirm',
      flowSessionId: 'flow-1',
      stepId: 'confirm',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, new MockTransportAdapter())).resolves.toBe(true);

    expect(createSubgroupServiceCall).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
      method: COMMUNITY_SUBGROUPS_CREATE_METHOD,
      scopeId: 'scope-1',
      actorWid: 'user@c.us',
      input: {
        title: 'Launch Crew',
        description: 'Launch coordination',
        participantWids: ['user@c.us', 'friend@c.us'],
        parentCommunityWid: 'community@g.us',
        creationPolicy: {
          ...defaultCommunitySubgroupCreationPolicy,
          autoSendInviteV4: false
        }
      }
    }));
  });

  it('registers a subgroup creation service that applies scoped config policy', async () => {
    const createManagedCommunitySubgroup = vi.fn(async (input: { title: string; participantWids: string[] }) => ({
      created: { chatId: 'child@g.us', title: input.title, participants: {} },
      participantCount: input.participantWids.length
    }));
    const services = communitySubgroupsPlugin.registerServices?.({
      pluginId: communitySubgroupsPlugin.manifest.pluginId,
      manifest: communitySubgroupsPlugin.manifest,
      config: {} as never,
      logger: {} as never,
      audit: {} as never,
      dataStore: {} as never,
      ephemeralStore: {} as never,
      queue: {} as never,
      i18n: {} as never,
      configFor: vi.fn(async () => ({
        enabled: true,
        maxParticipants: 5,
        creationPolicy: {
          autoSendInviteV4: false,
          sendMessagesPermission: 'admins_only'
        }
      })),
      enabledFor: vi.fn(async () => true),
      platform: {
        transport: {} as never,
        communityOperations: {
          createManagedCommunitySubgroup
        } as never
      }
    });
    const method = services?.[0]?.methods[0];
    if (!method) {
      throw new Error('Expected subgroup creation service method.');
    }

    await expect(method.handler(method.inputSchema.parse({
      title: 'Launch Crew',
      participantWids: ['friend@c.us', 'friend@c.us'],
      parentCommunityWid: 'community@g.us'
    }), {
      callerPluginId: communitySubgroupsPlugin.manifest.pluginId,
      providerPluginId: communitySubgroupsPlugin.manifest.pluginId,
      serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
      method: COMMUNITY_SUBGROUPS_CREATE_METHOD,
      scopeId: 'scope-1',
      actorWid: 'user@c.us'
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 1
    });
    expect(createManagedCommunitySubgroup).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: 'user@c.us',
      title: 'Launch Crew',
      participantWids: ['friend@c.us'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: {
        ...defaultCommunitySubgroupCreationPolicy,
        autoSendInviteV4: false,
        sendMessagesPermission: 'admins_only'
      }
    });
  });

  it('registers a strict subgroup resume service that uses the provider policy', async () => {
    const resumeManagedSubgroup = vi.fn(async (input: {
      chatId: string;
      title: string;
      participantWids: string[];
    }) => ({
      created: {
        chatId: input.chatId,
        title: input.title,
        participants: {}
      },
      participantCount: input.participantWids.length
    }));
    const services = communitySubgroupsPlugin.registerServices?.({
      pluginId: communitySubgroupsPlugin.manifest.pluginId,
      manifest: communitySubgroupsPlugin.manifest,
      config: {} as never,
      logger: {} as never,
      audit: {} as never,
      dataStore: {} as never,
      ephemeralStore: {} as never,
      queue: {} as never,
      i18n: {} as never,
      configFor: vi.fn(async () => ({
        enabled: true,
        maxParticipants: 5,
        creationPolicy: {
          autoSendInviteV4: false,
          joinApproval: true
        }
      })),
      enabledFor: vi.fn(async () => true),
      platform: {
        transport: {} as never,
        communityOperations: {
          resumeManagedSubgroup
        } as never
      }
    });
    const method = services?.[0]?.methods.find(({ name }) => name === COMMUNITY_SUBGROUPS_RESUME_METHOD);
    if (!method) {
      throw new Error('Expected subgroup resume service method.');
    }
    const persistedInvite = {
      statusCode: 403,
      message: 'private invitation sent',
      isGroupCreator: false,
      isInviteV4Sent: true
    };

    expect(method.inputSchema.safeParse({
      chatId: 'child@g.us',
      title: 'Launch Crew',
      participantWids: ['friend@c.us'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    }).success).toBe(false);

    await expect(method.handler(method.inputSchema.parse({
      chatId: 'child@g.us',
      title: 'Launch Crew',
      description: 'Launch coordination',
      participantWids: ['friend@c.us', 'friend@c.us'],
      participants: {
        'friend@c.us': persistedInvite
      },
      parentCommunityWid: 'community@g.us'
    }), {
      callerPluginId: communitySubgroupsPlugin.manifest.pluginId,
      providerPluginId: communitySubgroupsPlugin.manifest.pluginId,
      serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
      method: COMMUNITY_SUBGROUPS_RESUME_METHOD,
      scopeId: 'scope-1',
      actorWid: 'user@c.us'
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 1
    });
    expect(resumeManagedSubgroup).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: 'user@c.us',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      description: 'Launch coordination',
      participantWids: ['friend@c.us'],
      participants: {
        'friend@c.us': persistedInvite
      },
      parentCommunityWid: 'community@g.us',
      creationPolicy: {
        ...defaultCommunitySubgroupCreationPolicy,
        autoSendInviteV4: false,
        joinApproval: true
      }
    });
  });
});

function createHarness(input: {
  config?: Record<string, unknown> | undefined;
  metadata?: GroupMetadataSnapshot | undefined;
  createSubgroupServiceCall?: ReturnType<typeof vi.fn> | undefined;
  handleGroupTitleChangeIntent?: ReturnType<typeof vi.fn> | undefined;
} = {}) {
  const guard = {
    authorize: vi.fn().mockResolvedValue({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    })
  };
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    communitySubgroupsPlugin.manifest.messageNamespace,
    communitySubgroupsPlugin.manifest.defaultMessages
  );
  const router = new CommandRouter(guard as never, undefined, false, i18n);
  const dataStore = new MemoryPluginDataStore();
  const currentMetadata = () => input.metadata ?? defaultChildMetadata();
  const flowEngine = {
    startFlow: vi.fn(async (_input: { definition: FlowDefinition }) => ({ flowSessionId: 'flow-1' })),
    registerPromptHandler: vi.fn((_purpose: string, _handler: FlowPromptLockHandler) => undefined),
    getSessionSnapshot: vi.fn(async (): Promise<FlowSessionSnapshot | undefined> => undefined)
  };
  communitySubgroupsPlugin.registerCommands?.({
    router,
    permissions: {} as never,
    config: {} as never,
    flowEngine: flowEngine as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    pluginId: communitySubgroupsPlugin.manifest.pluginId,
    manifest: communitySubgroupsPlugin.manifest,
    dataStore,
    ephemeralStore: {} as never,
    services: { call: input.createSubgroupServiceCall ?? vi.fn() },
    configFor: vi.fn(async () => input.config ?? {}),
    enabledFor: vi.fn(async () => true),
    setConfig: vi.fn(),
    ...(input.handleGroupTitleChangeIntent ? { handleGroupTitleChangeIntent: input.handleGroupTitleChangeIntent } : {}),
    enqueuePluginJob: vi.fn(),
    communityGroupWidForScope: vi.fn(async () => 'community@g.us'),
    communityParentGroupWidForGroup: vi.fn(async () => {
      const metadata = currentMetadata();
      return metadata.linkedParent && metadata.linkedParent !== metadata.chatId
        ? metadata.linkedParent
        : undefined;
    }),
    isCommunityChildGroup: vi.fn(async () => {
      const metadata = currentMetadata();
      return Boolean(metadata.linkedParent && metadata.linkedParent !== metadata.chatId && metadata.isCommunity !== true);
    })
  });
  return {
    router,
    dataStore,
    flowEngine,
    async run(body: string, messageOverrides: Partial<NormalizedMessage> = {}) {
      const message = normalizedMessage({
        body,
        chatId: 'group@g.us',
        senderWid: 'user@c.us',
        authorWid: 'user@c.us',
        context: 'group',
        ...messageOverrides
      });
      const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter('bot@mock', [], [], {}, {}, {
          'group@g.us': currentMetadata()
        }),
        actor: { wid: 'user@c.us', aliases: ['user@c.us'], fromMe: false }
      });
    }
  };
}

function defaultChildMetadata(): GroupMetadataSnapshot {
  return {
    chatId: 'group@g.us',
    linkedParent: 'community@g.us',
    metadataKeys: ['linkedParent'],
    source: 'chat.groupMetadata'
  };
}

function startedDefinition(flowEngine: ReturnType<typeof createHarness>['flowEngine']): FlowDefinition {
  const definition = flowEngine.startFlow.mock.calls[0]?.[0].definition;
  if (!definition) {
    throw new Error('Expected a flow definition to be started.');
  }
  return definition;
}

function registeredPromptHandler(flowEngine: ReturnType<typeof createHarness>['flowEngine']): FlowPromptLockHandler {
  const handler = flowEngine.registerPromptHandler.mock.calls[0]?.[1];
  if (!handler) {
    throw new Error('Expected a prompt handler to be registered.');
  }
  return handler;
}

class PinAliasTransport extends MockTransportAdapter {
  readonly pinAttempts: string[] = [];

  constructor(private readonly acceptedMessageId: string) {
    super('baileys@mock');
  }

  override async pinMessage(messageId: string): Promise<void> {
    this.pinAttempts.push(messageId);
    if (messageId !== this.acceptedMessageId) {
      throw new Error('Baileys message key is not addressable from cache');
    }
  }
}
