import { describe, expect, it, vi } from 'vitest';
import type { GroupCapabilities } from '../../../../src/wa/transportTypes';
import { I18nService } from '../../../../src/core/i18n';
import { BUNDLED_PLUGINS } from '../../../../src/platform/plugins/registry';
import { validatePluginManifest } from '../../../../src/platform/plugins/manifest';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/plugins/runtime/pluginEphemeralStore';
import { assistantManifest } from '../../../../src/platform/plugins/official/nl-assistant/manifest';
import { nlAssistantPlugin } from '../../../../src/platform/plugins/official/nl-assistant';
import { parseAssistantConfig } from '../../../../src/platform/plugins/official/nl-assistant/config';
import { registerAssistantCommands } from '../../../../src/platform/plugins/official/nl-assistant/commands';
import { createAssistantHooks } from '../../../../src/platform/plugins/official/nl-assistant/hooks';
import {
  DEFAULT_OPENAI_ASSISTANT_MODEL,
  OpenAiAssistantModel,
  createAssistantModel,
  type AssistantModel
} from '../../../../src/platform/plugins/official/nl-assistant/model';
import {
  assistantQuotaDimensions,
  type AssistantQuotaObservation,
  type AssistantQuotaReservation,
  type AssistantQuotaReservationInput,
  type AssistantQuotaStore,
  type AssistantQuotaUsageRecord
} from '../../../../src/platform/plugins/official/nl-assistant/quota';
import { moderationManifest } from '../../../../src/platform/plugins/official/moderation-basic/manifest';
import { insightsManifest } from '../../../../src/platform/plugins/official/insights/manifest';
import { CommandRouter } from '../../../../src/router/commandRouter';
import { parseCommand } from '../../../../src/router/commandParser';
import { MockTransportAdapter } from '../../../../src/wa/transportTypes';
import { MemoryPluginDataStore, normalizedMessage, runtimeContext } from './testUtils';

describe('official.nl-assistant', () => {
  it('has a valid manifest and conservative default config', () => {
    expect(() => validatePluginManifest(assistantManifest)).not.toThrow();
    expect(parseAssistantConfig({})).toMatchObject({
      enabled: false,
      respondToMentions: true,
      advisoryOnly: true,
      requireConfirmation: true,
      allowCommandExecution: false,
      model: {
        provider: 'deterministic',
        name: 'deterministic-local',
        reasoningEffort: 'medium',
        apiKeyEnv: 'OPENAI_API_KEY'
      },
      quota: {
        enabled: true,
        mode: 'enforce',
        accountDailyLimit: 20,
        accountMonthlyLimit: 500,
        scopeDailyLimit: 200
      }
    });
  });

  it('is registered as a bundled official plugin', () => {
    expect(BUNDLED_PLUGINS.map((plugin) => plugin.manifest.pluginId)).toContain('official.nl-assistant');
    expect(nlAssistantPlugin.manifest.pluginId).toBe('official.nl-assistant');
  });

  it('supports assistant status and on/off commands', async () => {
    const harness = assistantHarness();

    await expect(harness.run('/assistant status')).resolves.toMatchObject({
      text: expect.stringContaining('enabled=false')
    });
    await expect(harness.run('/assistant on')).resolves.toMatchObject({
      text: 'Assistant advisory mode is enabled for this scope.'
    });
    expect(harness.config.enabled).toBe(true);
    await harness.run('/assistant off');
    expect(harness.config.enabled).toBe(false);
  });

  it('handles mentions only when config is enabled and the bot is mentioned', async () => {
    const model = fakeModel({ kind: 'answer', text: 'assistant answer' });
    const disabled = createAssistantHooks(assistantRuntime({ enabled: false }), { model });

    await expect(disabled.onMessage?.(messageEvent({
      body: '@bot what can you do?',
      mentionedWids: ['bot@mock']
    }))).resolves.toBeUndefined();

    const enabled = createAssistantHooks(assistantRuntime({ enabled: true }), { model });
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
      text: 'assistant answer'
    }));
  });

  it('answers capability questions from disabled plugin state', async () => {
    const harness = assistantHarness({
      catalogEnabled: {
        'official.nl-assistant': true,
        'official.moderation-basic': false,
        'official.insights': true
      },
      catalogConfigs: {
        'official.moderation-basic': { enabled: false },
        'official.insights': { enabled: true }
      },
      config: { enabled: true }
    });

    const result = await harness.run('/assistant ask can you stop invite links?');

    expect(result.text).toContain('official.moderation-basic is disabled for this scope');
    expect(result.text).toContain('enabled=false');
  });

  it('uses an injectable deterministic fake model for advisory answers', async () => {
    const model = fakeModel({ kind: 'answer', text: 'Use observe, then assist, then manage.' });
    const harness = assistantHarness({ model, config: { enabled: true } });

    const result = await harness.run('/assistant ask how should we handle spam in this group?');

    expect(result.text).toBe('Use observe, then assist, then manage.');
    expect(model.decide).toHaveBeenCalledWith(expect.objectContaining({
      question: 'how should we handle spam in this group?',
      context: expect.objectContaining({
        scope: expect.objectContaining({ scopeId: 'scope-1' })
      })
    }));
  });

  it('does not meter deterministic provider requests', async () => {
    const quotaStore = { reserve: vi.fn() } satisfies AssistantQuotaStore;
    const model = fakeModel({ kind: 'answer', text: 'deterministic answer' });
    const harness = assistantHarness({ model, quotaStore, config: { enabled: true } });

    await expect(harness.run('/assistant ask how should we handle spam?')).resolves.toMatchObject({
      text: 'deterministic answer'
    });
    expect(quotaStore.reserve).not.toHaveBeenCalled();
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('enforces non-deterministic account daily limits before calling the model', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'answer', text: 'openai answer' });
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

    await expect(harness.run('/assistant ask how should we handle spam?')).resolves.toMatchObject({
      text: 'openai answer'
    });
    const blocked = await harness.run('/assistant ask how should we handle spam today?');

    expect(blocked.text).toContain('Assistant request quota reached.');
    expect(blocked.text).toContain('Account daily');
    expect(model.decide).toHaveBeenCalledTimes(1);
    expect(blocked.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.blocked'
    }));
  });

  it('enforces non-deterministic account monthly limits before calling the model', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'answer', text: 'openai answer' });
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

    await harness.run('/assistant ask how should we handle spam?');
    const blocked = await harness.run('/assistant ask what about invite links?');

    expect(blocked.text).toContain('Account monthly');
    expect(blocked.text).toContain('2026-07-01');
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('shares quota across account identity aliases', async () => {
    const quotaStore = new MemoryAssistantQuotaStore((wid) =>
      wid === 'admin@c.us' || wid === 'alias@lid' ? 'identity-1' : wid
    );
    const model = fakeModel({ kind: 'answer', text: 'openai answer' });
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

    await harness.run('/assistant ask how should we handle spam?', { actorWid: 'admin@c.us' });
    const blocked = await harness.run('/assistant ask how should we handle spam?', { actorWid: 'alias@lid' });

    expect(blocked.text).toContain('Assistant request quota reached.');
    expect(model.decide).toHaveBeenCalledTimes(1);
  });

  it('/assistant ask uses actor-aware config', async () => {
    const model = fakeModel({ kind: 'answer', text: 'openai answer' });
    const configFor = vi.fn(async (_scopeId: string, actorWid?: string) =>
      actorWid === 'actor@c.us'
        ? openAiConfig({ quota: { accountDailyLimit: 0, accountMonthlyLimit: 500, scopeDailyLimit: null } })
        : { enabled: true }
    );
    const harness = assistantHarness({
      model,
      quotaStore: new MemoryAssistantQuotaStore(),
      configFor
    });

    const result = await harness.run('/assistant ask how should we handle spam?', { actorWid: 'actor@c.us' });

    expect(configFor).toHaveBeenCalledWith('scope-1', 'actor@c.us');
    expect(result.text).toContain('Assistant request quota reached.');
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('enforces quota for mention-triggered assistant requests', async () => {
    const model = fakeModel({ kind: 'answer', text: 'assistant answer' });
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
      text: expect.stringContaining('Assistant request quota reached.')
    }));
    expect(model.decide).not.toHaveBeenCalled();
  });

  it('records audit-mode over-limit observations without blocking', async () => {
    const quotaStore = new MemoryAssistantQuotaStore();
    const model = fakeModel({ kind: 'answer', text: 'openai answer' });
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

    const result = await harness.run('/assistant ask how should we handle spam?');

    expect(result.text).toBe('openai answer');
    expect(model.decide).toHaveBeenCalledTimes(1);
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.recorded'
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
      scopeId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: ['quota'],
      removedKeys: 0
    });
    const unsetIdentityConfig = vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      scopeId: 'scope-1',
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
    expect(configureIdentity).toHaveBeenCalledWith('scope-1', 'target@c.us', {
      quota: {
        enabled: true,
        mode: 'enforce',
        accountDailyLimit: 20,
        accountMonthlyLimit: 500,
        scopeDailyLimit: 200
      }
    }, 'admin@c.us');
    expect(updated.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.config.changed'
    }));

    const cleared = await harness.run('/assistant quota target@c.us clear');
    expect(unsetIdentityConfig).toHaveBeenCalledWith('scope-1', 'target@c.us', 'quota', 'admin@c.us');
    expect(cleared.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.quota.config.changed'
    }));
  });

  it('forces proposal confirmation and does not execute proposed commands', async () => {
    const harness = assistantHarness({
      config: { enabled: true, requireConfirmation: true },
      model: fakeModel({
        kind: 'proposal',
        summary: 'Turn on assistant status checks.',
        proposedCommands: ['/assistant status'],
        requiresConfirmation: false
      })
    });

    const result = await harness.run('/assistant ask suggest a safe moderation setup');

    expect(result.text).toContain('Requires explicit confirmation');
    expect(result.pluginActions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'assistant.interaction'
    })]);
    expect(result.pluginActions).not.toContainEqual(expect.objectContaining({ type: 'group.lockMessages' }));
  });

  it('covers refusal and clarification paths', async () => {
    const harness = assistantHarness({ config: { enabled: true } });

    await expect(harness.run('/assistant ask mass message everyone')).resolves.toMatchObject({
      text: expect.stringContaining('I cannot help')
    });
    await expect(harness.run('/assistant ask ok')).resolves.toMatchObject({
      text: 'What group-management question should I answer?'
    });
  });

  it('does not turn dangerous model output into direct plugin actions', async () => {
    const harness = assistantHarness({
      config: { enabled: true },
      model: fakeModel({
        kind: 'proposal',
        summary: 'Lock the group.',
        proposedCommands: ['/mod lock 60'],
        requiresConfirmation: true
      })
    });

    const result = await harness.run('/assistant ask lock the group');

    expect(result.text).toContain('No concrete commands are available');
    expect(result.pluginActions).toEqual([expect.objectContaining({ type: 'audit.record' })]);
  });

  it('builds an OpenAI assistant model from scoped config', () => {
    const previousKey = process.env.OPENAI_API_KEY;
    const previousModel = process.env.OPENAI_ASSISTANT_MODEL;
    process.env.OPENAI_API_KEY = 'test-key';
    process.env.OPENAI_ASSISTANT_MODEL = 'gpt-custom';
    try {
      const model = createAssistantModel(parseAssistantConfig({
        model: {
          provider: 'openai'
        }
      }));

      expect(model).toBeInstanceOf(OpenAiAssistantModel);
      expect((model as OpenAiAssistantModel).model).toBe('gpt-custom');
    } finally {
      restoreEnv('OPENAI_API_KEY', previousKey);
      restoreEnv('OPENAI_ASSISTANT_MODEL', previousModel);
    }
  });

  it('sends structured context to the OpenAI Responses API and parses structured output', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const model = new OpenAiAssistantModel({
      apiKey: 'test-key',
      model: DEFAULT_OPENAI_ASSISTANT_MODEL,
      reasoningEffort: 'high',
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        request = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify({
          output_text: JSON.stringify({
            kind: 'proposal',
            text: null,
            question: null,
            summary: 'Use audit mode first.',
            proposedCommands: ['/mod set linkPolicy audit'],
            requiresConfirmation: true,
            reason: null
          })
        }), { status: 200 });
      }) as typeof fetch
    });

    const decision = await model.decide({
      question: 'how should we handle spam?',
      context: assistantContextForModel()
    });

    expect(decision).toEqual({
      kind: 'proposal',
      summary: 'Use audit mode first.',
      proposedCommands: ['/mod set linkPolicy audit'],
      requiresConfirmation: true
    });
    expect(request?.url).toBe('https://api.openai.com/v1/responses');
    expect(request?.init.headers).toMatchObject({
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json'
    });
    const body = JSON.parse(String(request?.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: DEFAULT_OPENAI_ASSISTANT_MODEL,
      reasoning: { effort: 'high' }
    });
    expect(body.text).toMatchObject({
      format: {
        type: 'json_schema',
        name: 'assistant_decision',
        strict: true
      }
    });
  });

  it('fails fast when OpenAI provider is selected without an API key', () => {
    expect(() => new OpenAiAssistantModel({ apiKey: '' })).toThrow('OpenAI assistant model requires an API key.');
  });
});

function assistantHarness(input: {
  config?: Record<string, unknown> | undefined;
  catalogEnabled?: Record<string, boolean> | undefined;
  catalogConfigs?: Record<string, Record<string, unknown>> | undefined;
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  configFor?: ((scopeId: string, actorWid?: string | undefined) => Promise<Record<string, unknown>>) | undefined;
  configureIdentity?: ReturnType<typeof vi.fn> | undefined;
  unsetIdentityConfig?: ReturnType<typeof vi.fn> | undefined;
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
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), assistantManifest.messageNamespace, assistantManifest.defaultMessages);
  const router = new CommandRouter(guard as never, undefined, false, i18n);
  const dataStore = new MemoryPluginDataStore();
  const ephemeralStore = new MemoryPluginEphemeralStore(assistantManifest.pluginId);
  let config = { ...(input.config ?? {}) };
  const catalogEnabled: Record<string, boolean> = {
    'official.nl-assistant': true,
    'official.moderation-basic': true,
    'official.insights': true,
    ...(input.catalogEnabled ?? {})
  };
  const catalogConfigs: Record<string, Record<string, unknown>> = {
    'official.nl-assistant': config,
    'official.moderation-basic': { enabled: true, dryRun: true },
    'official.insights': { enabled: true },
    ...(input.catalogConfigs ?? {})
  };

  registerAssistantCommands({
    router,
    permissions: {} as never,
    config: {} as never,
    flowEngine: {} as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    pluginId: assistantManifest.pluginId,
    manifest: assistantManifest,
    dataStore,
    ephemeralStore,
    configFor: input.configFor ?? (async () => config),
    enabledFor: async () => true,
    setConfig: async (_scopeId, patch) => {
      config = deepMerge(config, patch);
      catalogConfigs['official.nl-assistant'] = config;
    },
    configureIdentity: input.configureIdentity ?? vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      scopeId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: ['quota'],
      removedKeys: 0
    }),
    unsetIdentityConfig: input.unsetIdentityConfig ?? vi.fn().mockResolvedValue({
      kind: 'updated',
      pluginId: assistantManifest.pluginId,
      scopeId: 'scope-1',
      identityId: 'identity-1',
      updatedKeys: [],
      removedKeys: 1,
      removedKey: 'quota'
    }),
    catalog: {
      listManifests: () => [assistantManifest, moderationManifest, insightsManifest],
      enabledFor: async (pluginId) => catalogEnabled[pluginId] ?? false,
      configFor: async (pluginId) => catalogConfigs[pluginId] ?? {}
    },
    botCapabilitiesFor: async () => capabilities(),
    explainPermission: async () => ({
      allowed: true,
      reasons: ['Allowed to perform plugin.configure.']
    }),
    enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
  }, { model: input.model, quotaStore: input.quotaStore });

  return {
    router,
    get config() {
      return config;
    },
    async run(body: string, options: { actorWid?: string | undefined; mentionedWids?: string[] | undefined } = {}) {
      const actorWid = options.actorWid ?? 'admin@c.us';
      const message = normalizedMessage({
        body,
        senderWid: actorWid,
        authorWid: actorWid,
        mentionedWids: options.mentionedWids ?? []
      });
      const command = parseCommand(body, message.mentionedWids);
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter('bot@mock', [], [], {}, {}, {}, capabilities()),
        actor: { wid: actorWid, aliases: [actorWid], fromMe: false }
      });
    }
  };
}

function assistantRuntime(config: Record<string, unknown>) {
  return {
    ...runtimeContext({
      pluginId: assistantManifest.pluginId,
      manifest: assistantManifest,
      config
    }),
    catalog: {
      listManifests: () => [assistantManifest, moderationManifest, insightsManifest],
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockImplementation(async (pluginId: string) => {
        if (pluginId === assistantManifest.pluginId) {
          return config;
        }
        return { enabled: true };
      })
    },
    botCapabilitiesFor: vi.fn().mockResolvedValue(capabilities()),
    explainPermission: vi.fn().mockResolvedValue({
      allowed: true,
      reasons: ['Allowed to perform plugin.configure.']
    })
  };
}

function messageEvent(overrides: { body: string; mentionedWids: string[] }) {
  return {
    pluginId: assistantManifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE' as const,
    receivedAt: new Date('2026-06-12T12:00:00Z'),
    message: normalizedMessage({
      body: overrides.body,
      mentionedWids: overrides.mentionedWids
    }),
    actorWid: 'admin@c.us',
    isCommandLike: false,
    botWid: 'bot@mock'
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

  constructor(private readonly identityForWid: (wid: string) => string = (wid) => wid) {}

  async reserve(input: AssistantQuotaReservationInput): Promise<AssistantQuotaReservation> {
    const identityId = this.identityForWid(input.actorWid);
    const dimensions = assistantQuotaDimensions(input.scopeId, input.quota, input.now);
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
      dimension.scopeId ?? 'global',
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

function fakeModel(decision: unknown): AssistantModel {
  return {
    decide: vi.fn().mockResolvedValue(decision)
  };
}

function assistantContextForModel() {
  return {
    scope: {
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE' as const
    },
    caller: {
      actorWid: 'admin@c.us',
      permission: {
        allowed: true,
        reasons: ['Allowed to perform plugin.configure.']
      }
    },
    assistant: {
      config: {
        enabled: true,
        respondToMentions: true,
        advisoryOnly: true,
        requireConfirmation: true,
        allowCommandExecution: false
      },
      model: parseAssistantConfig({}).model
    },
    botCapabilities: capabilities(),
    plugins: [],
    commands: [{
      usage: '/mod set',
      pluginId: 'official.moderation-basic',
      permission: 'plugin.configure',
      dangerous: false,
      mutation: 'durable' as const,
      requiredBotCapabilities: []
    }]
  };
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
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
