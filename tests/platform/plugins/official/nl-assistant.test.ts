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
import type { AssistantModel } from '../../../../src/platform/plugins/official/nl-assistant/model';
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
        name: 'deterministic-local'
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
});

function assistantHarness(input: {
  config?: Record<string, unknown> | undefined;
  catalogEnabled?: Record<string, boolean> | undefined;
  catalogConfigs?: Record<string, Record<string, unknown>> | undefined;
  model?: AssistantModel | undefined;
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
    configFor: async () => config,
    enabledFor: async () => true,
    setConfig: async (_scopeId, patch) => {
      config = deepMerge(config, patch);
      catalogConfigs['official.nl-assistant'] = config;
    },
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
  }, { model: input.model });

  return {
    router,
    get config() {
      return config;
    },
    async run(body: string) {
      const message = normalizedMessage({ body });
      const command = parseCommand(body, message.mentionedWids);
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter('bot@mock', [], [], {}, {}, {}, capabilities()),
        actor: { wid: 'admin@c.us', aliases: ['admin@c.us'], fromMe: false }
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

function fakeModel(decision: unknown): AssistantModel {
  return {
    decide: vi.fn().mockResolvedValue(decision)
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
