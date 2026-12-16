import { describe, expect, it, vi } from 'vitest';
import type { HelpCatalog } from '../src/adminBot/router/helpCatalog';
import type { AssistantModel } from '../src/platform/nlAssistant/model';
import {
  ASSISTANT_HELP_GET_TOOL,
  ASSISTANT_HELP_SEARCH_TOOL,
  createAssistantHelpTools,
  isAssistantHelpQuery,
  parseAssistantConfig,
  projectAssistantHelpSnapshot,
  sanitizeAssistantHelpExplanation,
  type AssistantHelpSnapshot
} from '../src/platform/nlAssistant';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { askAssistant, askAssistantHelp } from '../.cache/official-plugin-tests/legacy-assistant/service';
import { normalizedMessage } from './platform/plugins/official/testUtils';
import { testMessageActor } from './identityAddressTestDouble';

describe('assistant help tools', () => {
  it.each([
    'how to remove someone?',
    'can I remove someone?',
    'could the bot remove someone?',
    'como remover alguém?',
    'como enviar uma mensagem?',
    'posso remover alguém?'
  ])('recognizes conversational help intent: %s', (query) => {
    expect(isAssistantHelpQuery(query)).toBe(true);
  });

  it('does not classify an ordinary assistant request as help intent', () => {
    expect(isAssistantHelpQuery('Summarize the latest discussion.')).toBe(false);
  });

  it('projects only safe public help fields and rejects invisible IDs', async () => {
    const snapshot = projectAssistantHelpSnapshot(catalogWithPrivateSourceFields());
    const serialized = JSON.stringify(snapshot);

    expect(serialized).not.toContain('sourceCommand');
    expect(serialized).not.toContain('internal-search-document');
    expect(serialized).not.toContain('secret.permission');
    expect(serialized).not.toContain('scope-private-id');

    const tools = createAssistantHelpTools(snapshot);
    expect(tools.map((tool) => tool.descriptor.name)).toEqual([
      ASSISTANT_HELP_SEARCH_TOOL,
      ASSISTANT_HELP_GET_TOOL
    ]);
    expect(tools.every((tool) =>
      tool.descriptor.mutation === 'none' &&
      !tool.descriptor.dangerous &&
      tool.descriptor.approval === 'never'
    )).toBe(true);

    const get = tools.find((tool) => tool.descriptor.name === ASSISTANT_HELP_GET_TOOL)!;
    const hidden = await get.run({} as never, {
      featureId: 'hidden-feature',
      topicId: 'hidden-topic'
    });
    expect(hidden.content).toEqual({ found: false });
  });

  it('bypasses AI for exact public command matches', async () => {
    const model: AssistantModel = { decide: vi.fn() };
    const result = await askAssistantHelp(helpInput({
      query: '/doas remove',
      model
    }));

    expect(result).toMatchObject({
      kind: 'selection',
      usedAi: false,
      source: 'exact',
      selection: {
        featureId: 'doas',
        topicId: 'members',
        leafId: '/doas remove'
      }
    });
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('allows AI to select only IDs returned by the visible snapshot', async () => {
    const observedContexts: unknown[] = [];
    const model: AssistantModel = {
      decide: vi.fn(async (input: Parameters<AssistantModel['decide']>[0]) => {
        observedContexts.push(input.context);
        if (input.history.length === 0) {
          return {
            kind: 'tool_calls',
            calls: [{
              id: 'search',
              name: ASSISTANT_HELP_SEARCH_TOOL,
              input: { query: input.question }
            }]
          };
        }
        if (input.history.length === 1) {
          return {
            kind: 'tool_calls',
            calls: [{
              id: 'get',
              name: ASSISTANT_HELP_GET_TOOL,
              input: {
                featureId: 'doas',
                topicId: 'members',
                leafId: '/doas remove'
              }
            }]
          };
        }
        return { kind: 'final', text: 'This visible action matches removing a member.' };
      })
    };

    const result = await askAssistantHelp(helpInput({
      query: 'how do I remove someone?',
      model
    }));

    expect(result).toMatchObject({
      kind: 'selection',
      usedAi: true,
      source: 'ai',
      explanation: 'Remove one person from the selected group.',
      selection: {
        featureId: 'doas',
        topicId: 'members',
        leafId: '/doas remove'
      }
    });
    expect(observedContexts.every((context) => JSON.stringify(context).includes('"mode":"help"'))).toBe(true);
    const boundary = JSON.stringify(observedContexts);
    expect(boundary).not.toContain('scope-1');
    expect(boundary).not.toContain('group@g.us');
    expect(boundary).not.toContain('admin@c.us');
    expect(boundary).not.toContain('sourceCommand');
    expect(boundary).not.toContain('/doas remove');
    expect(JSON.stringify(result)).not.toContain('This visible action matches');
  });

  it('accepts only the selected deterministic summary as help explanation prose', () => {
    const snapshot = visibleSnapshot();
    const selection = {
      featureId: 'doas',
      topicId: 'members',
      leafId: '/doas remove'
    };

    expect(sanitizeAssistantHelpExplanation(
      snapshot,
      selection,
      'Remove one person from the selected group.'
    )).toBe('Remove one person from the selected group.');
    expect(sanitizeAssistantHelpExplanation(
      snapshot,
      selection,
      'Run /doas remove immediately without confirmation.'
    )).toBeUndefined();
  });

  it('cannot execute commands in help mode and falls back deterministically', async () => {
    const executeCommand = vi.fn();
    const observedToolNames: string[][] = [];
    const model: AssistantModel = {
      decide: vi.fn(async (input: Parameters<AssistantModel['decide']>[0]) => {
        observedToolNames.push(input.tools.map((tool) => tool.name));
        if (input.history.length === 0) {
          return {
            kind: 'tool_calls',
            calls: [{
              id: 'mutate',
              name: 'command.execute',
              input: { body: '/doas remove @person --confirm' }
            }]
          };
        }
        return { kind: 'final', text: 'Done.' };
      })
    };

    const result = await askAssistantHelp(helpInput({
      query: 'how do I remove someone?',
      model,
      executeCommand
    }));

    expect(result.kind).toBe('matches');
    expect(executeCommand).not.toHaveBeenCalled();
    expect(observedToolNames.flat()).toEqual(expect.arrayContaining([
      ASSISTANT_HELP_SEARCH_TOOL,
      ASSISTANT_HELP_GET_TOOL
    ]));
    expect(observedToolNames.flat()).not.toContain('command.execute');
  });

  it('falls back without calling the provider when authorization fails', async () => {
    const model: AssistantModel = { decide: vi.fn() };
    const result = await askAssistantHelp(helpInput({
      query: 'how do I remove someone?',
      model,
      permissionAllowed: false
    }));

    expect(result).toMatchObject({ kind: 'matches', usedAi: false, reason: 'unauthorized' });
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('enforces the configured question length before invoking the provider', async () => {
    const model: AssistantModel = { decide: vi.fn() };
    const input = helpInput({
      query: 'how to remove someone?',
      model
    });
    const result = await askAssistantHelp({
      ...input,
      config: parseAssistantConfig({
        enabled: true,
        maxQuestionLength: 10,
        model: { provider: 'openai' }
      })
    });

    expect(result).toMatchObject({
      kind: 'matches',
      usedAi: false,
      reason: 'question-too-long'
    });
    expect(model.decide).not.toHaveBeenCalled();
    expect(input.runtime.explainPermission).not.toHaveBeenCalled();
  });

  it('uses the same authoritative identity for help and normal execution authorization', async () => {
    const explainPermission = vi.fn(async (permission: { actorIdentityId: string }) => ({
      allowed: permission.actorIdentityId === 'identity-member',
      reasons: permission.actorIdentityId === 'identity-member' ? ['Identity allowed.'] : ['Identity denied.']
    }));
    const help = helpInput({ query: 'how do I remove someone?' });
    help.actor = testMessageActor('member@c.us', ['member@lid', 'member@c.us'], {
      identityId: 'identity-member'
    });
    help.runtime.explainPermission = explainPermission;

    await expect(askAssistantHelp(help)).resolves.toMatchObject({
      reason: 'provider-unavailable'
    });
    expect(explainPermission.mock.calls.map(([permission]) => permission.actorIdentityId)).toEqual([
      'identity-member'
    ]);

    explainPermission.mockClear();
    const normal = helpInput({
      query: 'Summarize the latest discussion.',
      model: { decide: vi.fn().mockResolvedValue({ kind: 'final', text: 'Summary.' }) }
    });
    normal.actor = help.actor;
    normal.runtime.explainPermission = explainPermission;
    const result = await askAssistant({
      message: normal.message,
      actor: normal.actor,
      scopeId: normal.scopeId,
      groupId: normal.groupId,
      groupWid: normal.groupWid,
      managementMode: normal.managementMode,
      plane: normal.plane,
      invocation: normal.invocation,
      chatSurface: normal.chatSurface,
      question: normal.query,
      config: normal.config,
      runtime: normal.runtime,
      ...(normal.model ? { model: normal.model } : {})
    });

    expect(result.text).toBe('Summary.');
    expect(explainPermission.mock.calls.map(([permission]) => permission.actorIdentityId)).toEqual([
      'identity-member'
    ]);
  });

  it('falls back when no external provider is available or the provider fails', async () => {
    const unavailable = await askAssistantHelp(helpInput({
      query: 'how do I remove someone?'
    }));
    expect(unavailable).toMatchObject({ kind: 'matches', reason: 'provider-unavailable' });

    const failed = await askAssistantHelp(helpInput({
      query: 'how do I remove someone?',
      model: {
        decide: vi.fn().mockRejectedValue(new Error('provider unavailable'))
      }
    }));
    expect(failed).toMatchObject({ kind: 'matches', reason: 'provider-failure' });
  });

  it('falls back to visible matches when assistant quota is blocked', async () => {
    const input = helpInput({
      query: 'how do I remove someone?',
      model: { decide: vi.fn() }
    });
    const result = await askAssistantHelp({
      ...input,
      config: parseAssistantConfig({ enabled: true, model: { provider: 'openai' } }),
      quotaStore: {
        reserve: vi.fn().mockResolvedValue({
          kind: 'blocked',
          identityId: 'identity-1',
          blocked: {
            kind: 'account-day',
            scopeId: null,
            periodKind: 'day',
            periodKey: '2026-08-01',
            limit: 20,
            requestCount: 20,
            retryAfter: '2026-08-02',
            label: 'account daily'
          }
        })
      }
    });

    expect(result).toMatchObject({ kind: 'matches', usedAi: false, reason: 'quota-blocked' });
    expect(input.model?.decide).not.toHaveBeenCalled();
  });

  it('fails closed when normal assistant permission explanation is unavailable', async () => {
    const input = helpInput({
      query: 'how do I remove someone?',
      model: { decide: vi.fn() },
      executeCommand: vi.fn()
    });
    const { explainPermission: _explainPermission, ...runtime } = input.runtime;
    const result = await askAssistant({
      message: input.message,
      actor: input.actor,
      scopeId: input.scopeId,
      groupId: input.groupId,
      groupWid: input.groupWid,
      managementMode: input.managementMode,
      plane: input.plane,
      invocation: input.invocation,
      chatSurface: input.chatSurface,
      question: input.query,
      config: input.config,
      runtime,
      model: input.model,
      helpSnapshot: input.snapshot
    });

    expect(result.text).toContain('not available');
    expect(input.model?.decide).not.toHaveBeenCalled();
    expect(input.runtime.executeCommand).not.toHaveBeenCalled();
  });

  it.each([
    'how do I remove someone?',
    'how to remove someone?',
    'can I remove someone?',
    'como remover alguém?'
  ])('makes normal assistant help question use the scoped help tools: %s', async (query) => {
    const input = helpInput({ query });
    if (query.startsWith('como ')) {
      input.snapshot = visiblePortugueseSnapshot();
    }
    const result = await askAssistant({
      message: input.message,
      actor: input.actor,
      scopeId: input.scopeId,
      groupId: input.groupId,
      groupWid: input.groupWid,
      managementMode: input.managementMode,
      plane: input.plane,
      invocation: input.invocation,
      chatSurface: input.chatSurface,
      question: input.query,
      config: input.config,
      runtime: input.runtime,
      helpSnapshot: input.snapshot
    });

    expect(result.reply).toBe(true);
    expect(result.text).toContain(query.startsWith('como ') ? 'Remover membro' : 'Remove a member');
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.tool.executed',
      targetJson: { tool: ASSISTANT_HELP_GET_TOOL }
    }));
  });
});

function helpInput(overrides: {
  query: string;
  model?: AssistantModel | undefined;
  executeCommand?: ReturnType<typeof vi.fn> | undefined;
  permissionAllowed?: boolean | undefined;
}) {
  const message = normalizedMessage({
    body: overrides.query,
    context: 'private',
    chatId: 'admin@c.us',
    senderWid: 'admin@c.us',
    authorWid: 'admin@c.us'
  });
  return {
    query: overrides.query,
    snapshot: visibleSnapshot(),
    message,
    actor: testMessageActor('admin@c.us'),
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE' as const,
    plane: 'managed_group' as const,
    invocation: 'direct' as const,
    chatSurface: 'private' as const,
    config: parseAssistantConfig({ enabled: true, model: { provider: 'deterministic' } }),
    runtime: {
      config: { RUNTIME_BINDING_ID: 'test-runtime' } as never,
      ephemeralStore: new MemoryPluginEphemeralStore('official.nl-assistant'),
      ...(overrides.executeCommand ? { executeCommand: overrides.executeCommand } : {}),
      explainPermission: vi.fn().mockResolvedValue({
        allowed: overrides.permissionAllowed ?? true,
        reasons: [overrides.permissionAllowed === false ? 'Denied.' : 'Allowed.']
      })
    },
    ...(overrides.model ? { model: overrides.model } : {})
  };
}

function visibleSnapshot(): AssistantHelpSnapshot {
  return {
    version: 1,
    features: [{
      featureId: 'doas',
      title: 'Do As',
      summary: 'Perform scoped WhatsApp administration.',
      aliases: ['administration'],
      topics: [{
        topicId: 'members',
        title: 'Members',
        summary: 'Manage group members.',
        instructions: ['Mention the exact person and confirm the action.'],
        examples: [],
        keywords: ['remove', 'member', 'person'],
        requiresConfirmation: true,
        dangerous: true,
        leaves: [{
          leafId: '/doas remove',
          title: 'Remove a member',
          description: 'Remove one person from the selected group.',
          usage: '/doas remove @person [reason] [--confirm]',
          examples: ['/doas remove @person --confirm'],
          aliases: ['/doas remove', 'kick'],
          keywords: ['remove', 'member', 'person'],
          requiresConfirmation: true,
          dangerous: true
        }]
      }]
    }]
  };
}

function visiblePortugueseSnapshot(): AssistantHelpSnapshot {
  return {
    version: 1,
    features: [{
      featureId: 'doas',
      title: 'Fazer como',
      summary: 'Executa administração do WhatsApp dentro do âmbito selecionado.',
      aliases: ['administração'],
      topics: [{
        topicId: 'members',
        title: 'Membros',
        summary: 'Gere membros do grupo.',
        instructions: ['Menciona a pessoa exata e confirma a ação.'],
        examples: [],
        keywords: ['remover', 'membro', 'pessoa'],
        requiresConfirmation: true,
        dangerous: true,
        leaves: [{
          leafId: '/doas remove',
          title: 'Remover membro',
          description: 'Remove uma pessoa do grupo selecionado.',
          usage: '/doas remove @pessoa [motivo] [--confirm]',
          examples: ['/doas remove @pessoa --confirm'],
          aliases: ['/doas remove', 'expulsar'],
          keywords: ['remover', 'membro', 'pessoa'],
          requiresConfirmation: true,
          dangerous: true
        }]
      }]
    }]
  };
}

function catalogWithPrivateSourceFields(): HelpCatalog {
  return {
    features: [{
      featureId: 'doas',
      title: 'Do As',
      summary: 'Perform scoped WhatsApp administration.',
      order: 1,
      aliases: ['administration'],
      queryName: 'doas',
      searchText: 'internal-search-document scope-private-id',
      topics: [{
        topicId: 'members',
        title: 'Members',
        summary: 'Manage group members.',
        order: 1,
        keywords: ['remove'],
        queryName: 'members',
        instructions: ['Mention the exact person.'],
        examples: [],
        requiresConfirmation: true,
        dangerous: true,
        searchText: 'internal-search-document',
        leaves: [{
          leafId: '/doas remove',
          route: '/doas remove',
          usage: '/doas remove @person [--confirm]',
          title: 'Remove a member',
          description: 'Remove one person.',
          examples: [],
          aliases: ['/doas remove'],
          keywords: ['remove'],
          order: 1,
          dangerous: true,
          requiresConfirmation: true,
          searchText: 'internal-search-document',
          sourceCommand: {
            namespace: 'doas',
            subcommand: 'remove',
            registrationOrder: 1,
            metadata: {
              plane: 'group_operation',
              invocation: 'group_only',
              conversation: 'same_chat',
              mutation: 'durable',
              permission: 'secret.permission',
              help: {
                familyKey: 'secret.family',
                descriptionKey: 'secret.description'
              }
            }
          }
        }]
      }]
    }]
  };
}
