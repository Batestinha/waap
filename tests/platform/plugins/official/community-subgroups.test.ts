import type { PluginCommandContext as HostPluginCommandContext, PluginServiceRegistrationContext as HostPluginServiceContext } from '../../../../src/platform/pluginRuntime/types';
import { describe, expect, it, vi } from 'vitest';
import { PollSelectionRule } from '@prisma/client';
import type { FlowDefinition } from '../../../../src/adminBot/flows/flowTypes';
import type { FlowDefinitionResolverRegistration, FlowPromptLockHandler, FlowSessionSnapshot, FlowStartInput } from '../../../../src/adminBot/flows/flowEngine';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { I18nService } from '../../../../src/platform/i18n';
import { MockTransportAdapter, type GroupMetadataSnapshot, type NormalizedMessage } from '../../../support/transportTypes';
import { MemoryPluginDataStore, normalizedMessage } from './testUtils';
import { communitySubgroupsPlugin } from '../../../../.cache/official-plugin-tests/community-subgroups/src';
import { defaultCommunitySubgroupCreationPolicy } from '../../../../.cache/official-plugin-tests/community-subgroups/src/creationPolicy';
import { PIN_DURATION_OPTIONS, parseParticipantReferences } from '../../../../.cache/official-plugin-tests/community-subgroups/src/flow';
import { transportCapabilitySet } from '../../../../src/platform/transport/capabilities';
import { createTransportRouter } from '../../../../src/platform/transport/router';
import {
  COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
  COMMUNITY_SUBGROUPS_CANDIDATE_TIMEOUT_MS,
  COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
  COMMUNITY_SUBGROUPS_COMPLETE_TIMEOUT_MS,
  COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_TIMEOUT_MS,
  COMMUNITY_SUBGROUPS_SERVICE_ID
} from '../../../../.cache/official-plugin-tests/community-subgroups/src/serviceApi';
import {
  EVENT_SUBGROUP_OWNERSHIP_RESOLVE_METHOD,
  EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/serviceApi';
import { eventsMessages } from '../../../../.cache/official-plugin-tests/community-events/src/messages';
import { identityAddressResolution, testMessageActor } from '../../../identityAddressTestDouble';
import { createTestGroupControlGovernorRuntime } from '../../../support/groupControlGovernor';

const REQUIRED_CREATOR = {
  identityId: 'identity:user@c.us',
  participantWid: '351900000001@s.whatsapp.net',
  evidenceDigest: 'a'.repeat(64)
} as const;

describe('official.community-subgroups', () => {
  it.each(['create', 'pin'] as const)('resumes a legacy %s draft through a fresh plugin registration', async (kind) => {
    const previous = createHarness();
    await previous.run(kind === 'create' ? '/subgroup create' : '/pin', { id: 'command-1', replyTo: { messageId: 'quoted-1' } });
    const definition = startedDefinition(previous.flowEngine);
    const key = `${kind === 'create' ? 'community-subgroup-draft' : 'community-subgroup-pin'}:scope-1:flow-1`;
    const draft = await previous.dataStore.get<Record<string, unknown>>(key);
    expect(draft).toBeDefined();
    if (kind === 'pin') {
      delete draft!.actorIdentityId;
      delete draft!.promptQuotedMessageId;
    }
    const restarted = createHarness();
    await restarted.dataStore.set(key, draft);
    const resolver = restarted.flowEngine.registerDefinitionResolver.mock.calls
      .map(([registration]) => registration).find((registration) => definition.flowType.startsWith(registration.flowTypePrefix))!;
    const snapshot: FlowSessionSnapshot = {
      id: 'flow-1', flowType: definition.flowType, status: 'ACTIVE', chatId: 'group@g.us',
      identityId: 'identity:user@c.us', scopeId: 'scope-1',
      state: { currentStepId: definition.initialStepId, history: [], data: {} },
      expiresAt: new Date('2099-01-01T00:00:00Z')
    };
    const resolved = await resolver.resolve(snapshot);
    expect(resolved?.flowType).toBe(definition.flowType);
    expect(Object.keys(resolved!.steps)).toEqual(Object.keys(definition.steps));
    expect(restarted.flowEngine.registerPromptHandler).toHaveBeenCalledTimes(1);
    expect(await restarted.dataStore.get(key)).toEqual(draft);
  });

  it('rejects draft binding drift without registering an effect handler', async () => {
    const harness = createHarness();
    await harness.run('/subgroup create');
    const definition = startedDefinition(harness.flowEngine);
    const draft = await harness.dataStore.get<Record<string, unknown>>('community-subgroup-draft:scope-1:flow-1');
    const restarted = createHarness();
    await restarted.dataStore.set('community-subgroup-draft:scope-1:flow-1', draft);
    const resolver = restarted.flowEngine.registerDefinitionResolver.mock.calls[0]![0];
    const snapshot: FlowSessionSnapshot = {
      id: 'flow-1', flowType: definition.flowType, status: 'ACTIVE', chatId: 'group@g.us',
      identityId: 'identity:user@c.us', scopeId: 'scope-1',
      state: { currentStepId: 'title', history: [], data: {} }, expiresAt: new Date('2099-01-01T00:00:00Z')
    };
    for (const changed of [{ scopeId: 'other-scope' }, { identityId: 'other-identity' }, { chatId: 'other@g.us' }, { id: 'other-session' }, { flowType: 'unrelated.flow' }]) {
      expect(await resolver.resolve({ ...snapshot, ...changed })).toBeUndefined();
    }
    expect(restarted.flowEngine.registerPromptHandler).not.toHaveBeenCalled();
    expect(await resolver.resolve(snapshot)).toBeDefined();
  });

  it.each(['create', 'pin'] as const)('persists the %s draft before the first prompt and cleans only a failed preparation', async (kind) => {
    const harness = createHarness();
    const key = `${kind === 'create' ? 'community-subgroup-draft' : 'community-subgroup-pin'}:scope-1:flow-1`;
    harness.flowEngine.startFlow.mockImplementationOnce(async (input) => {
      const session = { id: 'flow-1', flowType: input.definition.flowType } as FlowSessionSnapshot;
      expect(await harness.dataStore.get(key)).toBeUndefined();
      await input.onSessionCreated?.(session);
      expect(await harness.dataStore.get(key)).toMatchObject({ flowSessionId: session.id, flowType: session.flowType });
      await input.onSessionStartFailed?.(session, new Error('fixture preparation failure'));
      expect(await harness.dataStore.get(key)).toBeUndefined();
      return { flowSessionId: session.id };
    });
    await harness.run(kind === 'create' ? '/subgroup create' : '/pin', { replyTo: { messageId: 'quoted-1' } });
    expect(await harness.dataStore.get(key)).toBeUndefined();
  });

  it('declares long timeouts for managed subgroup creation and resumption', () => {
    expect(communitySubgroupsPlugin.manifest.services?.[0]?.methods).toContainEqual(expect.objectContaining({
      name: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
      timeoutMs: COMMUNITY_SUBGROUPS_CANDIDATE_TIMEOUT_MS
    }));
    expect(communitySubgroupsPlugin.manifest.services?.[0]?.methods).toContainEqual(expect.objectContaining({
      name: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
      timeoutMs: COMMUNITY_SUBGROUPS_COMPLETE_TIMEOUT_MS
    }));
    expect(communitySubgroupsPlugin.manifest.services?.[0]?.methods).toContainEqual(expect.objectContaining({
      name: COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
      timeoutMs: COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_TIMEOUT_MS
    }));
  });

  it('parses mentioned members, WIDs, and phone-like tokens', () => {
    expect(parseParticipantReferences('@15551234567 alice@c.us +351 912 345 678', ['mentioned@c.us'])).toEqual([
      'mentioned@c.us',
      '+15551234567',
      'alice@c.us',
      '+351912345678'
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

  it('blocks raw title changes when the event ownership service owns the subgroup', async () => {
    const eventOwnershipServiceCall = vi.fn(async () => ({
      kind: 'owned' as const,
      eventId: 'evt-owned'
    }));
    const harness = createHarness({ eventOwnershipServiceCall });

    const result = await harness.run('/title Bloco em Eden: terca-feira 14-07-26');

    expect(result.pluginActions).toBeUndefined();
    expect(result.text).toBe('This subgroup is managed by event evt-owned. Use /event edit evt-owned instead of /title.');
    expect(eventOwnershipServiceCall).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID,
      method: EVENT_SUBGROUP_OWNERSHIP_RESOLVE_METHOD,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      input: {
        subgroupChatId: 'group@g.us'
      }
    }));
  });

  it('keeps stored event ownership authoritative when the events plugin is disabled', async () => {
    const eventOwnershipServiceCall = vi.fn(async () => ({
      kind: 'owned' as const,
      eventId: 'evt-disabled-owner'
    }));
    const harness = createHarness({ eventOwnershipServiceCall, eventsPluginEnabled: false });

    const result = await harness.run('/title Unsafe rename');

    expect(result.pluginActions).toBeUndefined();
    expect(result.text).toContain('/event edit evt-disabled-owner');
    expect(eventOwnershipServiceCall).toHaveBeenCalledOnce();
    expect(harness.eventsEnabledFor).not.toHaveBeenCalled();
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
      voterIdentityId: 'identity:user@c.us',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).resolves.toBe(true);

    expect(transport.sentMessages).toMatchObject([
      { kind: 'pinMessage', payload: { messageId: 'message-to-pin', durationSeconds: 604800 } },
      { kind: 'text', chatId: 'group@g.us', payload: { options: { quotedMessageId: 'message-to-pin' } } }
    ]);
  });

  it('passes the quoted message id unchanged to the fixed whatsmeow pin owner', async () => {
    const harness = createHarness();
    const quotedMessageId = 'false_group@g.us_message-to-pin_351900000001@c.us';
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
    const featureProvider = new MockTransportAdapter();
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText', 'pinMessage']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: featureProvider,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage']),
        kind: 'socket',
        eventMode: 'silent'
      }
    ], {
      mode: 'hybrid',
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress: async (wid) => wid,
        resolveGroupParticipantAddress: async (wid) => wid,
        resolveMentionAddress: async (wid) => wid
      }
    });

    await expect(handler({
      flowPromptId: 'prompt-1',
      purpose: 'flow.test.duration',
      flowSessionId: 'flow-1',
      stepId: 'duration',
      voterIdentityId: 'identity:user@c.us',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).resolves.toBe(true);

    expect(primary.sentMessages).toMatchObject([
      { kind: 'pinMessage', payload: { messageId: quotedMessageId, durationSeconds: 604800 } },
      { kind: 'text', chatId: 'group@g.us', payload: { options: { quotedMessageId } } }
    ]);
    expect(featureProvider.sentMessages).toEqual([]);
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
        throw new Error('native pin request failed: secret-message-id');
      }
    }
    const transport = new FailingPinTransport();

    await expect(handler({
      flowPromptId: 'prompt-1',
      purpose: 'flow.test.duration',
      flowSessionId: 'flow-1',
      stepId: 'duration',
      voterIdentityId: 'identity:user@c.us',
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
    const resolveIdentityReference = vi.fn().mockRejectedValue(
      new Error('participant identity unavailable')
    );
    const harness = createHarness({
      config: { maxParticipants: 5 },
      createSubgroupServiceCall,
      resolveIdentityReference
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
      voterIdentityId: 'identity:user@c.us',
      voterWid: 'user@c.us',
      selectedOptions: [],
      selectionRule: PollSelectionRule.SINGLE
    }, new MockTransportAdapter())).resolves.toBe(true);

    expect(createSubgroupServiceCall).toHaveBeenNthCalledWith(1, expect.objectContaining({
      serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
      method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity:user@c.us',
      input: {
        title: 'Launch Crew',
        parentCommunityWid: 'community@g.us'
      }
    }));
    expect(createSubgroupServiceCall).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
      input: expect.objectContaining({ chatId: 'child@g.us' })
    }));
    expect(createSubgroupServiceCall).toHaveBeenNthCalledWith(3, expect.objectContaining({
      method: COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
      input: expect.objectContaining({ chatId: 'child@g.us', description: 'Launch coordination' })
    }));
    expect(createSubgroupServiceCall).toHaveBeenNthCalledWith(4, expect.objectContaining({
      method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
      input: expect.objectContaining({ participantWids: ['friend@c.us'] })
    }));
    expect(resolveIdentityReference).not.toHaveBeenCalled();
  });

  it('registers a subgroup creation service that applies scoped config policy', async () => {
    const createManagedCommunitySubgroupCandidate = vi.fn(async (input: {
      title: string;
      parentCommunityWid: string;
      creatorIdentityId: string;
    }) => ({
      created: {
        chatId: 'child@g.us',
        title: input.title,
        participants: {},
        requiredCreator: REQUIRED_CREATOR,
        intendedParentCommunityJid: input.parentCommunityWid
      }
    }));
    const serviceContext: HostPluginServiceContext = {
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
          sendMessagesPermission: 'admins_only'
        }
      })),
      enabledFor: vi.fn(async () => true),
      resolveIdentityReference: vi.fn(async (reference: string) =>
        identityAddressResolution(reference, [reference], reference)
      ),
      platform: {
        transport: {} as never,
        communityOperations: {
          createManagedCommunitySubgroupCandidate
        } as never
      }
     };
    const services = communitySubgroupsPlugin.registerServices?.(serviceContext);
    const method = services?.[0]?.methods[0];
    if (!method) {
      throw new Error('Expected subgroup creation service method.');
    }

    await expect(method.handler(method.inputSchema.parse({
      title: 'Launch Crew',
      parentCommunityWid: 'community@g.us'
    }), {
      callerPluginId: communitySubgroupsPlugin.manifest.pluginId,
      providerPluginId: communitySubgroupsPlugin.manifest.pluginId,
      serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
      method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity:user@c.us',
      actorWid: 'user@c.us'
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' }
    });
    expect(createManagedCommunitySubgroupCandidate).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      title: 'Launch Crew',
      parentCommunityWid: 'community@g.us',
      creatorIdentityId: 'identity:user@c.us'
    });
  });

  it('registers a strict subgroup resume service that uses the provider policy', async () => {
    const completeManagedCommunitySubgroup = vi.fn(async (input: {
      chatId: string;
      title: string;
      requiredCreator: typeof REQUIRED_CREATOR;
      participantWids: string[];
      participants?: Record<string, unknown> | undefined;
    }) => ({
      created: {
        chatId: input.chatId,
        title: input.title,
        requiredCreator: input.requiredCreator,
        participants: input.participants ?? {}
      },
      participantCount: input.participantWids.length
    }));
    const serviceContext: HostPluginServiceContext = {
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
          joinApproval: true
        }
      })),
      enabledFor: vi.fn(async () => true),
      resolveIdentityReference: vi.fn(async (reference: string) =>
        identityAddressResolution(reference, [reference], reference)
      ),
      platform: {
        transport: {} as never,
        communityOperations: {
          completeManagedCommunitySubgroup
        } as never
      }
     };
    const services = communitySubgroupsPlugin.registerServices?.(serviceContext);
    const method = services?.[0]?.methods.find(({ name }) => name === COMMUNITY_SUBGROUPS_COMPLETE_METHOD);
    if (!method) {
      throw new Error('Expected subgroup resume service method.');
    }
    const persistedInvite = {
      statusCode: 403,
      message: 'private invitation sent',
      isGroupCreator: false,
      isInviteV4Sent: true,
      requiredCreatorMembershipStatus: 'invite_pending' as const
    };

    expect(method.inputSchema.safeParse({
      chatId: 'child@g.us',
      title: 'Launch Crew',
      participantWids: ['friend@c.us'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    }).success).toBe(false);

    const result = await method.handler(method.inputSchema.parse({
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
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
      method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity:user@c.us',
      actorWid: 'user@c.us'
    });
    expect(method.outputSchema.parse(result)).toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 1
    });
    expect(method.outputSchema.parse(result)).toMatchObject({
      created: {
        participants: {
          'friend@c.us': {
            requiredCreatorMembershipStatus: 'invite_pending'
          }
        }
      }
    });
    expect(method.inputSchema.safeParse({
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: [],
      participants: {
        'friend@c.us': {
          ...persistedInvite,
          requiredCreatorMembershipStatus: 'unknown_state'
        }
      },
      parentCommunityWid: 'community@g.us'
    }).success).toBe(false);
    expect(completeManagedCommunitySubgroup).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      description: 'Launch coordination',
      participantWids: ['friend@c.us'],
      participants: {
        'friend@c.us': persistedInvite
      },
      parentCommunityWid: 'community@g.us',
      creationPolicy: {
        ...defaultCommunitySubgroupCreationPolicy,
        joinApproval: true
      }
    });
  });
});

function createHarness(input: {
  config?: Record<string, unknown> | undefined;
  metadata?: GroupMetadataSnapshot | undefined;
  createSubgroupServiceCall?: ReturnType<typeof vi.fn> | undefined;
  eventOwnershipServiceCall?: ReturnType<typeof vi.fn> | undefined;
  eventsPluginEnabled?: boolean | undefined;
  resolveIdentityReference?: ReturnType<typeof vi.fn> | undefined;
} = {}) {
  const guard = {
    authorize: vi.fn().mockResolvedValue({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }),
    enforceRateLimit: vi.fn(async (_context: unknown, _metadata: unknown, decision: unknown) => decision)
  };
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    communitySubgroupsPlugin.manifest.messageNamespace,
    communitySubgroupsPlugin.manifest.defaultMessages
  );
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), 'official.community-events', eventsMessages);
  const router = new CommandRouter(guard as never, undefined, false, i18n);
  const dataStore = new MemoryPluginDataStore();
  const currentMetadata = () => input.metadata ?? defaultChildMetadata();
  const flowEngine = {
    startFlow: vi.fn(async (input: FlowStartInput) => {
      await input.onSessionCreated?.({ id: 'flow-1', flowType: input.definition.flowType } as FlowSessionSnapshot);
      return { flowSessionId: 'flow-1' };
    }),
    registerDefinitionResolver: vi.fn((_registration: FlowDefinitionResolverRegistration) => undefined),
    registerPromptHandler: vi.fn((_purpose: string, _handler: FlowPromptLockHandler) => undefined),
    getSessionSnapshot: vi.fn(async (): Promise<FlowSessionSnapshot | undefined> => undefined)
  };
  const createSubgroupServiceCall = input.createSubgroupServiceCall ?? vi.fn();
  const eventOwnershipServiceCall = input.eventOwnershipServiceCall ?? vi.fn(async () => ({ kind: 'unowned' as const }));
  const eventsEnabledFor = vi.fn(async () => input.eventsPluginEnabled ?? true);
  const commandContext: HostPluginCommandContext = {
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
    services: {
      call: vi.fn(async (request: { serviceId: string }) => request.serviceId === EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID
        ? eventOwnershipServiceCall(request)
        : createSubgroupServiceCall(request))
    },
    configFor: vi.fn(async () => input.config ?? {}),
    enabledFor: vi.fn(async () => true),
    setConfig: vi.fn(),
    resolveIdentityReference: input.resolveIdentityReference ?? vi.fn(async (reference: string) =>
      identityAddressResolution(reference, [reference], reference)
    ),
    catalog: {
      listManifests: vi.fn(() => []),
      enabledFor: eventsEnabledFor,
      configFor: vi.fn(async () => ({}))
    },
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
  };
  communitySubgroupsPlugin.registerCommands?.(commandContext);
  return {
    router,
    dataStore,
    flowEngine,
    commandContext,
    eventsEnabledFor,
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
        transport: new MockTransportAdapter('bot@mock', [], [], {}, {
          'group@g.us': currentMetadata()
        }),
        actor: testMessageActor('user@c.us')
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
