import { PollSelectionRule } from '@prisma/client';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import type { GroupCapabilities, NormalizedMessage } from '../../../support/transportTypes';
import type { MessageActor } from '../../../../src/platform/identity/messageActor';
import { identityAddressResolution, testMessageActor } from '../../../identityAddressTestDouble';
import { I18nService } from '../../../../src/platform/i18n';
import { BUNDLED_PLUGINS } from '../../../../src/platform/pluginRuntime/registry';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { assistantManifest } from '../../../../.cache/official-plugin-tests/legacy-assistant/manifest';
import { nlAssistantPlugin } from '../../../../.cache/official-plugin-tests/legacy-assistant';
import { registerAssistantCommands } from '../../../../.cache/official-plugin-tests/legacy-assistant/commands';
import { askAssistant } from '../../../../.cache/official-plugin-tests/legacy-assistant/service';
import { AssistantPersonalityStore } from '../../../../src/platform/nlAssistant/personalityStore';
import { MemoryWorkflowRunStore } from '../../../../src/platform/workflows/memoryStore';
import { createAssistantHooks } from '../../../../.cache/official-plugin-tests/legacy-assistant/hooks';
import {
  AnthropicAssistantModel,
  ASSISTANT_RESPONSE_DISPATCHED_FIELD,
  ASSISTANT_FINAL_TEXT_MAX_CHARACTERS,
  ASSISTANT_MODEL_PROVIDERS,
  DEFAULT_OPENAI_ASSISTANT_MODEL,
  GoogleGeminiAssistantModel,
  OllamaAssistantModel,
  OpenAiAssistantModel,
  OpenRouterAssistantModel,
  AssistantRunRegistry,
  MemoryAssistantAmbientContextStore,
  MemoryAssistantThreadStore,
  buildAssistantContext,
  commandInventoryForAssistant,
  createCoreAssistantTools,
  createExternalAssistantModel,
  parseAssistantConfig,
  resolveAssistantQuoteThread,
  runAssistant,
  type AssistantHelpSnapshot,
  type AssistantTool,
  type AssistantModel
} from '../../../../src/platform/nlAssistant';
import {
  assistantQuotaDimensions,
  type AssistantQuotaObservation,
  type AssistantQuotaReservation,
  type AssistantQuotaReservationInput,
  type AssistantQuotaStore,
  type AssistantQuotaUsageRecord
} from '../../../../src/platform/nlAssistant';
import { doasManifest } from '../../../fixtures/retired-doas/manifest';
import { historicalManifest } from '../../../fixtures/historicalHost';
import { pollAssistantManifest } from '../../../../.cache/official-plugin-tests/poll-assistant/src/manifest';
import { summarizeOfficialPluginConfig } from '../../../../.cache/official-plugin-tests/legacy-assistant/contextSummaries';
import { cancelPendingAssistantToolApprovals } from '../../../../.cache/official-plugin-tests/legacy-assistant/execution';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { MockTransportAdapter } from '../../../support/transportTypes';
import { MemoryPluginDataStore, normalizedMessage, runtimeContext } from './testUtils';

describe('official.nl-assistant', () => {
  it('has a valid manifest and conservative default config', () => {
    expect(() => validatePluginManifest(assistantManifest)).not.toThrow();
    expect(parseAssistantConfig({})).toMatchObject({
      enabled: false,
      respondToMentions: true,
      requireConfirmation: true,
      allowCommandExecution: true,
      acknowledgement: {
        enabled: true,
        delaySeconds: 10,
        text: ''
      },
      access: {
        allowScopeMemberMentions: false
      },
      failure: {
        text: ''
      },
      model: {
        provider: 'deterministic',
        reasoningEffort: 'medium',
        turnTimeoutSeconds: 45
      },
      ambientContext: {
        enabled: false,
        maxMessages: 12,
        maxMessageCharacters: 500
      },
      quota: {
        enabled: true,
        mode: 'enforce',
        accountDailyLimit: 20,
        accountMonthlyLimit: 500,
        scopeDailyLimit: 200
      }
    });
    expect(ASSISTANT_MODEL_PROVIDERS).toEqual(['deterministic', 'accounts']);
    expect(parseAssistantConfig({ ambientContext: { maxMessages: 200 } }).ambientContext.maxMessages).toBe(200);
    expect(() => parseAssistantConfig({ ambientContext: { maxMessages: 201 } })).toThrow();
    expect(() => parseAssistantConfig({
      acknowledgement: { text: '{{#if unknown}}Working{{/if}}' }
    })).toThrow(/unknown (?:template variable|condition field) \{unknown\}/i);
    expect(() => parseAssistantConfig({
      failure: { text: '{{#if isPrivate}}Unavailable' }
    })).toThrow(/unclosed/i);
    expect(parseAssistantConfig({ advisoryOnly: false })).not.toHaveProperty('advisoryOnly');
  });

  it('retains its identity without a bundled installation', () => {
    expect(BUNDLED_PLUGINS.map((plugin) => plugin.manifest.pluginId)).not.toContain('official.nl-assistant');
    expect(nlAssistantPlugin.manifest.pluginId).toBe('official.nl-assistant');
  });

  it('applies the scope style and learning rules to immediate and deferred group and private replies', async () => {
    const personality = new AssistantPersonalityStore({} as never, new MemoryPluginEphemeralStore(), 'binding', 'account', () => 'identity-bot');
    const ticket = { id: 'opted-in-room', generation: 3 };
    const style = { tone: 'professional', emoji: 'off' } as const;
    const learnedPersonality = { scopeName: 'Harbor Club', habits: [{ habit: 'Brief replies', members: 5, days: 8 }],
      expressions: [{ use: 'agreement' as const, wording: 'alinho', members: 4, days: 7 }], vocabulary: [] };
    const presentation = vi.spyOn(personality, 'replyPresentation').mockResolvedValue({ replyStyle: style, learnedPersonality });
    vi.spyOn(personality, 'groupProfile').mockResolvedValue({ ...ticket, mode: 'REVIEW', summary: [] });
    const sent = vi.spyOn(personality, 'sent').mockResolvedValue();
    // The store resolves the Bot Profile this bot links in the chat (12-14); here the scope id names it.
    vi.spyOn(personality, 'address').mockImplementation(async (unitId, groupWid, expected) =>
      !expected || expected === 'identity-bot' ? { botIdentityId: 'identity-bot', unitId, profileId: unitId, groupWid } : undefined);
    const configure = vi.spyOn(personality, 'configure').mockResolvedValue(true);
    const memberProfile = vi.spyOn(personality, 'memberProfile').mockResolvedValue({ ...ticket, mode: 'REVIEW', summary: [] });
    const model = fakeModel({ kind: 'final', text: 'The open decision is capacity.' });
    const decide = vi.spyOn(model, 'decide');
    const hooks = createAssistantHooks({ ...assistantRuntime({ enabled: true }), assistantPersonality: personality }, { model });
    const actions = await hooks.onMessage?.(messageEvent({ body: '@bot Summarize Saturday.', mentionedWids: ['bot@mock'] }));
    expect(actions).toContainEqual(expect.objectContaining({ type: 'message.sendText', assistantPersonalityTicket: ticket }));
    expect(sent).not.toHaveBeenCalled();

    const runs = new MemoryWorkflowRunStore();
    let resume: ((run: Awaited<ReturnType<typeof runs.get>>, sender: unknown) => Promise<void>) | undefined;
    const harness = assistantHarness({ config: { enabled: true, acknowledgement: { enabled: false } }, personality, model, flowEngine: {
      workflowRuns: runs, workflowRuntimeBindingId: 'test-runtime', assistantContinuationQueue: {}, enqueueWorkflowRun: vi.fn(),
      registerPromptHandler: vi.fn(), registerWorkflowRunHandler: (_: string, handler: typeof resume) => { resume = handler; }
    } });
    await harness.run('/assistant personality forget');
    expect(configure).not.toHaveBeenCalled();
    const denied = assistantHarness({ personality, canConfigureScope: false });
    await expect(denied.run('/assistant personality active')).resolves.toMatchObject({ text: expect.stringContaining('whole Bot Profile') });
    expect(configure).not.toHaveBeenCalled();
    await harness.run('/assistant personality review');
    const address = { botIdentityId: 'identity-bot', groupWid: 'group@g.us', unitId: 'scope-1', profileId: 'scope-1' };
    expect(configure).toHaveBeenCalledWith(address, 'REVIEW');
    await harness.run('/assistant personality forget confirm');
    expect(configure).toHaveBeenCalledWith(address, 'FORGET');
    const queued = await harness.ask('Summarize Saturday.', { group: true });
    expect(queued.reply).toBe(false);
    const sender = { sendText: vi.fn().mockResolvedValue({ messageId: 'sent-1' }) };
    await resume!((await runs.list())[0], sender);
    expect(sent).toHaveBeenCalledWith(address, ticket, 'sent-1', 'The open decision is capacity.');
    const pm = await harness.ask('Summarize Monday.', { actorWid: 'member@c.us', messageId: 'member-private-question' });
    expect(pm.reply).toBe(false);
    await resume!((await runs.list())[0], sender);
    expect(memberProfile).toHaveBeenCalledWith('scope-1', 'identity:member@c.us', 'identity-bot');
    memberProfile.mockClear();
    const immediate = assistantHarness({ config: { enabled: true }, personality, model });
    await immediate.ask('Summarize Tuesday.', { actorWid: 'member@c.us' });
    expect(memberProfile).toHaveBeenCalledWith('scope-1', 'identity:member@c.us', 'identity-bot');
    expect(sent).toHaveBeenCalledTimes(1);
    expect(presentation).toHaveBeenCalledWith('scope-1', 'identity-bot', { groupWid: 'group@g.us' }, expect.stringContaining('Saturday'), undefined);
    expect(presentation).toHaveBeenCalledWith('scope-1', 'identity-bot', { memberIdentityId: 'identity:member@c.us' }, expect.stringContaining('Monday'), undefined);
    expect(decide.mock.calls).toHaveLength(4);
    for (const [input] of decide.mock.calls) expect(input.context).toMatchObject({ replyStyle: style, learnedPersonality });
  });

  it('gives a private run its own chat\'s latest messages, photos included, while a group run still needs the setting', async () => {
    const model = fakeModel({ kind: 'final', text: 'private answer' });
    const ambientStore = new MemoryAssistantAmbientContextStore();
    const photo = { chatId: 'member@c.us', waMsgId: 'photo-1', authorWid: 'member@c.us', senderWid: 'member@c.us', fromMe: false,
      timestamp: '2026-06-12T11:58:00.000Z', type: 'image', text: '', content: { media: { kind: 'image' as const } } };
    const resolveAmbientConversation = vi.fn(async (request: Parameters<MemoryAssistantAmbientContextStore['resolve']>[0]) =>
      ambientStore.resolve({ ...request, supplementalRecords: [photo] }));
    const harness = assistantHarness({ config: { enabled: true, ambientContext: { enabled: false } }, model, resolveAmbientConversation });

    await harness.ask('Which of my photos should the club use?', { actorWid: 'member@c.us' });
    expect(resolveAmbientConversation).toHaveBeenCalledOnce();
    const context = vi.mocked(model.decide).mock.calls[0]![0].context as { ambientConversation?: { source: string; messages: unknown[] } };
    expect(context.ambientConversation).toMatchObject({ source: 'count_bounded_private_messages',
      messages: [expect.objectContaining({ waMsgId: 'photo-1', type: 'image' })] });

    await harness.ask('What are we deciding?', { group: true });
    expect(resolveAmbientConversation).toHaveBeenCalledOnce();
  });

  it('lists a queued group clarification\'s questions with their likely answers', async () => {
    const model = fakeModel({ kind: 'clarify', question: 'Happy to help plan the club climbing day! Two quick questions first:',
      questions: [{ question: 'Which day?', options: ['Saturday', 'Sunday'] }, { question: 'Which crag?', options: ['Sintra', 'Cascais'] }] });
    const runs = new MemoryWorkflowRunStore();
    let resume: ((run: Awaited<ReturnType<typeof runs.get>>, sender: unknown) => Promise<void>) | undefined;
    const harness = assistantHarness({ config: { enabled: true, acknowledgement: { enabled: false } }, model, flowEngine: {
      workflowRuns: runs, workflowRuntimeBindingId: 'test-runtime', assistantContinuationQueue: {}, enqueueWorkflowRun: vi.fn(),
      registerPromptHandler: vi.fn(), registerWorkflowRunHandler: (_: string, handler: typeof resume) => { resume = handler; }
    } });
    expect((await harness.ask('Plan the club climbing day.', { group: true })).reply).toBe(false);
    const sender = { sendText: vi.fn().mockResolvedValue({ messageId: 'sent-1' }) };
    await resume!((await runs.list())[0], sender);
    expect(sender.sendText).toHaveBeenCalledOnce();
    expect(sender.sendText.mock.calls[0]![1]).toBe('Happy to help plan the club climbing day! Two quick questions first:\n\n'
      + '1. Which day?\n• Saturday\n• Sunday\n\n2. Which crag?\n• Sintra\n• Cascais');
  });

  it('saves Auto through the scope command and can return to a fixed level', async () => {
    const harness = assistantHarness();
    await harness.run('/assistant config model.reasoningEffort=auto');
    expect(harness.config.model).toMatchObject({ reasoningEffort: 'auto' });
    await harness.run('/assistant config model.reasoningEffort=high');
    expect(harness.config.model).toMatchObject({ reasoningEffort: 'high' });
  });

  it('supports assistant status and on/off commands', async () => {
    const harness = assistantHarness();

    await expect(harness.run('/assistant status')).resolves.toMatchObject({
      text: expect.stringContaining('enabled=false')
    });
    await expect(harness.run('/assistant status')).resolves.toMatchObject({
      text: expect.stringContaining('groupTriggers=true')
    });
    await expect(harness.run('/assistant status')).resolves.toMatchObject({
      text: expect.stringContaining('accounts=')
    });
    await expect(harness.run('/assistant on')).resolves.toMatchObject({
      text: 'Assistant natural-language mode is enabled for this Bot Profile.'
    });
    expect(harness.config.enabled).toBe(true);
    await harness.run('/assistant off');
    expect(harness.config.enabled).toBe(false);
  });

  it('records which accounts and models answered, with tokens, in the interaction audit', async () => {
    const usage = { calls: 2, failedCalls: 1, inputTokens: 900, outputTokens: 60, unreportedCalls: 0,
      accounts: [{ accountId: 'acct-a', provider: 'openai', model: 'gpt-test', locality: 'cloud' as const, calls: 2, failedCalls: 1, inputTokens: 900, outputTokens: 60 }] };
    const model = { ...fakeModel({ kind: 'final', text: 'assistant answer' }), usageSummary: () => usage };
    const hooks = createAssistantHooks(assistantRuntime({ enabled: true }), { model });
    const actions = await hooks.onMessage?.(messageEvent({ body: '@bot what can you do?', mentionedWids: ['bot@mock'] }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({ model: usage })
    }));
    expect(JSON.stringify(actions)).not.toContain('apiKey');
  });

  it('handles mentions only when config is enabled and the bot is mentioned', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const disabled = createAssistantHooks(assistantRuntime({ enabled: false }), { model });

    // A mention of a disabled assistant does nothing but record why (crew routing diagnostics, 12-14).
    await expect(disabled.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }))).resolves.toEqual([expect.objectContaining({ type: 'audit.record', action: 'assistant.crew_request',
      metadataJson: expect.objectContaining({ outcome: 'disabled', direct: true }) })]);

    const explainPermission = vi.fn().mockResolvedValue({
      allowed: true,
      reasons: ['Allowed to perform assistant.allowed.']
    });
    const enabled = createAssistantHooks(assistantRuntime({ enabled: true }, { explainPermission }), { model });
    await expect(enabled.onMessage?.(messageEvent({
      body: 'what can you do?',
      mentionedWids: []
    }))).resolves.toBeUndefined();

    const actions = await enabled.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      quotedMessageId: 'msg-1',
      text: 'assistant answer'
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({
        invocation: 'mention',
        chatSurface: 'group',
        threadRole: 'starter'
      })
    }));
    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({
        message: expect.objectContaining({
          mentionsBot: true
        })
      })
    }));
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity:admin@c.us',
      action: 'assistant.allowed',
      unitId: 'scope-1',
      pluginId: assistantManifest.pluginId,
      groupId: 'group-1',
      groupWid: 'group@g.us',
      requiresCurrentManagedGroupMembership: true
    }));
    expect(explainPermission).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.configure'
    }));
  });

  it.each([
    '@bot how to remove someone?',
    '@bot como remover alguém?'
  ])('delegates group help questions through the scoped help snapshot callback: %s', async (body) => {
    const snapshot = {
      version: 1,
      features: [{
        featureId: 'doas',
        title: 'Do As',
        summary: 'Manage a group.',
        aliases: ['doas'],
        topics: [{
          topicId: 'members',
          title: 'Members',
          summary: 'Manage members.',
          instructions: ['You must be a group admin.'],
          examples: [],
          keywords: ['remove'],
          requiresConfirmation: true,
          dangerous: true,
          leaves: [{
            leafId: '/doas remove',
            title: 'Remove a member',
            description: 'Remove one member.',
            usage: '/doas remove @person',
            examples: ['/doas remove @Alice'],
            aliases: ['/doas remove'],
            keywords: ['remove'],
            requiresConfirmation: true,
            dangerous: true
          }]
        }]
      }]
    } satisfies AssistantHelpSnapshot;
    const assistantHelpSnapshotFor = vi.fn().mockResolvedValue(snapshot);
    const hooks = createAssistantHooks(assistantRuntime(
      { enabled: true },
      { assistantHelpSnapshotFor }
    ), {
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'help-get-1',
          name: 'assistant.help.get',
          input: { featureId: 'doas', topicId: 'members', leafId: '/doas remove' }
        }]
      })
    });

    const actions = await hooks.onMessage?.(messageEvent({
      body,
      mentionedWids: ['bot@mock']
    }));

    expect(assistantHelpSnapshotFor).toHaveBeenCalledWith(expect.objectContaining({
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      surface: 'group'
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: expect.stringContaining('/doas remove @person')
    }));
  });

  it('denies mention invocations without assistant.allowed', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const explainPermission = vi.fn().mockResolvedValue({
      allowed: false,
      reasons: ['No role or override grants assistant.allowed.']
    });
    const hooks = createAssistantHooks(assistantRuntime({ enabled: true }, { explainPermission }), { model });

    const actions = await hooks.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }));

    expect(actions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.crew_request',
      metadataJson: expect.objectContaining({ outcome: 'declined_access' })
    }), expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.mention.denied',
      metadataJson: {
        reasons: ['No role or override grants assistant.allowed.']
      }
    })]);
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('allows current managed scope members when the scoped assistant setting enables it', async () => {
    const model = fakeModel({ kind: 'final', text: 'member answer' });
    const explainPermission = vi.fn().mockResolvedValue({
      allowed: true,
      reasons: ['Allowed through current managed group membership.']
    });
    const hooks = createAssistantHooks(assistantRuntime({
      enabled: true,
      access: {
        allowScopeMemberMentions: true
      }
    }, { explainPermission }), { model });

    const actions = await hooks.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: 'member answer'
    }));
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      action: 'assistant.allowed',
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_unit',
      allowCurrentManagedGroupMember: true
    }));
  });

  it('omits ambient group context unless the scoped setting enables it', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const resolveAssistantAmbientConversation = vi.fn(async () => ({
      source: 'count_bounded_group_messages' as const,
      relevancePolicy: 'candidate_only' as const,
      window: {
        maxMessages: 1,
        returnedMessages: 0,
        referenceTimestamp: '2026-06-12T12:00:00.000Z'
      },
      messages: []
    }));
    const enabled = createAssistantHooks({
      ...assistantRuntime({ enabled: true }),
      resolveAssistantAmbientConversation
    }, { model });

    await enabled.onMessage?.(messageEvent({
      id: 'prompt-1',
      body: '@bot what are we deciding?',
      mentionedWids: ['bot@mock']
    }));

    expect(resolveAssistantAmbientConversation).not.toHaveBeenCalled();
    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.not.objectContaining({
        ambientConversation: expect.anything()
      })
    }));
  });

  it('passes bounded ambient group messages as candidate-only context when enabled', async () => {
    const model = fakeModel({ kind: 'final', text: 'ambient answer' });
    const ambientStore = new MemoryAssistantAmbientContextStore();
    ambientStore.remember(normalizedMessage({
      id: 'old-1',
      body: 'old message that remains eligible by count',
      timestamp: new Date('2026-06-12T11:30:00Z')
    }));
    ambientStore.remember(normalizedMessage({
      id: 'command-1',
      body: '/doas lock',
      timestamp: new Date('2026-06-12T11:57:00Z')
    }));
    ambientStore.remember(normalizedMessage({
      id: 'ambient-1',
      body: 'Alice prefers Saturday',
      timestamp: new Date('2026-06-12T11:58:00Z')
    }));
    ambientStore.remember(normalizedMessage({
      id: 'ambient-2',
      body: 'Bob prefers Sunday with a longer explanation',
      timestamp: new Date('2026-06-12T11:59:00Z')
    }));
    ambientStore.remember(normalizedMessage({
      id: 'other-chat-1',
      chatId: 'other@g.us',
      body: 'other group context',
      timestamp: new Date('2026-06-12T11:59:30Z')
    }));
    ambientStore.remember(normalizedMessage({
      id: 'prompt-1',
      body: '@bot which day seems better?',
      mentions: [{ wid: 'bot@mock', token: '@bot' }],
      timestamp: new Date('2026-06-12T12:00:00Z')
    }));
    const enabled = createAssistantHooks({
      ...assistantRuntime({
        enabled: true,
        ambientContext: {
          enabled: true,
          maxMessages: 3,
          maxMessageCharacters: 24
        }
      }),
      resolveAssistantAmbientConversation: (input) => Promise.resolve(ambientStore.resolve(input))
    }, { model });

    await enabled.onMessage?.(messageEvent({
      id: 'prompt-1',
      body: '@bot which day seems better?',
      mentionedWids: ['bot@mock']
    }));

    const context = (model.decide as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].context;
    expect(context.ambientConversation).toMatchObject({
      source: 'count_bounded_group_messages',
      relevancePolicy: 'candidate_only',
      window: {
        maxMessages: 3,
        returnedMessages: 3,
        referenceTimestamp: expect.any(String)
      }
    });
    expect(context.ambientConversation.messages.map((message: { waMsgId: string }) => message.waMsgId))
      .toEqual(['old-1', 'ambient-1', 'ambient-2']);
    expect(context.ambientConversation.messages[2].text.length).toBeLessThanOrEqual(24);
    expect(context.ambientConversation.messages[0]).toMatchObject({
      role: 'other',
      source: 'ambient_context_store',
      ageMinutes: expect.any(Number)
    });
  });

  it('recovers older count-bounded ambient messages with persisted sender identity metadata', () => {
    const ambientStore = new MemoryAssistantAmbientContextStore();
    const prompt = normalizedMessage({
      id: 'prompt-1',
      body: '@bot what did Bruno say?',
      timestamp: new Date('2026-06-12T12:00:00Z')
    });

    const context = ambientStore.resolve({
      unitId: 'scope-1',
      message: prompt,
      maxMessages: 100,
      maxMessageCharacters: 200,
      supplementalRecords: [{
        chatId: prompt.chatId,
        waMsgId: 'persisted-1',
        authorWid: '100000000000023@lid',
        senderWid: '100000000000023@lid',
        authorIdentityId: 'identity-diogo',
        authorDisplayName: 'Vasco Teixeira',
        fromMe: false,
        timestamp: '2026-06-11T12:00:00.000Z',
        type: 'chat',
        text: 'An older message remains available by count.'
      }]
    });

    expect(context?.window).toMatchObject({
      maxMessages: 100,
      returnedMessages: 1,
      referenceTimestamp: '2026-06-12T12:00:00.000Z'
    });
    expect(context?.messages[0]).toMatchObject({
      waMsgId: 'persisted-1',
      authorIdentityId: 'identity-diogo',
      authorDisplayName: 'Vasco Teixeira',
      ageMinutes: 1440
    });
  });

  it('does not execute a mentioned mutation when durable task storage is unavailable', async () => {
    const promptChoice = vi.fn().mockResolvedValue({ flowPromptId: 'prompt-1', messageIds: ['poll-1'] });
    const executeCommand = vi.fn().mockResolvedValue({
      commandBody: '/event',
      handled: true,
      responseText: 'event created',
      metadata: { plane: 'group_operation', invocation: 'group_only', conversation: 'same_chat', mutation: 'durable' }
    });
    const model = fakeModel({
      kind: 'tool_calls',
      calls: [{
        id: 'call-1',
        name: 'command.execute',
        input: { body: '/event' }
      }]
    });
    const commandHarness = assistantHarness();
    commandHarness.router.register('event', '*', {
      plane: 'group_operation',
      mutation: 'durable',
      dangerous: true
    }, async () => ({ handled: true, text: 'event created' }));
    const hooks = createAssistantHooks({
      ...assistantRuntime({ enabled: true, allowCommandExecution: true }),
      flowEngine: { promptChoice } as never,
      commandInventory: () => commandHarness.router.listCommands(),
      executeCommand
    }, { model });

    const actions = await hooks.onMessage?.(messageEvent({
      body: '@bot consegues iniciar uma criação de evento?',
      mentionedWids: ['bot@mock']
    }));

    expect(promptChoice).not.toHaveBeenCalled();
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({ decisionKind: 'final' })
    }));
    expect(actions).toContainEqual(expect.objectContaining({ type: 'message.sendText', text: expect.stringContaining('Confirmed task execution is unavailable') }));
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('does not start a guided chat archive flow before a task can be confirmed', async () => {
    const executeCommand = vi.fn(async (input: { body: string }) => ({
      commandBody: input.body,
      handled: true,
      responseText: 'Archive selection started.',
      metadata: {
        plane: 'system' as const,
        invocation: 'either' as const,
        conversation: 'group_ack_then_private' as const,
        mutation: 'durable' as const
      }
    }));
    const model = fakeModel({
      kind: 'tool_calls',
      calls: [{
        id: 'chatarchive',
        name: 'command.execute',
        input: { body: '/chatarchive' }
      }]
    });
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: true },
      executeCommand,
      model
    });
    harness.router.register('chatarchive', '*', {
      plane: 'system',
      invocation: 'either',
      conversation: 'group_ack_then_private',
      mutation: 'durable',
      help: {
        familyKey: 'core.help.family.chatArchive',
        descriptionKey: 'core.help.description.chatArchive',
        usage: '/chatarchive'
      },
      assistant: {
        summary: 'Start the guided chat archive downloader. The caller selects one or more readable archives, then chooses PDF or HTML.',
        intentTags: ['archive', 'history', 'download', 'transcript', 'document', 'pdf', 'html'],
        argumentHints: [
          'Do not add arguments. The guided flow asks the caller to choose a scope when needed, select archives, and choose one format.'
        ],
        examples: ['/chatarchive'],
        executable: true,
        requiresConfirmation: false
      }
    }, async () => ({ handled: true, text: 'sent' }));

    const result = await harness.ask('Open the guided chat archive downloader.');

    expect(result).toMatchObject({ reply: true, text: expect.stringContaining('Confirmed task execution is unavailable') });
    expect(executeCommand).not.toHaveBeenCalled();
    expect(model.decide).toHaveBeenCalledTimes(2);
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({
        decisionKind: 'final',
        proposedCommandCount: 1
      })
    }));
  });

  it('stops without a model summary after any tool reports a dispatched response', async () => {
    const model: AssistantModel = {
      decide: vi.fn(async (input) => {
        if ((input.history.at(-1)?.results ?? []).length > 0) {
          return { kind: 'final', text: 'duplicate tool summary' };
        }
        return {
          kind: 'tool_calls',
          calls: [{
            id: 'call-1',
            name: 'vendor.responds',
            input: {}
          }]
        };
      })
    };
    const executeTool = vi.fn().mockResolvedValue({
      id: 'call-1',
      name: 'vendor.responds',
      status: 'ok',
      content: {
        [ASSISTANT_RESPONSE_DISPATCHED_FIELD]: true,
        text: 'already sent'
      }
    });

    const result = await runAssistant({
      question: 'do the thing',
      context: assistantContextForModel(),
      config: parseAssistantConfig({ enabled: true }),
      tools: [{
        name: 'vendor.responds',
        description: 'Test tool that sends its own chat response.',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', additionalProperties: true },
        mutation: 'durable',
        dangerous: false,
        approval: 'never'
      }],
      model,
      executeTool
    });

    expect(result).toMatchObject({ kind: 'tool_response_dispatched', text: '' });
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('does not send a delayed acknowledgement for a completed private request', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const harness = assistantHarness({
      config: { enabled: true },
      model
    });

    await expect(harness.ask('what can you do?')).resolves.toMatchObject({
      text: 'assistant answer'
    });

    expect(harness.transport.sentMessages).toHaveLength(0);
  });

  it('queues a durable continuation without an immediate acknowledgement or blank handoff text', async () => {
    const store = new MemoryWorkflowRunStore();
    const enqueueWorkflowRun = vi.fn(async () => undefined);
    const model = fakeModel({ kind: 'final', text: 'Proposal ready' });
    const harness = assistantHarness({
      config: { enabled: true, acknowledgement: { enabled: true, text: '' } }, model,
      flowEngine: { workflowRuns: store, workflowRuntimeBindingId: 'test-runtime', assistantContinuationQueue: {}, enqueueWorkflowRun }
    });
    const result = await harness.ask('Make a Saturday poll');
    expect(result.reply).toBe(false);
    expect(result.text).toBe('');
    expect(model.decide).not.toHaveBeenCalled();
    expect(enqueueWorkflowRun).toHaveBeenCalledOnce();
    expect(harness.transport.sentMessages).toHaveLength(0);
  });

  it('does not acknowledge a failed workflow handoff', async () => {
    const store = new MemoryWorkflowRunStore();
    const harness = assistantHarness({
      config: { enabled: true, acknowledgement: { enabled: true, text: '' } },
      model: fakeModel({ kind: 'final', text: 'unused' }),
      flowEngine: { workflowRuns: store, workflowRuntimeBindingId: 'test-runtime', assistantContinuationQueue: {},
        enqueueWorkflowRun: vi.fn().mockRejectedValue(new Error('queue unavailable')) }
    });
    const result = await harness.ask('Make a Saturday poll');
    expect(result.text).toBeTruthy();
    expect(harness.transport.sentMessages).toHaveLength(0);
  });

  it('retries a queued timeout three times, then leaves the saved request awaiting input', async () => {
    const store = new MemoryWorkflowRunStore();
    const enqueueWorkflowRun = vi.fn().mockResolvedValue(undefined);
    let resume: ((run: Awaited<ReturnType<typeof store.get>>, sender: unknown) => Promise<void>) | undefined;
    const model = { decide: vi.fn().mockRejectedValue(new Error('Assistant model turn timed out')) };
    const engine = { workflowRuns: store, workflowRuntimeBindingId: 'test-runtime', assistantContinuationQueue: {}, enqueueWorkflowRun,
      registerPromptHandler: vi.fn(), cancelPromptBySubject: vi.fn().mockResolvedValue(undefined),
      registerWorkflowRunHandler: (_kind: string, handler: typeof resume) => { resume = handler; } };
    const harness = assistantHarness({ config: { enabled: true, acknowledgement: { enabled: false } }, model, flowEngine: engine });
    await harness.ask('Create a poll for this event');
    const runId = (await store.list())[0]!.id;
    const sender = { sendText: vi.fn().mockResolvedValue({ messageId: 'failure-message' }) };
    enqueueWorkflowRun.mockClear();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await resume!((await store.get(runId))!, sender);
      const saved = (await store.get(runId))!;
      expect((saved.state.continuation as { failureCount: number }).failureCount).toBe(attempt);
      expect(saved.leaseToken).toBeUndefined();
    }
    expect(model.decide).toHaveBeenCalledTimes(3);
    expect(enqueueWorkflowRun.mock.calls).toEqual([[runId, 5000], [runId, 10000]]);
    expect((await store.get(runId))?.status).toBe('awaiting_input');
    expect((await store.get(runId))?.state.continuation).toMatchObject({ replyMessageIds: ['failure-message'] });
    expect(sender.sendText).toHaveBeenCalledOnce();
    await resume!((await store.get(runId))!, sender);
    expect(model.decide).toHaveBeenCalledTimes(3);
    expect(sender.sendText).toHaveBeenCalledOnce();
  });

  it('sends configured acknowledgement text for accepted private direct requests', async () => {
    const order: string[] = [];
    const model: AssistantModel = {
      decide: vi.fn(async () => {
        order.push('model');
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { kind: 'final', text: 'assistant answer' };
      })
    };
    const harness = assistantHarness({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          delaySeconds: 0,
          text: 'Working on that now.'
        }
      },
      model,
      onAssistantStatusText: () => order.push('ack')
    });

    await expect(harness.ask('what can you do?')).resolves.toMatchObject({
      text: 'assistant answer'
    });

    expect(harness.transport.sentMessages).toEqual([
      expect.objectContaining({
        chatId: 'admin@c.us',
        kind: 'text',
        payload: expect.objectContaining({
          text: 'Working on that now.',
          options: expect.objectContaining({
            quotedMessageId: expect.any(String)
          })
        })
      })
    ]);
    expect(order).toEqual(['model', 'ack']);
  });

  it('renders acknowledgement conditions from safe request context and suppresses empty output', async () => {
    const conditional = assistantHarness({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          delaySeconds: 0,
          text: '{{#if isPrivate}}Private {{#if isDirect}}direct{{else}}quoted{{/if}} request.{{else}}Group request.{{/if}}'
        }
      },
      model: slowModel({ kind: 'final', text: 'assistant answer' })
    });
    await conditional.ask('what can you do?');
    expect(conditional.transport.sentMessages).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: 'Private direct request.' })
    }));

    const suppressingModel = fakeModel({ kind: 'final', text: 'assistant answer' });
    const suppressing = assistantHarness({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          text: '{{#if isGroup}}Group request accepted.{{/if}}'
        }
      },
      model: suppressingModel
    });
    await suppressing.ask('what can you do?');
    expect(suppressing.transport.sentMessages).toHaveLength(0);
    expect(suppressingModel.decide).toHaveBeenCalledOnce();
  });

  it('compares false as a real value and resolves only the selected sender mention', async () => {
    const harness = assistantHarness({
      config: { enabled: true, acknowledgement: { enabled: true,
        delaySeconds: 0,
        text: '{{#if isGroup == false}}Hello {{mention target "sender" "Sender"}}{{else}}{{mention person "unavailable"}}{{/if}}' } },
      identityAddressFor: wid => identityAddressResolution(wid, [wid], wid, 'Sender'),
      model: slowModel({ kind: 'final', text: 'assistant answer' })
    });
    await harness.ask('what can you do?', { actorWid: '351912345678@c.us' });
    expect(harness.transport.sentMessages).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: 'Hello @351912345678',
        options: expect.objectContaining({ mentionedWids: ['351912345678@c.us'] }) })
    }));
  });

  it('uses the authoritative actor display name when message metadata has no sender name', async () => {
    const harness = assistantHarness({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          delaySeconds: 0,
          text: '{{#if senderDisplayName}}Hi {senderDisplayName}.{{else}}Unknown sender.{{/if}}'
        }
      },
      identityAddressFor: (wid) => identityAddressResolution(wid, [wid], wid, 'Resolved Bruno'),
      model: slowModel({ kind: 'final', text: 'assistant answer' })
    });

    await harness.ask('what can you do?');

    expect(harness.transport.sentMessages).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: 'Hi Resolved Bruno.' })
    }));
  });

  it('does not send acknowledgement text for quota-blocked requests', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const harness = assistantHarness({
      config: {
        enabled: true,
        acknowledgement: {
          enabled: true,
          text: 'Working on that now.'
        },
        model: { provider: 'openai' },
        quota: {
          accountDailyLimit: 0
        }
      },
      model,
      quotaStore: new MemoryAssistantQuotaStore()
    });

    await expect(harness.ask('what can you do?')).resolves.toMatchObject({
      text: expect.stringContaining('Assistant request limit reached.')
    });

    expect(model.decide).not.toHaveBeenCalled();
    expect(harness.transport.sentMessages).toHaveLength(0);
  });

  it('sends configured acknowledgement text for accepted mention requests', async () => {
    const model = slowModel({ kind: 'final', text: 'assistant answer' });
    const runtime = {
      ...assistantRuntime({
        enabled: true,
        acknowledgement: {
          enabled: true,
          delaySeconds: 0,
          text: 'Checking that now.'
        }
      }),
      sendAssistantStatusText: vi.fn().mockResolvedValue(undefined)
    };
    const hooks = createAssistantHooks(runtime, { model });

    await expect(hooks.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }))).resolves.toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: 'assistant answer'
    }));

    expect(runtime.sendAssistantStatusText).toHaveBeenCalledWith({
      chatId: 'group@g.us',
      text: 'Checking that now.',
      idempotencyKey: 'assistant:ack:scope-1:msg-1',
      quotePolicy: {
        mode: 'required',
        messageId: 'msg-1',
        sourceChatId: 'group@g.us',
        reason: 'assistant-acknowledgement'
      },
      quotedMessageId: 'msg-1'
    });
  });

  it('returns deterministic failure text when an assistant model fails', async () => {
    const model = throwingModel('provider unavailable');
    const harness = assistantHarness({
      config: { enabled: true },
      model
    });

    await expect(harness.ask('what can you do?')).resolves.toMatchObject({
      handled: true,
      text: 'I could not complete that assistant request. Please try again later.',
      response: {
        kind: 'text',
        text: 'I could not complete that assistant request. Please try again later.'
      },
      pluginActions: [
        expect.objectContaining({
          type: 'audit.record',
          action: 'assistant.failed',
          metadataJson: expect.objectContaining({
            error: 'provider unavailable'
          })
        })
      ]
    });
  });

  it('uses configured deterministic failure text for assistant model failures', async () => {
    const model = throwingModel('provider unavailable');
    const harness = assistantHarness({
      config: {
        enabled: true,
        failure: {
          text: 'The assistant is temporarily unavailable.'
        }
      },
      model
    });

    await expect(harness.ask('what can you do?')).resolves.toMatchObject({
      handled: true,
      text: 'The assistant is temporarily unavailable.'
    });
  });

  it('renders safe failure conditions and audits a required template that produces no text', async () => {
    const conditional = assistantHarness({
      config: {
        enabled: true,
        failure: {
          text: '{{#if isPrivate}}Private {{#if isDirect}}direct{{/if}} failure.{{else}}Group failure.{{/if}}'
        }
      },
      model: throwingModel('provider unavailable')
    });
    await expect(conditional.ask('what can you do?')).resolves.toMatchObject({
      text: 'Private direct failure.'
    });

    const empty = assistantHarness({
      config: {
        enabled: true,
        failure: { text: '{{#if isGroup}}Group failure.{{/if}}' }
      },
      model: throwingModel('provider unavailable')
    });
    await expect(empty.ask('what can you do?')).resolves.toMatchObject({
      text: 'I could not send the configured assistant message. Ask an administrator to review it.',
      pluginActions: expect.arrayContaining([
        expect.objectContaining({
          type: 'audit.record',
          action: 'assistant.message-template.invalid',
          metadataJson: { field: 'failure.text', reason: 'rendered-empty' }
        })
      ])
    });
  });

  it('returns deterministic failure text for mention assistant model failures', async () => {
    const model = throwingModel('provider unavailable');
    const hooks = createAssistantHooks(assistantRuntime({ enabled: true }), { model });

    const actions = await hooks.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: 'I could not complete that assistant request. Please try again later.'
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.failed',
      metadataJson: expect.objectContaining({
        error: 'provider unavailable'
      })
    }));
  });

  it('uses the platform-resolved bot identity and mention decision', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const runtime = assistantRuntime({ enabled: true });
    const resolveLocale = vi.spyOn(runtime.i18n, 'resolveLocale').mockResolvedValue({
      locale: 'pt-PT',
      source: 'PROFILE',
      subjectId: 'scope-1',
      languagePackSubjects: []
    });
    const enabled = createAssistantHooks(runtime, { model });

    const actions = await enabled.onMessage?.(messageEvent({
      body: '@Robô como funciona o plugin de piwigo?',
      mentionedWids: ['100000000000021@lid'],
      botIdentityId: 'identity-bot',
      mentionsBot: true
    }));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: 'assistant answer'
    }));
    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({
        message: expect.objectContaining({
          botIdentityId: 'identity-bot',
          mentionsBot: true
        }),
        responseLocale: {
          locale: 'pt-PT',
          source: 'PROFILE',
          subjectId: 'scope-1'
        }
      })
    }));
    expect(resolveLocale).toHaveBeenCalledWith(expect.objectContaining({
      unitId: 'scope-1',
      actor: expect.objectContaining({
        wid: 'admin@c.us'
      })
    }));
  });

  it('ignores quote-replies to bot messages without a mention', async () => {
    const model = fakeModel({ kind: 'final', text: 'quoted assistant answer' });
    const enabled = createAssistantHooks(assistantRuntime({ enabled: true }), { model });

    const actions = await enabled.onMessage?.(messageEvent({
      body: 'what does this mean?',
      mentionedWids: [],
      isQuoteReplyToBot: true
    }));

    expect(actions).toBeUndefined();
    expect(model.decide).not.toHaveBeenCalled();
  });

  it.each(['proposal-body', 'confirmation-choice'])('routes a quote to %s without requiring a mention', async (quotedMessageId) => {
    const resolveAssistantProposalReply = vi.fn().mockResolvedValue({ id: 'task-1' });
    const runtime = { ...assistantRuntime({ enabled: true, maxQuestionLength: 1 }),
      flowEngine: { resolveAssistantProposalReply } } as never;
    const hooks = createAssistantHooks(runtime);
    const actions = await hooks.onMessage?.(messageEvent({
      body: 'Muda a opção 2 para 3', mentionedWids: [], isQuoteReplyToBot: true,
      replyToMessageId: quotedMessageId
    }));

    expect(resolveAssistantProposalReply).toHaveBeenCalledWith(expect.objectContaining({
      quotedMessageId, actorIdentityId: 'identity:admin@c.us', unitId: 'scope-1'
    }));
    expect(actions).toContainEqual(expect.objectContaining({ type: 'message.sendText' }));
  });

  it('answers mentioned quote-replies to bot messages as quote continuations', async () => {
    const model = fakeModel({ kind: 'final', text: 'quoted assistant answer' });
    const enabled = createAssistantHooks(assistantRuntime({ enabled: true }), { model });

    const actions = await enabled.onMessage?.(messageEvent({
      body: '@bot what does this mean?',
      mentionedWids: ['bot@mock'],
      isQuoteReplyToBot: true
    }));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: 'quoted assistant answer'
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({
        invocation: 'quote',
        chatSurface: 'group',
        threadRole: 'continuation'
      })
    }));
    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      question: 'what does this mean?'
    }));
  });

  it('passes the group invocation policy to assistant models', async () => {
    const model = fakeModel({ kind: 'final', text: 'policy-aware answer' });
    const enabled = createAssistantHooks(assistantRuntime({ enabled: true }), { model });

    await enabled.onMessage?.(messageEvent({
      body: '@bot how do people continue a conversation?',
      mentionedWids: ['bot@mock']
    }));

    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({
        assistant: expect.objectContaining({
          invocationPolicy: {
            group: {
              newThread: 'mention_required',
              continuation: 'mention_and_quote_reply_required',
              unmentionedQuoteReply: 'ignored'
            }
          }
        })
      })
    }));
  });

  it('describes group continuations as mention plus quoted reply', async () => {
    const context = assistantContextForModel();
    const pluginsDescribe = createCoreAssistantTools().find((tool) => tool.descriptor.name === 'assistant.plugins.describe');
    if (!pluginsDescribe) {
      throw new Error('assistant.plugins.describe tool missing');
    }

    const result = await pluginsDescribe.run({
      appConfig: { RUNTIME_BINDING_ID: 'test-runtime' } as never,
      assistantConfig: parseAssistantConfig({ enabled: true }),
      plane: 'managed_group',
      invocation: 'mention',
      chatSurface: 'group',
      threadRole: 'starter',
      message: normalizedMessage({
        body: '@bot what can you do?',
        chatId: 'group@g.us',
        senderWid: 'admin@c.us',
        authorWid: 'admin@c.us',
        mentions: [{ wid: 'bot@mock', token: '@bot' }]
      }),
      actor: testMessageActor('admin@c.us'),
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      context,
      ephemeralStore: new MemoryPluginEphemeralStore(assistantManifest.pluginId)
    }, {});

    expect(result.content).toMatchObject({
      lines: expect.arrayContaining([
        'To continue from one of my assistant replies, reply to that message and mention me in the same message. Plain replies without a mention are ignored.'
      ])
    });
  });

  it('passes reconstructed quote threads as assistant conversation context', async () => {
    const model = fakeModel({ kind: 'final', text: 'thread-aware answer' });
    const threadStore = new MemoryAssistantThreadStore(365 * 24 * 60 * 60);
    const original = normalizedMessage({
      id: 'user-1',
      chatId: 'group@g.us',
      senderWid: 'admin@c.us',
      authorWid: 'admin@c.us',
      body: 'How should we handle spam?',
      timestamp: new Date('2026-06-12T12:00:00Z')
    });
    const assistantReply = normalizedMessage({
      id: 'assistant-1',
      chatId: 'group@g.us',
      senderWid: 'bot@mock',
      authorWid: 'bot@mock',
      fromMe: true,
      body: 'Use observe, then assist, then manage.',
      replyTo: { messageId: 'user-1' },
      timestamp: new Date('2026-06-12T12:00:10Z')
    });
    await threadStore.remember({
      unitId: 'scope-1',
      message: original,
      role: 'user',
      actor: testMessageActor('admin@c.us'),
      text: original.body,
      source: 'group:mention',
      invocation: 'mention',
      chatSurface: 'group'
    });
    await threadStore.remember({
      unitId: 'scope-1',
      message: assistantReply,
      role: 'assistant',
      text: assistantReply.body,
      source: 'self_message'
    });
    const runtime = {
      ...assistantRuntime({ enabled: true }),
      resolveAssistantQuoteThread: (input: {
        unitId: string;
        message: NormalizedMessage;
        actor: MessageActor;
        question: string;
      }) =>
        resolveAssistantQuoteThread({
          ...input,
          store: threadStore
        }),
      rememberAssistantQuoteThreadMessage: async (input: Parameters<MemoryAssistantThreadStore['remember']>[0]) => {
        await threadStore.remember(input);
      }
    };
    const enabled = createAssistantHooks(runtime, { model });

    await enabled.onMessage?.(messageEvent({
      id: 'user-2',
      body: '@bot what was step 2?',
      mentionedWids: ['bot@mock'],
      replyToMessageId: 'assistant-1',
      isQuoteReplyToBot: true
    }));

    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      question: 'what was step 2?',
      context: expect.objectContaining({
        conversation: {
          source: 'quote_thread',
          partial: false,
          messages: [
            expect.objectContaining({
              role: 'user',
              waMsgId: 'user-1',
              text: 'How should we handle spam?'
            }),
            expect.objectContaining({
              role: 'assistant',
              waMsgId: 'assistant-1',
              replyToMessageId: 'user-1',
              text: 'Use observe, then assist, then manage.'
            }),
            expect.objectContaining({
              role: 'user',
              waMsgId: 'user-2',
              replyToMessageId: 'assistant-1',
              text: 'what was step 2?'
            })
          ]
        }
      })
    }));
  });

  it('resolves quote-thread context when WhatsApp quotes a bare LID for a device-qualified bot message', async () => {
    const model = fakeModel({ kind: 'final', text: 'device suffix answer' });
    const threadStore = new MemoryAssistantThreadStore(365 * 24 * 60 * 60);
    const original = normalizedMessage({
      id: 'false_group@g.us_3EB0USER_admin@c.us',
      chatId: 'group@g.us',
      senderWid: 'admin@c.us',
      authorWid: 'admin@c.us',
      body: '@bot what can you do?',
      timestamp: new Date('2026-07-29T00:44:41Z')
    });
    const assistantReply = normalizedMessage({
      id: 'true_group@g.us_3EB0BOT_100000000000021:42@lid',
      chatId: 'group@g.us',
      senderWid: 'bot@mock',
      authorWid: 'bot@mock',
      fromMe: true,
      body: 'I can answer scoped group questions.',
      replyTo: { messageId: original.id },
      timestamp: new Date('2026-07-29T00:45:09Z')
    });
    await threadStore.remember({
      unitId: 'scope-1',
      message: original,
      role: 'user',
      actor: testMessageActor('admin@c.us'),
      text: original.body,
      source: 'group:mention',
      invocation: 'mention',
      chatSurface: 'group'
    });
    await threadStore.remember({
      unitId: 'scope-1',
      message: assistantReply,
      role: 'assistant',
      text: assistantReply.body,
      source: 'plugin_action_send'
    });
    const runtime = {
      ...assistantRuntime({ enabled: true }),
      resolveAssistantQuoteThread: (input: {
        unitId: string;
        message: NormalizedMessage;
        actor: MessageActor;
        question: string;
      }) => resolveAssistantQuoteThread({ ...input, store: threadStore }),
      rememberAssistantQuoteThreadMessage: async (input: Parameters<MemoryAssistantThreadStore['remember']>[0]) => {
        await threadStore.remember(input);
      }
    };
    const enabled = createAssistantHooks(runtime, { model });

    await enabled.onMessage?.(messageEvent({
      id: 'false_group@g.us_3EB0FOLLOWUP_admin@c.us',
      body: '@bot can Simão just ask normally?',
      mentionedWids: ['bot@mock'],
      replyToMessageId: 'true_group@g.us_3EB0BOT_100000000000021@lid',
      isQuoteReplyToBot: true
    }));

    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({
        conversation: expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'assistant',
              waMsgId: 'true_group@g.us_3EB0BOT_100000000000021:42@lid',
              text: 'I can answer scoped group questions.'
            }),
            expect.objectContaining({
              role: 'user',
              replyToMessageId: 'true_group@g.us_3EB0BOT_100000000000021@lid',
              text: 'can Simão just ask normally?'
            })
          ])
        })
      })
    }));
  });

  it('keeps quote-thread context separate from ambient group context', async () => {
    const model = fakeModel({ kind: 'final', text: 'thread and ambient answer' });
    const threadStore = new MemoryAssistantThreadStore(365 * 24 * 60 * 60);
    const ambientStore = new MemoryAssistantAmbientContextStore();
    const actor: MessageActor = testMessageActor('admin@c.us');
    const original = normalizedMessage({
      id: 'user-1',
      chatId: 'group@g.us',
      senderWid: 'admin@c.us',
      authorWid: 'admin@c.us',
      body: 'Should we use observe mode?',
      timestamp: new Date('2026-06-12T12:00:00Z')
    });
    const assistantReply = normalizedMessage({
      id: 'assistant-1',
      chatId: 'group@g.us',
      senderWid: 'bot@mock',
      authorWid: 'bot@mock',
      fromMe: true,
      body: 'Observe mode is the cautious first step.',
      replyTo: { messageId: 'user-1' },
      timestamp: new Date('2026-06-12T12:00:10Z')
    });
    await threadStore.remember({
      unitId: 'scope-1',
      message: original,
      role: 'user',
      actor,
      text: original.body,
      source: 'group:mention',
      invocation: 'mention',
      chatSurface: 'group'
    });
    await threadStore.remember({ unitId: 'scope-1', message: assistantReply, role: 'assistant', text: assistantReply.body, source: 'self_message' });
    ambientStore.remember(normalizedMessage({
      id: 'ambient-1',
      body: 'The group also mentioned Sunday timing.',
      timestamp: new Date('2026-06-12T11:59:30Z')
    }));
    const runtime = {
      ...assistantRuntime({
        enabled: true,
        ambientContext: {
          enabled: true,
          maxMessages: 5,
          maxMessageCharacters: 200
        }
      }),
      resolveAssistantQuoteThread: (input: {
        unitId: string;
        message: NormalizedMessage;
        actor: MessageActor;
        question: string;
      }) => resolveAssistantQuoteThread({ ...input, store: threadStore }),
      resolveAssistantAmbientConversation: (input: Parameters<MemoryAssistantAmbientContextStore['resolve']>[0]) =>
        Promise.resolve(ambientStore.resolve(input)),
      rememberAssistantQuoteThreadMessage: async (input: Parameters<MemoryAssistantThreadStore['remember']>[0]) => {
        await threadStore.remember(input);
      }
    };
    const enabled = createAssistantHooks(runtime, { model });

    await enabled.onMessage?.(messageEvent({
      id: 'user-2',
      body: '@bot what was your recommendation?',
      mentionedWids: ['bot@mock'],
      replyToMessageId: 'assistant-1',
      isQuoteReplyToBot: true
    }));

    const context = (model.decide as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].context;
    expect(context.conversation).toMatchObject({
      source: 'quote_thread',
      messages: expect.arrayContaining([
        expect.objectContaining({ waMsgId: 'user-1' }),
        expect.objectContaining({ waMsgId: 'assistant-1' }),
        expect.objectContaining({ waMsgId: 'user-2' })
      ])
    });
    expect(context.ambientConversation).toMatchObject({
      source: 'count_bounded_group_messages',
      relevancePolicy: 'candidate_only',
      messages: [expect.objectContaining({ waMsgId: 'ambient-1' })]
    });
  });

  it('branches from the quoted assistant message instead of the latest thread message', async () => {
    const model = fakeModel({ kind: 'final', text: 'branched answer' });
    const threadStore = new MemoryAssistantThreadStore(365 * 24 * 60 * 60);
    const actor: MessageActor = testMessageActor('admin@c.us');
    const user1 = normalizedMessage({
      id: 'user-1',
      chatId: 'group@g.us',
      senderWid: 'admin@c.us',
      authorWid: 'admin@c.us',
      body: 'Start from policy A.',
      timestamp: new Date('2026-06-12T12:00:00Z')
    });
    const assistant1 = normalizedMessage({
      id: 'assistant-1',
      chatId: 'group@g.us',
      senderWid: 'bot@mock',
      authorWid: 'bot@mock',
      fromMe: true,
      body: 'Policy A means observe first.',
      replyTo: { messageId: 'user-1' },
      timestamp: new Date('2026-06-12T12:00:10Z')
    });
    const user2 = normalizedMessage({
      id: 'user-2',
      chatId: 'group@g.us',
      senderWid: 'admin@c.us',
      authorWid: 'admin@c.us',
      body: 'Continue with later context.',
      replyTo: { messageId: 'assistant-1' },
      timestamp: new Date('2026-06-12T12:01:00Z')
    });
    const assistant2 = normalizedMessage({
      id: 'assistant-2',
      chatId: 'group@g.us',
      senderWid: 'bot@mock',
      authorWid: 'bot@mock',
      fromMe: true,
      body: 'Later context that should not leak into the branch.',
      replyTo: { messageId: 'user-2' },
      timestamp: new Date('2026-06-12T12:01:10Z')
    });
    await threadStore.remember({
      unitId: 'scope-1',
      message: user1,
      role: 'user',
      actor,
      text: user1.body,
      source: 'group:mention',
      invocation: 'mention',
      chatSurface: 'group'
    });
    await threadStore.remember({ unitId: 'scope-1', message: assistant1, role: 'assistant', text: assistant1.body, source: 'self_message' });
    await threadStore.remember({ unitId: 'scope-1', message: user2, role: 'user', actor, text: user2.body, source: 'group:quote', invocation: 'quote', chatSurface: 'group' });
    await threadStore.remember({ unitId: 'scope-1', message: assistant2, role: 'assistant', text: assistant2.body, source: 'self_message' });

    const runtime = {
      ...assistantRuntime({ enabled: true }),
      resolveAssistantQuoteThread: (input: {
        unitId: string;
        message: NormalizedMessage;
        actor: MessageActor;
        question: string;
      }) => resolveAssistantQuoteThread({ ...input, store: threadStore }),
      rememberAssistantQuoteThreadMessage: async (input: Parameters<MemoryAssistantThreadStore['remember']>[0]) => {
        await threadStore.remember(input);
      }
    };
    const enabled = createAssistantHooks(runtime, { model });

    await enabled.onMessage?.(messageEvent({
      id: 'user-3',
      body: '@bot branch from here instead',
      mentionedWids: ['bot@mock'],
      replyToMessageId: 'assistant-1',
      isQuoteReplyToBot: true
    }));

    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({
        conversation: expect.objectContaining({
          messages: [
            expect.objectContaining({ waMsgId: 'user-1', text: 'Start from policy A.' }),
            expect.objectContaining({ waMsgId: 'assistant-1', text: 'Policy A means observe first.' }),
            expect.objectContaining({ waMsgId: 'user-3', text: 'branch from here instead' })
          ]
        })
      })
    }));
    const conversation = (model.decide as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].context.conversation;
    expect(conversation.messages.map((message: { waMsgId: string }) => message.waMsgId)).not.toContain('user-2');
    expect(conversation.messages.map((message: { waMsgId: string }) => message.waMsgId)).not.toContain('assistant-2');
  });

  it('still returns advisory replies in OBSERVE mode', async () => {
    const model = fakeModel({ kind: 'final', text: 'observe answer' });
    const enabled = createAssistantHooks(assistantRuntime({ enabled: true }), { model });

    const actions = await enabled.onMessage?.({
      ...messageEvent({
        body: '@bot can you help?',
        mentionedWids: ['bot@mock']
      }),
      managementMode: 'OBSERVE'
    });

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: 'observe answer'
    }));
  });

  it('answers capability questions from disabled plugin state', async () => {
    const harness = assistantHarness({
      catalogEnabled: {
        'official.nl-assistant': true,
        'official.doas': false
      },
      catalogConfigs: {
        'official.doas': { enabled: false }
      },
      config: { enabled: true }
    });

    const result = await harness.ask('can you stop invite links?');

    expect(result.text).toContain('no invite-link admin flow is configured here');
    expect(result.text).toContain('admins can use configured admin flows');
    expectNoMemberInternals(result.text);
  });

  it('uses an injectable deterministic fake model for advisory answers', async () => {
    const model = fakeModel({ kind: 'final', text: 'Use observe, then assist, then manage.' });
    const harness = assistantHarness({ model, config: { enabled: true } });

    const result = await harness.ask('how should we handle spam in this group?');

    expect(result.text).toBe('Use observe, then assist, then manage.');
    expect(result.response).toMatchObject({
      kind: 'text',
      quotedMessageId: 'msg-1'
    });
    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      question: 'how should we handle spam in this group?',
      context: expect.objectContaining({
        scope: expect.objectContaining({ unitId: 'scope-1' })
      })
    }));
  });

  it('does not meter deterministic provider requests', async () => {
    const quotaStore = { reserve: vi.fn() } satisfies AssistantQuotaStore;
    const model = fakeModel({ kind: 'final', text: 'deterministic answer' });
    const harness = assistantHarness({ model, quotaStore, config: { enabled: true } });

    await expect(harness.ask('how should we handle spam?')).resolves.toMatchObject({
      text: 'deterministic answer'
    });
    expect(quotaStore.reserve).not.toHaveBeenCalled();
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('enforces non-deterministic account daily limits before calling the model', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'final', text: 'openai answer' });
    const harness = assistantHarness({
      model,
      quotaStore,
      config: openAiConfig({
        quota: {
          accountDailyLimit: 1,
          accountMonthlyLimit: 500,
          scopeDailyLimit: null
        }
      })
    });

    await expect(harness.ask('how should we handle spam?')).resolves.toMatchObject({
      text: 'openai answer'
    });
    const blocked = await harness.ask('how should we handle spam today?');

    expect(blocked.text).toContain('Assistant request limit reached.');
    expect(blocked.text).toContain('Your personal daily limit');
    expectNoMemberInternals(blocked.text);
    expect(model.decide).toHaveBeenCalledTimes(1);
    expect(blocked.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.blocked'
    }));
  });

  it('enforces non-deterministic account monthly limits before calling the model', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'final', text: 'openai answer' });
    const harness = assistantHarness({
      model,
      quotaStore,
      config: openAiConfig({
        quota: {
          accountDailyLimit: 20,
          accountMonthlyLimit: 1,
          scopeDailyLimit: null
        }
      })
    });

    await harness.ask('how should we handle spam?');
    const blocked = await harness.ask('what about invite links?');

    expect(blocked.text).toContain('Your personal monthly limit');
    expect(blocked.text).toContain('2026-07-01');
    expectNoMemberInternals(blocked.text);
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('describes group shared quota limits without scope terminology', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'final', text: 'openai answer' });
    const harness = assistantHarness({
      model,
      quotaStore,
      config: openAiConfig({
        quota: {
          accountDailyLimit: 20,
          accountMonthlyLimit: 500,
          scopeDailyLimit: 1
        }
      })
    });

    await harness.ask('how should we handle spam?');
    const blocked = await harness.ask('what about invite links?');

    expect(blocked.text).toContain("This group's shared daily limit");
    expectNoMemberInternals(blocked.text);
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('shares quota across account identity aliases', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'final', text: 'openai answer' });
    const harness = assistantHarness({
      model,
      quotaStore,
      identityAddressFor: (wid) => identityAddressResolution(wid, [wid, 'admin@c.us']),
      config: openAiConfig({
        quota: {
          accountDailyLimit: 1,
          accountMonthlyLimit: 500,
          scopeDailyLimit: null
        }
      })
    });

    await harness.ask('how should we handle spam?', { actorWid: 'admin@c.us' });
    const blocked = await harness.ask('how should we handle spam?', { actorWid: 'alias@lid' });

    expect(blocked.text).toContain('Assistant request limit reached.');
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('private direct assistant requests use actor-aware config', async () => {
    const model = fakeModel({ kind: 'final', text: 'openai answer' });
    const configFor = vi.fn(async (_unitId: string, actorIdentityId?: string) =>
      actorIdentityId === 'identity:actor@c.us'
        ? openAiConfig({ quota: { accountDailyLimit: 0, accountMonthlyLimit: 500, scopeDailyLimit: null } })
        : { enabled: true }
    );
    const harness = assistantHarness({
      model,
      quotaStore: new MemoryAssistantQuotaStore(),
      configFor
    });

    const result = await harness.ask('how should we handle spam?', { actorWid: 'actor@c.us' });

    expect(configFor).toHaveBeenCalledWith('scope-1', 'identity:actor@c.us');
    expect(result.text).toContain('Assistant request limit reached.');
    expectNoMemberInternals(result.text);
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('enforces quota for mention-triggered assistant requests', async () => {
    const model = fakeModel({ kind: 'final', text: 'assistant answer' });
    const enabled = createAssistantHooks(assistantRuntime(openAiConfig({
      quota: {
        accountDailyLimit: 0,
        accountMonthlyLimit: 500,
        scopeDailyLimit: null
      }
    })), {
      model,
      quotaStore: new MemoryAssistantQuotaStore()
    });

    const actions = await enabled.onMessage?.(messageEvent({
      body: '@bot how should we handle spam?',
      mentionedWids: ['bot@mock']
    }));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.blocked'
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: expect.stringContaining('Assistant request limit reached.')
    }));
    const reply = actions?.find((action) => action.type === 'message.sendText') as { text: string } | undefined;
    expectNoMemberInternals(reply?.text ?? '');
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('records audit-mode over-limit observations without blocking', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'final', text: 'openai answer' });
    const harness = assistantHarness({
      model,
      quotaStore,
      config: openAiConfig({
        quota: {
          mode: 'audit',
          accountDailyLimit: 0,
          accountMonthlyLimit: 500,
          scopeDailyLimit: null
        }
      })
    });

    const result = await harness.ask('how should we handle spam?');

    expect(result.text).toBe('openai answer');
    expect(model.decide).toHaveBeenCalledTimes(1);
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.recorded'
    }));
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({
        invocation: 'direct',
        chatSurface: 'private',
        threadRole: 'starter'
      })
    }));
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.audit_over_limit'
    }));
  });

  it('validates and audits quota override commands', async () => {
    const configureIdentity = vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      unitId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: ['quota'],
      removedKeys: 0
    });
    const unsetIdentityConfig = vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      unitId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: [],
      removedKeys: 1,
      removedKey: 'quota'
    });
    const harness = assistantHarness({ configureIdentity, unsetIdentityConfig });

    await expect(harness.run('/assistant quota target@c.us daily=-1')).resolves.toMatchObject({
      text: 'Usage: /assistant quota @user daily=20 monthly=500 scopeDaily=200 mode=enforce enabled=true | /assistant quota @user clear'
    });
    expect(configureIdentity).not.toHaveBeenCalled();

    const updated = await harness.run('/assistant quota target@c.us daily=20 monthly=500 scopeDaily=200 mode=enforce enabled=true');
    expect(configureIdentity).toHaveBeenCalledWith('scope-1', 'identity:target@c.us', {
      quota: {
        enabled: true,
        mode: 'enforce',
        accountDailyLimit: 20,
        accountMonthlyLimit: 500,
        scopeDailyLimit: 200
      }
    }, 'identity:admin@c.us');
    expect(updated.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.config.changed'
    }));

    const cleared = await harness.run('/assistant quota target@c.us clear');
    expect(unsetIdentityConfig).toHaveBeenCalledWith(
      'scope-1',
      'identity:target@c.us',
      'quota',
      'identity:admin@c.us'
    );
    expect(cleared.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.config.changed'
    }));
  });

  it('does not execute a mutating command without a durable task proposal', async () => {
    const promptChoice = vi.fn().mockResolvedValue({ flowPromptId: 'prompt-1', messageIds: ['poll-1'] });
    const executeCommand = vi.fn().mockResolvedValue({
      commandBody: '/event',
      handled: true,
      responseText: 'event created',
      metadata: { plane: 'group_operation', invocation: 'group_only', conversation: 'same_chat', mutation: 'durable' }
    });
    const harness = assistantHarness({
      config: { enabled: true, requireConfirmation: true },
      flowEngine: { promptChoice },
      executeCommand,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/event' }
        }]
      })
    });
    harness.router.register('event', '*', {
      plane: 'group_operation',
      mutation: 'durable',
      dangerous: true
    }, async () => ({ handled: true, text: 'event created' }));

    const result = await harness.ask('suggest a safe moderation setup');

    expect(result).toMatchObject({ reply: true, text: expect.stringContaining('Confirmed task execution is unavailable') });
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction',
      metadataJson: expect.objectContaining({ decisionKind: 'final' })
    }));
    expect(promptChoice).not.toHaveBeenCalled();
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['weather', '/weather São Pedro de Sintra 1'],
    ['title', '/title Novo título'],
    ['description', '/description Nova descrição'],
    ['event', '/event --chat Grupo de Teste']
  ])('executes inventory-visible wildcard /%s commands with arguments', async (namespace, body) => {
    const executeCommand = vi.fn().mockResolvedValue({
      commandBody: body,
      handled: true,
      responseText: 'command completed',
      metadata: { plane: 'group_operation', invocation: 'group_only', conversation: 'same_chat', mutation: 'none' }
    });
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: true },
      executeCommand,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body }
        }]
      })
    });
    harness.router.register(namespace, '*', {
      plane: 'group_operation',
      mutation: 'none'
    }, async () => ({ handled: true, text: 'command completed' }));

    await harness.ask(`run ${namespace}`);

    expect(executeCommand).toHaveBeenCalledWith(expect.objectContaining({
      body,
      dispatchResponse: true
    }));
  });

  it('does not let a visible wildcard route authorize a filtered exact route', async () => {
    const executeCommand = vi.fn();
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: true },
      executeCommand,
      catalogEnabled: { 'vendor.hidden': false },
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/event status' }
        }]
      })
    });
    harness.router.register('event', '*', {
      plane: 'group_operation',
      mutation: 'none'
    }, async () => ({ handled: true, text: 'wildcard' }));
    harness.router.register('event', 'status', {
      plane: 'group_operation',
      pluginId: 'vendor.hidden',
      mutation: 'none'
    }, async () => ({ handled: true, text: 'hidden exact route' }));

    const result = await harness.ask('show event status');

    expect(result.text).toContain('command is not available in the filtered assistant command inventory');
    expect(executeCommand).not.toHaveBeenCalled();
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.command.blocked',
      targetJson: expect.objectContaining({ namespace: 'event', subcommand: 'status' })
    }));
  });

  it('covers refusal and clarification paths', async () => {
    const harness = assistantHarness({ config: { enabled: true } });

    await expect(harness.ask('mass message everyone')).resolves.toMatchObject({
      text: expect.stringContaining('I cannot help')
    });
    await expect(harness.ask('ok')).resolves.toMatchObject({
      text: 'What group-management question should I answer?'
    });
  });

  it('does not turn unavailable command tool calls into direct plugin actions', async () => {
    const harness = assistantHarness({
      config: { enabled: true },
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/mod lock 60' }
        }]
      })
    });

    const result = await harness.ask('lock the group');

    expect(result.text).toContain('command.execute: denied');
    expect(result.text).toContain('command is not registered in the runtime command inventory');
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.command.blocked'
    }));
  });

  it('answers platform-admin private direct operations questions with curated platform context', async () => {
    const harness = assistantHarness({
      assistantPlatformContext: async () => ({
        summaries: [
          'queue waiting=1 active=0 delayed=2 failed=0 completed=10 paused=0',
          'outbox pending=3 failed=1',
          'chatArchive enabled=true documents=42 scopes=1 scopePolicies=1 retentionDays=90'
        ]
      })
    });

    const result = await harness.ask('show outbox and job status', { plane: 'platform_admin' });

    expect(result.text).toContain('Platform operations context');
    expect(result.text).toContain('outbox pending=3 failed=1');
    expect(result.text).toContain('Available platform commands');
  });

  it('executes known command tools immediately by default', async () => {
    const promptChoice = vi.fn().mockResolvedValue({ flowPromptId: 'prompt-1', messageIds: ['poll-1'] });
    const executeCommand = vi.fn().mockResolvedValue({
      commandBody: '/assistant status',
      handled: true,
      responseText: 'assistant status ok',
      metadata: { plane: 'group_operation', invocation: 'group_only', conversation: 'same_chat', mutation: 'none' }
    });
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: true },
      flowEngine: { promptChoice },
      executeCommand,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/assistant status' }
        }]
      })
    });

    const result = await harness.ask('check status');

    expect(result).toMatchObject({ reply: false, text: '' });
    expect(promptChoice).not.toHaveBeenCalled();
    expect(executeCommand).toHaveBeenCalledWith(expect.objectContaining({
      body: '/assistant status',
      dispatchResponse: true
    }));
  });

  it('clears legacy saved tool approvals when a request is cancelled', async () => {
    const promptChoice = vi.fn().mockResolvedValue({ flowPromptId: 'prompt-1', messageIds: ['poll-1'] });
    const cancelPromptBySubject = vi.fn().mockResolvedValue(1);
    const assistantTool: AssistantTool<Record<string, never>, { text: string }> = {
      descriptor: {
        name: 'vendor.test.mutate',
        description: 'Test plugin-owned assistant mutation.',
        pluginId: 'vendor.test',
        permission: 'vendor.test.mutate',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: { text: { type: 'string' } }
        },
        mutation: 'durable',
        dangerous: true,
        approval: 'always'
      },
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ text: z.string() }).strict(),
      run: vi.fn().mockResolvedValue({ content: { text: 'queued test action' } })
    };
    const harness = assistantHarness({
      config: { enabled: true },
      flowEngine: { promptChoice, cancelPromptBySubject },
      assistantTools: [assistantTool],
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'vendor.test.mutate',
          input: {}
        }]
      })
    });

    const pendingId = await seedLegacyToolApproval(harness, 'vendor.test.mutate');
    await expect(harness.ephemeralStore.get(`assistant-tool-execution:${pendingId}`)).resolves.toMatchObject({
      id: pendingId,
      chatId: 'admin@c.us',
      actorIdentityId: 'identity:admin@c.us'
    });
    await expect(harness.ephemeralStore.get(`assistant-tool-execution:${pendingId}`)).resolves.not.toHaveProperty('actorWid');
    await expect(harness.ephemeralStore.get(`assistant-tool-execution:${pendingId}`)).resolves.not.toHaveProperty('actorAliases');
    await expect(harness.ephemeralStore.get(`assistant-tool-execution:${pendingId}`)).resolves.not.toHaveProperty('actorIdentityAddress');
    await expect(harness.ephemeralStore.get('assistant-tool-execution-index:admin@c.us:identity:admin@c.us')).resolves.toEqual([pendingId]);

    const cancelled = await cancelPendingAssistantToolApprovals({
      ephemeralStore: harness.ephemeralStore,
      flowEngine: { cancelPromptBySubject } as never,
      chatId: 'admin@c.us',
      actorIdentityId: 'identity:admin@c.us'
    });

    expect(cancelled).toBeGreaterThan(0);
    expect(cancelPromptBySubject).toHaveBeenCalledWith({
      purpose: 'official.nl-assistant.tool.confirm',
      subjectId: pendingId
    });
    await expect(harness.ephemeralStore.get(`assistant-tool-execution:${pendingId}`)).resolves.toBeUndefined();
    await expect(harness.ephemeralStore.get('assistant-tool-execution-index:admin@c.us:identity:admin@c.us')).resolves.toBeUndefined();
    expect(assistantTool.run).not.toHaveBeenCalled();
  });

  it('fails closed and deletes legacy alias-derived assistant approvals', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(assistantManifest.pluginId);
    const pendingId = 'legacy-approval-1';
    const indexKey = 'assistant-tool-execution-index:admin@c.us:identity:admin@c.us';
    await ephemeralStore.set(`assistant-tool-execution:${pendingId}`, {
      id: pendingId,
      chatId: 'admin@c.us',
      unitId: 'scope-1',
      actorWid: 'admin@c.us',
      actorAliases: ['admin@c.us', 'admin@lid'],
      actorIdentityAddress: identityAddressResolution('admin@c.us'),
      calls: []
    });
    await ephemeralStore.set(indexKey, [pendingId]);

    await expect(cancelPendingAssistantToolApprovals({
      ephemeralStore,
      chatId: 'admin@c.us',
      actorIdentityId: 'identity:admin@c.us'
    })).resolves.toBe(0);

    await expect(ephemeralStore.get(`assistant-tool-execution:${pendingId}`)).resolves.toBeUndefined();
    await expect(ephemeralStore.get(indexKey)).resolves.toBeUndefined();
  });

  it('cancels active assistant model calls through the run registry', async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runRegistry = new AssistantRunRegistry();
    let modelSignal: AbortSignal | undefined;
    const model: AssistantModel = {
      decide: vi.fn(async (input) => {
        modelSignal = input.signal;
        started();
        if (!input.signal) {
          throw new Error('Expected assistant cancellation signal.');
        }
        return await new Promise<never>((_resolve, reject) => {
          if (input.signal.aborted) {
            reject(input.signal.reason);
            return;
          }
          input.signal.addEventListener('abort', () => reject(input.signal?.reason), { once: true });
        });
      })
    };
    const harness = assistantHarness({
      config: { enabled: true },
      model,
      assistantRunRegistry: runRegistry
    });

    const runPromise = harness.ask('wait for cancellation');
    await startedPromise;
    expect(runRegistry.activeFor({
      runtimeBindingId: 'test-runtime',
      chatId: 'admin@c.us',
      actorIdentityId: 'identity:admin@c.us'
    })).toHaveLength(1);

    const cancelledRuns = runRegistry.cancel({
      runtimeBindingId: 'test-runtime',
      chatId: 'admin@c.us',
      actorIdentityId: 'identity:admin@c.us',
      reason: 'Assistant request cancelled.'
    });

    expect(cancelledRuns).toHaveLength(1);
    await expect(runPromise).resolves.toMatchObject({
      handled: true,
      text: 'Assistant request cancelled.'
    });
    expect(modelSignal?.aborted).toBe(true);
    expect(runRegistry.activeFor({
      runtimeBindingId: 'test-runtime',
      chatId: 'admin@c.us',
      actorIdentityId: 'identity:admin@c.us'
    })).toHaveLength(0);
  });

  it('recovers plugin actions returned by legacy requester-approved tools', async () => {
    let promptHandler: ((lock: never, transport: never) => Promise<boolean | void> | boolean | void) | undefined;
    const promptChoice = vi.fn().mockResolvedValue({ flowPromptId: 'prompt-1', messageIds: ['poll-1'] });
    const registerPromptHandler = vi.fn((_purpose, handler) => {
      promptHandler = handler as typeof promptHandler;
    });
    const executeAssistantToolPluginActions = vi.fn().mockResolvedValue(undefined);
    const assistantTool: AssistantTool<Record<string, never>, { text: string }> = {
      descriptor: {
        name: 'vendor.test.mutate',
        description: 'Test plugin-owned assistant mutation.',
        pluginId: 'vendor.test',
        permission: 'vendor.test.mutate',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: { text: { type: 'string' } }
        },
        mutation: 'durable',
        dangerous: true,
        approval: 'always'
      },
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ text: z.string() }).strict(),
      run: vi.fn().mockResolvedValue({
        content: { text: 'queued test action' },
        pluginActions: [{
          type: 'group.lockMessages',
          groupWid: 'group@g.us',
          reason: 'test plugin assistant tool'
        }]
      })
    };
    const harness = assistantHarness({
      config: { enabled: true, requireConfirmation: true },
      flowEngine: { promptChoice, registerPromptHandler },
      assistantTools: [assistantTool],
      executeAssistantToolPluginActions,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'vendor.test.mutate',
          input: {}
        }]
      })
    });

    const pendingId = await seedLegacyToolApproval(harness, 'vendor.test.mutate');
    expect(executeAssistantToolPluginActions).not.toHaveBeenCalled();
    expect(promptHandler).toBeDefined();

    const transport = new MockTransportAdapter('bot@mock');
    await promptHandler?.({
      flowPromptId: 'prompt-1',
      purpose: 'official.nl-assistant.tool.confirm',
      subjectType: 'AssistantToolExecution',
      subjectId: pendingId,
      voterIdentityId: 'identity:admin@c.us',
      voterWid: 'admin@c.us',
      selectedOptions: [{ id: 'confirm', label: 'Confirm', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    } as never, transport as never);

    expect(executeAssistantToolPluginActions).toHaveBeenCalledWith(expect.objectContaining({
      tool: assistantTool,
      actorIdentityId: 'identity:admin@c.us',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      actions: expect.arrayContaining([
        expect.objectContaining({ type: 'group.lockMessages', groupWid: 'group@g.us' }),
        expect.objectContaining({ type: 'audit.record', action: 'assistant.tool.executed' })
      ])
    }));
    expect(transport.sentMessages).toEqual([
      expect.objectContaining({
        kind: 'text',
        payload: expect.objectContaining({
          text: expect.stringContaining('vendor.test.mutate: ok')
        })
      })
    ]);
  });

  it('does not expose plugin-owned assistant tools when their plugin is disabled for the scope', async () => {
    const run = vi.fn().mockResolvedValue({ content: { text: 'should not run' } });
    const assistantTool: AssistantTool<Record<string, never>, { text: string }> = {
      descriptor: {
        name: 'vendor.disabled.read',
        description: 'Disabled plugin tool.',
        pluginId: 'vendor.disabled',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: { text: { type: 'string' } }
        },
        mutation: 'none',
        dangerous: false,
        approval: 'never'
      },
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ text: z.string() }).strict(),
      run
    };
    const harness = assistantHarness({
      config: { enabled: true },
      assistantTools: [assistantTool],
      catalogEnabled: { 'vendor.disabled': false },
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{ id: 'call-1', name: 'vendor.disabled.read', input: {} }]
      })
    });

    const result = await harness.ask('run disabled tool');

    expect(result.text).toContain('Unknown assistant tool');
    expect(run).not.toHaveBeenCalled();
  });

  it('executes read-only command tools immediately when confirmation is disabled', async () => {
    const executeCommand = vi.fn().mockResolvedValue({
      commandBody: '/assistant status',
      handled: true,
      responseText: 'assistant status ok',
      metadata: { plane: 'group_operation', invocation: 'group_only', conversation: 'same_chat', mutation: 'none' }
    });
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: true, requireConfirmation: false },
      executeCommand,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/assistant status' }
        }]
      })
    });

    const result = await harness.ask('check status');

    expect(result).toMatchObject({ reply: false, text: '' });
    expect(executeCommand).toHaveBeenCalledWith(expect.objectContaining({
      body: '/assistant status',
      dispatchResponse: true
    }));
  });

  it('hides command execution tools when command execution is disabled', async () => {
    const executeCommand = vi.fn();
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: false, requireConfirmation: false },
      executeCommand,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/assistant status' }
        }]
      })
    });

    const result = await harness.ask('check status');

    expect(result.text).toContain('Unknown assistant tool');
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('requires a confirmed task for assistant settings changes even when execution is enabled', async () => {
    const executeCommand = vi.fn();
    const harness = assistantHarness({
      config: { enabled: true, allowCommandExecution: true, requireConfirmation: false },
      executeCommand,
      model: fakeModel({
        kind: 'tool_calls',
        calls: [{
          id: 'call-1',
          name: 'command.execute',
          input: { body: '/assistant config allowCommandExecution=true' }
        }]
      })
    });

    const result = await harness.ask('enable yourself');

    expect(result.text).toContain('Confirmed task execution is unavailable');
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('filters command inventory by assistant plane and actor permission', async () => {
    const commands = [{
      namespace: 'doas',
      subcommand: 'lock',
      registrationOrder: 0,
      metadata: {
        plane: 'group_operation' as const,
        invocation: 'group_only' as const,
        conversation: 'same_chat' as const,
        pluginId: 'official.doas',
        permission: 'doas.moderate',
        mutation: 'durable' as const,
        requiredBotCapabilities: []
      }
    }, {
      namespace: 'ops',
      subcommand: 'outbox',
      registrationOrder: 1,
      metadata: {
        plane: 'bot_admin' as const,
        invocation: 'private_only' as const,
        conversation: 'same_chat' as const,
        permission: 'ops.read',
        mutation: 'none' as const,
        requiredBotCapabilities: []
      }
    }, {
      namespace: 'help',
      subcommand: '*',
      registrationOrder: 2,
      metadata: {
        plane: 'system' as const,
        invocation: 'either' as const,
        conversation: 'same_chat' as const,
        mutation: 'none' as const,
        requiredBotCapabilities: []
      }
    }];
    const catalog = {
      listManifests: () => [],
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({})
    };

    await expect(commandInventoryForAssistant({
      commands,
      plane: 'managed_group',
      actorIdentityId: 'identity-member',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      catalog,
      explainPermission: async () => ({ allowed: true, reasons: [] })
    })).resolves.toEqual([
      expect.objectContaining({ usage: '/doas lock' }),
      expect.objectContaining({ usage: '/help' })
    ]);

    await expect(commandInventoryForAssistant({
      commands,
      plane: 'platform_admin',
      actorIdentityId: 'identity-admin',
      unitId: 'global-scope',
      catalog,
      explainPermission: async (input) => ({
        allowed: input.action === 'ops.read',
        reasons: []
      })
    })).resolves.toEqual([
      expect.objectContaining({ usage: '/ops outbox' }),
      expect.objectContaining({ usage: '/help' })
    ]);
  });

  it('keeps member-enabled poll creation in the assistant command inventory', async () => {
    const commands = [{
      namespace: 'poll',
      subcommand: 'create',
      registrationOrder: 0,
      metadata: {
        plane: 'group_operation' as const,
        invocation: 'group_only' as const,
        conversation: 'same_chat' as const,
        pluginId: 'official.poll-assistant',
        permission: 'polls.create',
        requiresManagedGroup: true,
        requiresCurrentManagedGroupMembership: true,
        currentManagedGroupMembershipMode: 'effective_unit' as const,
        allowCurrentManagedGroupMemberConfigPath: 'allowMemberCreation',
        mutation: 'durable' as const,
        requiredBotCapabilities: ['botIsAdmin', 'canSend']
      }
    }];
    const configFor = vi.fn()
      .mockResolvedValueOnce({ allowMemberCreation: true })
      .mockResolvedValueOnce({ allowMemberCreation: false });
    const catalog = {
      listManifests: () => [],
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor
    };
    const explainPermission = vi.fn().mockImplementation(async (permissionInput: {
      allowCurrentManagedGroupMember?: boolean | undefined;
    }) => ({
      allowed: permissionInput.allowCurrentManagedGroupMember === true,
      reasons: []
    }));
    const inventoryInput = {
      commands,
      plane: 'managed_group' as const,
      actorIdentityId: 'identity-member',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      catalog,
      botCapabilities: capabilities(),
      explainPermission
    };

    await expect(commandInventoryForAssistant(inventoryInput)).resolves.toEqual([
      expect.objectContaining({ usage: '/poll create' })
    ]);
    expect(configFor).toHaveBeenNthCalledWith(
      1,
      'official.poll-assistant',
      'scope-1',
      'identity-member'
    );
    expect(explainPermission).toHaveBeenNthCalledWith(1, expect.objectContaining({
      action: 'polls.create',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      requiresCurrentManagedGroupMembership: true,
      currentManagedGroupMembershipMode: 'effective_unit',
      allowCurrentManagedGroupMember: true
    }));

    await expect(commandInventoryForAssistant(inventoryInput)).resolves.toEqual([]);
    expect(explainPermission).toHaveBeenNthCalledWith(2, expect.not.objectContaining({
      allowCurrentManagedGroupMember: true
    }));
  });

  it('summarizes official plugin config through control descriptors', async () => {
    const context = await buildAssistantContext({
      plane: 'managed_group',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorWid: 'admin@c.us',
      assistantConfig: parseAssistantConfig({ enabled: true }),
      permission: { allowed: true, reasons: [] },
      catalog: {
        listManifests: () => [assistantManifest],
        enabledFor: vi.fn().mockResolvedValue(true),
        configFor: vi.fn().mockResolvedValue({
          enabled: true,
          acknowledgement: { enabled: true, delaySeconds: 25 }
        })
      },
      summarizePluginConfig: summarizeOfficialPluginConfig
    });

    expect(context.plugins).toEqual([
      expect.objectContaining({
        pluginId: 'official.nl-assistant',
        assistant: expect.objectContaining({
          summary: assistantManifest.assistant?.summary
        }),
        config: {
          flags: expect.objectContaining({
            enabled: true,
            'acknowledgement.enabled': true,
            'acknowledgement.delaySeconds': 25
          }),
          summary: expect.arrayContaining([
            'enabled=true',
            'acknowledgement.enabled=true',
            'acknowledgement.delaySeconds=25'
          ])
        }
      })
    ]);
  });

  it('localizes key-backed plugin descriptions and assistant workflows', async () => {
    const translations: Record<string, string> = {
      'official.poll-assistant.description': 'Descrição localizada',
      'official.poll-assistant.assistant.summary': 'Resumo localizado',
      'official.poll-assistant.assistant.workflow.create': 'Criação localizada',
      'official.poll-assistant.assistant.workflow.inspect': 'Consulta localizada',
      'official.poll-assistant.assistant.workflow.manage': 'Gestão localizada'
    };
    const context = await buildAssistantContext({
      plane: 'platform_admin',
      unitId: 'scope-1',
      actorWid: 'admin@c.us',
      assistantConfig: parseAssistantConfig({ enabled: true }),
      permission: { allowed: true, reasons: [] },
      catalog: {
        listManifests: () => [historicalManifest(pollAssistantManifest)],
        enabledFor: vi.fn().mockResolvedValue(true),
        configFor: vi.fn().mockResolvedValue({})
      },
      translatePluginMessage: (key) => translations[key] ?? key
    });

    expect(context.plugins[0]).toMatchObject({
      description: 'Descrição localizada',
      assistant: {
        summary: 'Resumo localizado',
        workflows: [
          { description: 'Criação localizada' },
          { description: 'Consulta localizada' },
          { description: 'Gestão localizada' }
        ]
      }
    });
  });

  it('summarizes resolved response locale for language-biased answers', async () => {
    const context = await buildAssistantContext({
      plane: 'managed_group',
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorWid: 'admin@c.us',
      assistantConfig: parseAssistantConfig({ enabled: true }),
      permission: { allowed: true, reasons: [] },
      responseLocale: {
        locale: 'pt-PT',
        source: 'PROFILE',
        subjectId: 'scope-1'
      }
    });

    expect(context.responseLocale).toEqual({
      locale: 'pt-PT',
      source: 'PROFILE',
      subjectId: 'scope-1'
    });
  });

  it('builds an OpenAI assistant model from provider-specific key material', () => {
    const model = createExternalAssistantModel('openai', { apiKey: 'test-key' });

    expect(model).toBeInstanceOf(OpenAiAssistantModel);
    expect((model as OpenAiAssistantModel).model).toBe(DEFAULT_OPENAI_ASSISTANT_MODEL);
  });

  it('sends structured context to the OpenAI Responses API and parses structured output', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const controller = new AbortController();
    const onResponseMetadata = vi.fn();
    const model = new OpenAiAssistantModel({
      apiKey: 'test-key',
      model: DEFAULT_OPENAI_ASSISTANT_MODEL,
      reasoningEffort: 'high',
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        request = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify({
          output_text: JSON.stringify({
            kind: 'tool_calls',
            text: null,
            question: null,
            reason: null,
            calls: [{
              id: 'call-1',
              name: 'command.execute',
              inputJson: JSON.stringify({ body: '/doas lock' })
            }]
          })
        }), { status: 200, headers: { 'x-request-id': 'req_fixture_123' } });
      }) as typeof fetch
    });

    const responseLocale = {
      locale: 'pt-PT',
      source: 'PROFILE' as const,
      subjectId: 'scope-1'
    };
    const decision = await model.decide({
      question: 'how should we handle spam?',
      context: {
        ...assistantContextForModel(),
        responseLocale
      },
      tools: [],
      history: [],
      signal: controller.signal,
      onResponseMetadata
    });

    expect(decision).toEqual({
      kind: 'tool_calls',
      calls: [{
        id: 'call-1',
        name: 'command.execute',
        input: { body: '/doas lock' }
      }]
    });
    expect(request?.url).toBe('https://api.openai.com/v1/responses');
    expect(request?.init.headers).toMatchObject({
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json'
    });
    expect(request?.init.signal).toBe(controller.signal);
    expect(onResponseMetadata).toHaveBeenCalledWith({ httpStatus: 200, requestId: 'req_fixture_123' });
    const body = JSON.parse(String(request?.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: DEFAULT_OPENAI_ASSISTANT_MODEL,
      reasoning: { effort: 'high' }
    });
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({
      role: 'developer',
      content: expect.stringContaining('never stop mid-sentence')
    });
    expect(input[0]?.content).toEqual(expect.stringContaining('context.ambientConversation contains the latest count-bounded messages of this chat (the group, or your private chat with the requester) supplied as candidate background only'));
    expect(input[0]?.content).toEqual(expect.stringContaining('Never discard or declare an ambient message unrelated solely because it is old'));
    expect(input[0]?.content).toEqual(expect.stringContaining('Before using context.ambientConversation, assess whether it is relevant to the latest question'));
    const userPayload = JSON.parse(String(input[1]?.content)) as Record<string, unknown>;
    expect(userPayload.context).toMatchObject({
      responseLocale
    });
    expect(body.text).toMatchObject({
      format: {
        type: 'json_schema',
        name: 'assistant_turn',
        strict: true
      }
    });
    const schema = (((body.text as Record<string, unknown>).format as Record<string, unknown>).schema as Record<string, unknown>);
    const properties = schema.properties as Record<string, unknown>;
    expect(properties.kind).toMatchObject({ type: 'string' });
    const text = properties.text as Record<string, unknown>;
    expect((text.anyOf as Record<string, unknown>[])[0]).toMatchObject({
      maxLength: ASSISTANT_FINAL_TEXT_MAX_CHARACTERS
    });
    const calls = properties.calls as Record<string, unknown>;
    const callsArray = (calls.anyOf as Record<string, unknown>[])[0] as Record<string, unknown>;
    const callItem = callsArray.items as Record<string, unknown>;
    const callProperties = callItem.properties as Record<string, unknown>;
    expect(callItem.required).toContain('inputJson');
    expect(callProperties.inputJson).toMatchObject({ type: 'string' });
    expect(callProperties).not.toHaveProperty('input');
  });

  it('parses Anthropic assistant responses', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const model = new AnthropicAssistantModel({
      apiKey: 'test-key',
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        request = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ kind: 'final', text: 'anthropic answer' }) }]
        }), { status: 200 });
      }) as typeof fetch
    });

    await expect(model.decide(modelInput())).resolves.toEqual({ kind: 'final', text: 'anthropic answer' });
    expect(request?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(request?.init.headers).toMatchObject({
      'x-api-key': 'test-key',
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    });
  });

  it('parses Google Gemini assistant responses', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const model = new GoogleGeminiAssistantModel({
      apiKey: 'test-key',
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        request = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ kind: 'final', text: 'gemini answer' }) }] } }]
        }), { status: 200 });
      }) as typeof fetch
    });

    await expect(model.decide(modelInput())).resolves.toEqual({ kind: 'final', text: 'gemini answer' });
    expect(request?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent');
    expect(request?.init.headers).toMatchObject({
      'x-goog-api-key': 'test-key',
      'Content-Type': 'application/json'
    });
  });

  it('parses OpenRouter assistant responses', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const model = new OpenRouterAssistantModel({
      apiKey: 'test-key',
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        request = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ kind: 'final', text: 'openrouter answer' }) } }]
        }), { status: 200 });
      }) as typeof fetch
    });

    await expect(model.decide(modelInput())).resolves.toEqual({ kind: 'final', text: 'openrouter answer' });
    expect(request?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(request?.init.headers).toMatchObject({
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json'
    });
  });

  it('parses Ollama assistant responses', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const model = new OllamaAssistantModel({
      apiKey: 'test-key',
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        request = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify({
          message: { content: JSON.stringify({ kind: 'final', text: 'ollama answer' }) }
        }), { status: 200 });
      }) as typeof fetch
    });

    await expect(model.decide(modelInput())).resolves.toEqual({ kind: 'final', text: 'ollama answer' });
    expect(request?.url).toBe('http://localhost:11434/api/chat');
    expect(request?.init.headers).toMatchObject({
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json'
    });
  });

  it('fails fast when OpenAI provider is selected without an API key', () => {
    expect(() => new OpenAiAssistantModel({ apiKey: '' })).toThrow('OpenAI assistant model requires an API key.');
  });
});

async function seedLegacyToolApproval(harness: ReturnType<typeof assistantHarness>, name: string): Promise<string> {
  await harness.run('/assistant status');
  const id = 'legacy-pending-tool';
  await harness.ephemeralStore.set(`assistant-tool-execution:${id}`, {
    id, plane: 'managed_group', invocation: 'direct', chatSurface: 'private', threadRole: 'new',
    calls: [{ id: 'call-1', name, input: {} }], chatId: 'admin@c.us',
    message: normalizedMessage({ body: 'legacy request', context: 'private', chatId: 'admin@c.us', senderWid: 'admin@c.us' }),
    actorIdentityId: 'identity:admin@c.us', unitId: 'scope-1', groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'MANAGE', createdAt: new Date().toISOString()
  });
  await harness.ephemeralStore.set('assistant-tool-execution-index:admin@c.us:identity:admin@c.us', [id]);
  return id;
}

function assistantHarness(input: {
  canConfigureScope?: boolean;
  personality?: AssistantPersonalityStore | undefined;
  config?: Record<string, unknown> | undefined;
  catalogEnabled?: Record<string, boolean> | undefined;
  catalogConfigs?: Record<string, Record<string, unknown>> | undefined;
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  configFor?: ((unitId: string, actorIdentityId?: string | undefined) => Promise<Record<string, unknown>>) | undefined;
  configureIdentity?: ReturnType<typeof vi.fn> | undefined;
  unsetIdentityConfig?: ReturnType<typeof vi.fn> | undefined;
  flowEngine?: Record<string, unknown> | undefined;
  executeCommand?: ReturnType<typeof vi.fn> | undefined;
  assistantTools?: AssistantTool[] | undefined;
  executeAssistantToolPluginActions?: ReturnType<typeof vi.fn> | undefined;
  assistantPlatformContext?: (() => Promise<{ summaries: string[] }>) | undefined;
  assistantRunRegistry?: AssistantRunRegistry | undefined;
  onAssistantStatusText?: (() => void) | undefined;
  resolveAmbientConversation?: ((input: Parameters<MemoryAssistantAmbientContextStore['resolve']>[0]) =>
    Promise<ReturnType<MemoryAssistantAmbientContextStore['resolve']>>) | undefined;
  identityAddressFor?: ((wid: string) => ReturnType<typeof identityAddressResolution>) | undefined;
} = {}) {
  const guard = {
    authorize: vi.fn().mockResolvedValue({
      allowed: true,
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    })
  };
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), assistantManifest.messageNamespace, assistantManifest.defaultMessages);
  const router = new CommandRouter(guard as never, undefined, false, i18n);
  const dataStore = new MemoryPluginDataStore();
  const ephemeralStore = new MemoryPluginEphemeralStore(assistantManifest.pluginId);
  const transport = new MockTransportAdapter('bot@mock', [], [], {}, {}, capabilities());
  const identityAddressesById = new Map<string, ReturnType<typeof identityAddressResolution>>();
  const resolveActorIdentity = (wid: string) => {
    const resolution = (input.identityAddressFor ?? identityAddressResolution)(wid);
    identityAddressesById.set(resolution.identityId, resolution);
    return resolution;
  };
  let config = { ...(input.config ?? {}) };
  const catalogEnabled: Record<string, boolean> = {
    'official.nl-assistant': true,
    'official.doas': true,
    ...Object.fromEntries((input.assistantTools ?? []).flatMap((tool) =>
      tool.descriptor.pluginId ? [[tool.descriptor.pluginId, true]] : []
    )),
    ...(input.catalogEnabled ?? {})
  };
  const catalogConfigs: Record<string, Record<string, unknown>> = {
    'official.nl-assistant': config,
    'official.doas': { enabled: true },
    ...(input.catalogConfigs ?? {})
  };

  registerAssistantCommands({
    assistantPersonality: input.personality,
    router,
    config: { RUNTIME_BINDING_ID: 'test-runtime' } as never,
    flowEngine: (input.flowEngine ?? {}) as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    pluginId: assistantManifest.pluginId,
    manifest: assistantManifest,
    dataStore,
    ephemeralStore,
    resolveIdentityAddress: async (wid) => resolveActorIdentity(wid),
    resolveStableIdentityById: async (identityId) => {
      const resolution = identityAddressesById.get(identityId);
      if (!resolution) {
        throw new Error(`Authoritative test identity ${identityId} is unavailable.`);
      }
      return resolution;
    },
    configFor: input.configFor ?? (async () => config),
    enabledFor: async () => true,
    setConfig: async (_unitId, patch) => {
      config = deepMerge(config, patch);
      catalogConfigs['official.nl-assistant'] = config;
    },
    configureIdentity: input.configureIdentity ?? vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      unitId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: ['quota'],
      removedKeys: 0
    }),
    unsetIdentityConfig: input.unsetIdentityConfig ?? vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      unitId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: [],
      removedKeys: 1,
      removedKey: 'quota'
    }),
    catalog: {
      listManifests: () => [assistantManifest, doasManifest],
      enabledFor: async (pluginId) => catalogEnabled[pluginId] ?? false,
      configFor: async (pluginId) => catalogConfigs[pluginId] ?? {}
    },
    botCapabilitiesFor: async () => capabilities(),
    explainPermission: async request => ({
      allowed: request.action !== 'plugin.configure' || input.canConfigureScope !== false,
      reasons: ['Allowed to perform assistant.allowed.']
    }),
    ...(input.executeCommand ? { executeCommand: input.executeCommand } : {}),
    ...(input.assistantTools ? { assistantTools: input.assistantTools } : {}),
    ...(input.executeAssistantToolPluginActions
      ? { executeAssistantToolPluginActions: input.executeAssistantToolPluginActions }
      : {}),
    commandInventory: () => router.listCommands(),
    assistantPlatformContext: input.assistantPlatformContext ?? (async () => ({ summaries: [] })),
    ...(input.assistantRunRegistry ? { assistantRunRegistry: input.assistantRunRegistry } : {}),
    sendAssistantStatusText: async (status) => {
      input.onAssistantStatusText?.();
      await transport.sendText(status.chatId, status.text, {
        ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {}),
        ...(status.mentionedWids ? { mentionedWids: status.mentionedWids } : {}),
        ...(status.mentionAll ? { mentionAll: true } : {}),
        ...(status.groupMentions ? { groupMentions: status.groupMentions } : {})
      });
    },
    enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
  }, { model: input.model, quotaStore: input.quotaStore });

  return {
    router,
    ephemeralStore,
    transport,
    get config() {
      return config;
    },
    async run(body: string, options: {
      actorWid?: string | undefined;
      mentionedWids?: string[] | undefined;
      context?: 'group' | 'private' | undefined;
      signal?: AbortSignal | undefined;
    } = {}) {
      const actorWid = options.actorWid ?? 'admin@c.us';
      const message = normalizedMessage({
        body,
        context: options.context ?? 'group',
        chatId: options.context === 'private' ? actorWid : 'group@g.us',
        senderWid: actorWid,
        authorWid: actorWid,
        mentions: (options.mentionedWids ?? []).map((wid) => ({ wid, token: `@${wid.split('@')[0]}` }))
      });
      const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport,
        actor: {
          wid: actorWid,
          identityAddress: resolveActorIdentity(actorWid),
          fromMe: false
        },
        ...(options.signal ? { signal: options.signal } : {})
      });
    },
    async ask(question: string, options: {
      group?: boolean;
      messageId?: string;
      actorWid?: string | undefined;
      plane?: 'managed_group' | 'platform_admin' | undefined;
      signal?: AbortSignal | undefined;
    } = {}) {
      const actorWid = options.actorWid ?? 'admin@c.us';
      const actorAddress = resolveActorIdentity(actorWid);
      const plane = options.plane ?? 'managed_group';
      const message = normalizedMessage({
        ...(options.messageId ? { id: options.messageId } : {}),
        body: question,
        context: options.group ? 'group' : 'private',
        chatId: options.group ? 'group@g.us' : actorWid,
        senderWid: actorWid,
        authorWid: actorWid,
        mentions: []
      });
      const resolvedConfig = parseAssistantConfig(await (input.configFor ?? (async () => config))(
        'scope-1',
        actorAddress.identityId
      ));
      const result = await askAssistant({
        message,
        actor: {
          wid: actorWid,
          identityAddress: actorAddress,
          fromMe: false
        },
        unitId: 'scope-1',
        ...(plane === 'managed_group' ? { groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'MANAGE' as const } : {}),
        plane,
        invocation: options.group ? 'mention' : 'direct',
        chatSurface: options.group ? 'group' : 'private',
        botIdentityId: 'identity-bot',
        question,
        config: resolvedConfig,
        runtime: {
          config: { RUNTIME_BINDING_ID: 'test-runtime' } as never,
          flowEngine: (input.flowEngine ?? {}) as never,
          assistantPersonality: input.personality,
          ephemeralStore,
          executeCommand: input.executeCommand,
          commandInventory: () => router.listCommands(),
          catalog: {
            listManifests: () => [assistantManifest, doasManifest],
            enabledFor: async (pluginId) => catalogEnabled[pluginId] ?? false,
            configFor: async (pluginId) => catalogConfigs[pluginId] ?? {}
          },
          botCapabilitiesFor: async () => capabilities(),
          explainPermission: async () => ({
            allowed: true,
            reasons: ['Allowed to perform assistant.allowed.']
          }),
          assistantPlatformContext: input.assistantPlatformContext ?? (async () => ({ summaries: [] })),
          ...(input.assistantTools ? { assistantTools: input.assistantTools } : {}),
          ...(input.assistantRunRegistry ? { runRegistry: input.assistantRunRegistry } : {}),
          ...(input.resolveAmbientConversation ? { resolveAmbientConversation: input.resolveAmbientConversation } : {}),
          sendStatusText: async (status) => {
            input.onAssistantStatusText?.();
            await transport.sendText(status.chatId, status.text, {
              ...(status.quotePolicy ? { quotePolicy: status.quotePolicy } : {}),
              ...(status.quotedMessageId ? { quotedMessageId: status.quotedMessageId } : {}),
        ...(status.mentionedWids ? { mentionedWids: status.mentionedWids } : {}),
        ...(status.mentionAll ? { mentionAll: true } : {}),
        ...(status.groupMentions ? { groupMentions: status.groupMentions } : {})
            });
          },
          resolveLocale: (localeInput) => i18n.resolveLocale(localeInput),
          translateResolvedLocale: (locale) => i18n.translator(locale.locale, locale.languagePackSubjects)
        },
        model: input.model,
        quotaStore: input.quotaStore,
        ...(options.signal ? { signal: options.signal } : {})
      });
      return {
        handled: true,
        text: result.text,
        reply: result.reply,
        ...(result.reply ? { response: { kind: 'text', text: result.text, quotedMessageId: message.id } } : {}),
        pluginActions: result.pluginActions
      };
    }
  };
}

function assistantRuntime(config: Record<string, unknown>, input: {
  explainPermission?: ReturnType<typeof vi.fn> | undefined;
  assistantHelpSnapshotFor?: ReturnType<typeof vi.fn> | undefined;
} = {}) {
  return {
    ...runtimeContext({
      pluginId: assistantManifest.pluginId,
      manifest: assistantManifest,
      config
    }),
    catalog: {
      listManifests: () => [assistantManifest, doasManifest],
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockImplementation(async (pluginId: string) => {
        if (pluginId === assistantManifest.pluginId) {
          return config;
        }
        return { enabled: true };
      })
    },
    botCapabilitiesFor: vi.fn().mockResolvedValue(capabilities()),
    ...(input.assistantHelpSnapshotFor
      ? { assistantHelpSnapshotFor: input.assistantHelpSnapshotFor }
      : {}),
    explainPermission: input.explainPermission ?? vi.fn().mockResolvedValue({
      allowed: true,
      reasons: ['Allowed to perform assistant.allowed.']
    })
  };
}

function messageEvent(overrides: {
  id?: string | undefined;
  body: string;
  mentionedWids: string[];
  replyToMessageId?: string | undefined;
  isQuoteReplyToBot?: boolean | undefined;
  botIdentityId?: string | undefined;
  mentionsBot?: boolean | undefined;
}) {
  return {
    pluginId: assistantManifest.pluginId,
    unitId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE' as const,
	    receivedAt: new Date('2026-06-12T12:00:00Z'),
	    message: normalizedMessage({
	      ...(overrides.id ? { id: overrides.id } : {}),
	      body: overrides.body,
	      ...(overrides.replyToMessageId ? { replyTo: { messageId: overrides.replyToMessageId } } : {}),
	      mentions: overrides.mentionedWids.map((wid) => ({ wid, token: `@${wid.split('@')[0]}` }))
    }),
    actorIdentityId: 'identity:admin@c.us',
    actorWid: 'admin@c.us',
    actor: {
      wid: 'admin@c.us',
      identityAddress: identityAddressResolution('admin@c.us'),
      fromMe: false
    },
    isCommandLike: false,
    mentionsBot: overrides.mentionsBot ?? (overrides.mentionedWids.length > 0),
    ...(overrides.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: overrides.isQuoteReplyToBot } : {}),
    botIdentityId: overrides.botIdentityId ?? 'identity-bot'
  };
}

function openAiConfig(overrides: {
  quota?: Partial<ReturnType<typeof parseAssistantConfig>['quota']> | undefined;
} = {}): Record<string, unknown> {
  return {
    enabled: true,
    model: { provider: 'openai' },
    ...(overrides.quota ? { quota: overrides.quota } : {})
  };
}

class MemoryAssistantQuotaStore implements AssistantQuotaStore {
  private readonly counts = new Map<string, number>();

  async reserve(input: AssistantQuotaReservationInput): Promise<AssistantQuotaReservation> {
    const identityId = input.actorIdentityId;
    const dimensions = assistantQuotaDimensions(input.unitId, input.quota, input.now);
    if (input.quota.mode === 'enforce') {
      for (const dimension of dimensions) {
        const count = this.count(identityId, input.provider, dimension);
        if (count >= dimension.limit) {
          return {
            kind: 'blocked',
            identityId,
            blocked: this.observation({ ...dimension, requestCount: count })
          };
        }
      }
    }

    const records = dimensions.map((dimension) => {
      const key = this.key(identityId, input.provider, dimension);
      const requestCount = (this.counts.get(key) ?? 0) + 1;
      this.counts.set(key, requestCount);
      return { ...dimension, requestCount };
    });
    return {
      kind: 'allowed',
      identityId,
      records,
      overLimit: input.quota.mode === 'audit'
        ? records.filter((record) => record.requestCount > record.limit).map((record) => this.observation(record))
        : []
    };
  }

  private count(identityId: string, provider: string, dimension: AssistantQuotaUsageRecord | Omit<AssistantQuotaUsageRecord, 'requestCount'>): number {
    return this.counts.get(this.key(identityId, provider, dimension)) ?? 0;
  }

  private key(identityId: string, provider: string, dimension: Omit<AssistantQuotaUsageRecord, 'requestCount'>): string {
    return [
      identityId,
      provider,
      dimension.kind,
      dimension.unitId ?? 'global',
      dimension.periodKind,
      dimension.periodKey
    ].join('|');
  }

  private observation(record: AssistantQuotaUsageRecord): AssistantQuotaObservation {
    return {
      ...record,
      label: record.kind === 'account-day'
        ? 'account daily'
        : record.kind === 'account-month'
          ? 'account monthly'
          : 'scope daily'
    };
  }
}

function slowModel(decision: unknown): AssistantModel {
  const model = fakeModel(decision);
  return { decide: async (input) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return model.decide(input);
  } };
}

function fakeModel(decision: unknown): AssistantModel {
  return {
    decide: vi.fn(async (input: Parameters<AssistantModel['decide']>[0]) => {
      const latestResults = input.history.at(-1)?.results ?? [];
      if (latestResults.length > 0) {
        return {
          kind: 'final',
          text: latestResults.map((result) => `${result.name}: ${result.status} ${JSON.stringify(result.content)}`).join('\n')
        };
      }
      return decision;
    })
  };
}

function throwingModel(message: string): AssistantModel {
  return {
    decide: vi.fn(async () => {
      throw new Error(message);
    })
  };
}

function modelInput(): Parameters<AssistantModel['decide']>[0] {
  return {
    question: 'how should we handle spam?',
    context: assistantContextForModel(),
    tools: [],
    history: []
  };
}

function assistantContextForModel() {
  return {
    plane: 'managed_group' as const,
    scope: {
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE' as const
    },
    caller: {
      actorWid: 'admin@c.us',
      permission: {
        allowed: true,
        reasons: ['Allowed to perform assistant.allowed.']
      }
    },
    assistant: {
      config: {
        enabled: true,
        respondToMentions: true,
        requireConfirmation: true,
        allowCommandExecution: false
      },
      model: parseAssistantConfig({}).model,
      invocationPolicy: {
        group: {
          newThread: 'mention_required' as const,
          continuation: 'mention_and_quote_reply_required' as const,
          unmentionedQuoteReply: 'ignored' as const
        }
      }
    },
    botCapabilities: capabilities(),
    tools: [],
    plugins: [],
    commands: [{
      route: { namespace: 'doas', subcommand: 'lock' },
      usage: '/doas lock',
      pluginId: 'official.doas',
      permission: 'doas.moderate',
      dangerous: false,
      mutation: 'durable' as const,
      requiredBotCapabilities: []
    }]
  };
}

function expectNoMemberInternals(text: unknown): void {
  expect(text).toEqual(expect.any(String));
  const rendered = String(text);
  expect(rendered).not.toMatch(/\bscopes?\b/i);
  expect(rendered).not.toContain('official.');
  expect(rendered).not.toContain('enabled=false');
  expect(rendered).not.toContain('canManageInvite');
  expect(rendered).not.toContain('plugin.configure');
}

function capabilities(): GroupCapabilities {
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
    canSetDescription: true
  };
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (isRecord(value) && isRecord(next[key])) {
      next[key] = deepMerge(next[key] as Record<string, unknown>, value);
    } else {
      next[key] = value;
    }
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
