import { z } from 'zod';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { commandText, groupPluginCommand, parseBoolean, parseUserReference, requireOfficialCommandRuntime, requireScopeId } from '../shared';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import {
  assistantQuotaConfigSchema,
  ASSISTANT_MODEL_PROVIDERS,
  buildAssistantContext,
  commandInventoryForAssistant,
  createCoreAssistantTools,
  parseAssistantConfig,
  StaticAssistantToolRegistry,
  type AssistantConfig,
  type AssistantModel,
  type AssistantQuotaConfig,
  type AssistantQuotaStore,
  type AssistantToolContext
} from '../../../platform/nlAssistant';
import {
  registerAssistantToolApprovalPromptHandler,
  type PendingAssistantToolExecution
} from './execution';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import { askAssistant } from './service';

const pluginId = 'official.nl-assistant';

export interface AssistantCommandOptions {
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: (() => Date) | undefined;
}

export function registerAssistantCommands(
  context: PluginCommandContext,
  options: AssistantCommandOptions = {}
): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;
  registerAssistantToolApprovalPromptHandler({
    flowEngine: context.flowEngine,
    ephemeralStore: runtime.ephemeralStore,
    toolRegistry: () => new StaticAssistantToolRegistry([
      ...createCoreAssistantTools(),
      ...(context.assistantTools ?? [])
    ]),
    createToolContext: (pending) => toolContextFromPending(context, runtime, pending),
    ...(context.executeAssistantToolPluginActions
      ? {
          executePluginActions: async ({ tool, pending, actions, signal }) =>
            context.executeAssistantToolPluginActions?.({
              tool,
              scopeId: pending.scopeId,
              ...(pending.groupId ? { groupId: pending.groupId } : {}),
              ...(pending.groupWid ? { groupWid: pending.groupWid } : {}),
              ...(pending.managementMode ? { managementMode: pending.managementMode } : {}),
              sourceMessage: pending.message,
              actions,
              ...(signal ? { signal } : {})
            })
        }
      : {})
  });

  router.register('assistant', 'status', groupPluginCommand(pluginId, {
    mutation: 'none',
    auditAction: 'assistant.status'
  }), async (ctx) => {
    const config = parseAssistantConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.nl-assistant.status', statusPlaceholders(config))
    };
  });

  router.register('assistant', 'on', groupPluginCommand(pluginId, {
    auditAction: 'assistant.enabled'
  }), async (ctx) => {
    await runtime.setConfig(requireScopeId(ctx), { enabled: true });
    return { handled: true, text: ctx.t('official.nl-assistant.enabled') };
  });

  router.register('assistant', 'off', groupPluginCommand(pluginId, {
    auditAction: 'assistant.disabled'
  }), async (ctx) => {
    await runtime.setConfig(requireScopeId(ctx), { enabled: false });
    return { handled: true, text: ctx.t('official.nl-assistant.disabled') };
  });

  router.register('assistant', 'config', groupPluginCommand(pluginId, {
    auditAction: 'assistant.config'
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    if (ctx.command.args.length === 0) {
      const config = parseAssistantConfig(await runtime.configFor(scopeId));
      return { handled: true, text: formatAssistantConfig(config) };
    }
    const current = parseAssistantConfig(await runtime.configFor(scopeId));
    const patch = configPatch(ctx.command.args, current);
    if (!patch) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageConfig') };
    }
    await runtime.setConfig(scopeId, patch);
    return { handled: true, text: ctx.t('official.nl-assistant.updated') };
  });

  router.register('assistant', 'quota', groupPluginCommand(pluginId, {
    auditAction: 'assistant.quota'
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const target = parseUserReference(ctx);
    if (!target.userWid) {
      const config = parseAssistantConfig(await runtime.configFor(scopeId, ctx.message.senderWid));
      return { handled: true, text: formatAssistantQuota(config.quota) };
    }

    const args = ctx.command.args.slice(target.consumedArgs);
    if (args.length === 0) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageQuota') };
    }

    if (args.length === 1 && args[0] === 'clear') {
      if (!runtime.unsetIdentityConfig) {
        throw new Error('Official plugin identity config mutation is unavailable.');
      }
      const result = await runtime.unsetIdentityConfig(scopeId, target.userWid, 'quota', ctx.message.senderWid);
      if (result.kind === 'invalid-config') {
        return { handled: true, text: ctx.t('official.nl-assistant.invalidQuotaConfig', { reason: result.reason }) };
      }
      const changed = result.kind === 'updated';
      return {
        handled: true,
        text: changed
          ? ctx.t('official.nl-assistant.quotaCleared')
          : ctx.t('official.nl-assistant.quotaNoOverride'),
        pluginActions: changed ? [quotaConfigAudit('clear', target.userWid)] : []
      };
    }

    if (!runtime.configureIdentity) {
      throw new Error('Official plugin identity config mutation is unavailable.');
    }
    const current = parseAssistantConfig(await runtime.configFor(scopeId, target.userWid));
    const quota = quotaPatch(args, current.quota);
    if (!quota) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageQuota') };
    }
    const result = await runtime.configureIdentity(scopeId, target.userWid, { quota }, ctx.message.senderWid);
    if (result.kind === 'invalid-config') {
      return { handled: true, text: ctx.t('official.nl-assistant.invalidQuotaConfig', { reason: result.reason }) };
    }
    return {
      handled: true,
      text: ctx.t('official.nl-assistant.quotaUpdated'),
      pluginActions: [quotaConfigAudit('set', target.userWid, quota)]
    };
  });

  router.register('assistant', 'ask', groupPluginCommand(pluginId, {
    mutation: 'none',
    auditAction: 'assistant.ask'
  }), async (ctx) => {
    const question = commandText(ctx);
    if (!question) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageAsk') };
    }
    const scopeId = requireScopeId(ctx);
    const config = parseAssistantConfig(await runtime.configFor(scopeId, ctx.message.senderWid));
    if (question.length > config.maxQuestionLength) {
      return {
        handled: true,
        text: ctx.t('official.nl-assistant.questionTooLong', {
          limit: String(config.maxQuestionLength)
        })
      };
    }

    const result = await askAssistant({
      message: ctx.message,
      actor: ctx.actor ?? {
        wid: ctx.message.senderWid,
        aliases: [ctx.message.senderWid],
        fromMe: ctx.message.fromMe
      },
      scopeId,
      ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
      ...(ctx.groupWid ? { groupWid: ctx.groupWid } : {}),
      ...(ctx.managementMode ? { managementMode: ctx.managementMode } : {}),
      config,
      plane: 'managed_group',
      source: 'command',
      question,
      runtime: {
        config: context.config,
        flowEngine: context.flowEngine,
        ephemeralStore: runtime.ephemeralStore,
        ...(runtime.mediaStore ? { mediaStore: runtime.mediaStore } : {}),
        ...(context.executeCommand ? { executeCommand: context.executeCommand } : {}),
        commandInventory: () => context.commandInventory?.() ?? context.router.listCommands(),
        ...(context.catalog ? { catalog: context.catalog } : {}),
        ...(context.botCapabilitiesFor ? { botCapabilitiesFor: context.botCapabilitiesFor } : {}),
        ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
        ...(context.assistantPlatformContext ? { assistantPlatformContext: context.assistantPlatformContext } : {}),
        ...(context.assistantTools ? { assistantTools: context.assistantTools } : {}),
        ...(context.assistantRunRegistry ? { runRegistry: context.assistantRunRegistry } : {}),
        ...(context.resolveAssistantQuoteThread ? { resolveQuoteThread: context.resolveAssistantQuoteThread } : {}),
        ...(context.rememberAssistantQuoteThreadMessage ? { rememberQuoteThreadMessage: context.rememberAssistantQuoteThreadMessage } : {}),
        ...(runtime.sendAssistantStatusText ? { sendStatusText: runtime.sendAssistantStatusText } : {}),
        resolveLocale: (localeInput) => context.i18n.resolveLocale(localeInput),
        translateResolvedLocale: (locale) => context.i18n.translator(locale.locale, locale.languagePackScopes)
      },
      model: options.model,
      quotaStore: options.quotaStore,
      now: options.now?.()
    });

    return {
      handled: true,
      text: result.text,
      response: { kind: 'text', text: result.text, quotedMessageId: ctx.message.id },
      pluginActions: result.pluginActions
    };
  });

  router.register('assistant', 'platform', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    pluginId,
    requiredAccessPlane: 'bot_admin',
    permission: 'ops.read',
    mutation: 'none',
    auditAction: 'assistant.platform',
    assistant: {
      summary: 'Ask platform-admin operations questions using curated platform context.',
      intentTags: ['assistant', 'platform', 'ops'],
      executable: false,
      requiresConfirmation: false
    },
    help: {
      familyKey: 'official.nl-assistant.help.family',
      descriptionKey: 'official.nl-assistant.help.command',
      usage: '/assistant platform <question>'
    }
  }, async (ctx) => {
    const question = commandText(ctx);
    if (!question) {
      return { handled: true, text: ctx.t('official.nl-assistant.usagePlatform') };
    }
    const scopeId = requireScopeId(ctx);
    const config = parseAssistantConfig(await runtime.configFor(scopeId, ctx.message.senderWid));
    if (question.length > config.maxQuestionLength) {
      return {
        handled: true,
        text: ctx.t('official.nl-assistant.questionTooLong', {
          limit: String(config.maxQuestionLength)
        })
      };
    }

    const result = await askAssistant({
      message: ctx.message,
      actor: ctx.actor ?? {
        wid: ctx.message.senderWid,
        aliases: [ctx.message.senderWid],
        fromMe: ctx.message.fromMe
      },
      scopeId,
      ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
      ...(ctx.groupWid ? { groupWid: ctx.groupWid } : {}),
      ...(ctx.managementMode ? { managementMode: ctx.managementMode } : {}),
      config,
      plane: 'platform_admin',
      source: 'command',
      question,
      runtime: {
        config: context.config,
        flowEngine: context.flowEngine,
        ephemeralStore: runtime.ephemeralStore,
        ...(runtime.mediaStore ? { mediaStore: runtime.mediaStore } : {}),
        ...(context.executeCommand ? { executeCommand: context.executeCommand } : {}),
        commandInventory: () => context.commandInventory?.() ?? context.router.listCommands(),
        ...(context.catalog ? { catalog: context.catalog } : {}),
        ...(context.botCapabilitiesFor ? { botCapabilitiesFor: context.botCapabilitiesFor } : {}),
        ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
        ...(context.assistantPlatformContext ? { assistantPlatformContext: context.assistantPlatformContext } : {}),
        ...(context.assistantTools ? { assistantTools: context.assistantTools } : {}),
        ...(context.assistantRunRegistry ? { runRegistry: context.assistantRunRegistry } : {}),
        ...(context.resolveAssistantQuoteThread ? { resolveQuoteThread: context.resolveAssistantQuoteThread } : {}),
        ...(context.rememberAssistantQuoteThreadMessage ? { rememberQuoteThreadMessage: context.rememberAssistantQuoteThreadMessage } : {}),
        ...(runtime.sendAssistantStatusText ? { sendStatusText: runtime.sendAssistantStatusText } : {}),
        resolveLocale: (localeInput) => context.i18n.resolveLocale(localeInput),
        translateResolvedLocale: (locale) => context.i18n.translator(locale.locale, locale.languagePackScopes)
      },
      model: options.model,
      quotaStore: options.quotaStore,
      now: options.now?.()
    });

    return {
      handled: true,
      text: result.text,
      response: { kind: 'text', text: result.text, quotedMessageId: ctx.message.id },
      pluginActions: result.pluginActions
    };
  });
}

function statusPlaceholders(config: AssistantConfig): Record<string, string> {
  return {
    enabled: String(config.enabled),
    respondToMentions: String(config.respondToMentions),
    requireConfirmation: String(config.requireConfirmation),
    allowCommandExecution: String(config.allowCommandExecution),
    provider: config.model.provider,
    endpoint: config.model.endpoint || 'provider default'
  };
}

async function toolContextFromPending(
  context: PluginCommandContext,
  runtime: ReturnType<typeof requireOfficialCommandRuntime>,
  pending: PendingAssistantToolExecution
): Promise<AssistantToolContext> {
  const config = parseAssistantConfig(await runtime.configFor(pending.scopeId, pending.actorWid));
  const permissionAction = pending.plane === 'platform_admin' ? 'ops.read' : 'plugin.configure';
  const permission = await context.explainPermission?.({
    actorWid: pending.actorWid,
    action: permissionAction,
    scopeId: pending.scopeId,
    ...(pending.plane === 'managed_group' ? { pluginId } : {}),
    ...(pending.groupId ? { groupId: pending.groupId } : {})
  }) ?? {
    allowed: true,
    reasons: [`Command authorization succeeded for ${permissionAction}.`]
  };
  const groupWid = pending.groupWid ?? (pending.plane === 'managed_group' ? pending.message.chatId : undefined);
  const botCapabilities = pending.plane === 'managed_group' && groupWid && context.botCapabilitiesFor
    ? await context.botCapabilitiesFor(groupWid).catch(() => undefined)
    : undefined;
  const commandInventory = await commandInventoryForAssistant({
    commands: context.commandInventory?.() ?? context.router.listCommands(),
    plane: pending.plane,
    actorWid: pending.actorWid,
    scopeId: pending.scopeId,
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(pending.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(context.catalog ? { catalog: context.catalog } : {}),
    botCapabilities,
    ...(context.explainPermission ? { explainPermission: context.explainPermission } : {})
  });
  const registry = new StaticAssistantToolRegistry([
    ...createCoreAssistantTools(),
    ...(context.assistantTools ?? [])
  ]);
  const responseLocale = await context.i18n.resolveLocale({
    message: pending.message,
    actor: {
      wid: pending.actorWid,
      aliases: pending.actorAliases,
      fromMe: false
    },
    scopeId: pending.scopeId
  }).catch(() => undefined);
  const translate = responseLocale
    ? context.i18n.translator(responseLocale.locale, responseLocale.languagePackScopes)
    : undefined;
  const assistantContext = await buildAssistantContext({
    plane: pending.plane,
    scopeId: pending.scopeId,
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(pending.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    ...(pending.managementMode ? { managementMode: pending.managementMode } : {}),
    actorWid: pending.actorWid,
    assistantConfig: config,
    permission,
    ...(context.catalog ? { catalog: context.catalog } : {}),
    botCapabilities,
    commandInventory,
    message: pending.message,
    ...(responseLocale ? { responseLocale } : {}),
    tools: registry.list().map((tool) => tool.descriptor),
    ...(pending.plane === 'platform_admin' && context.assistantPlatformContext
      ? { platform: await context.assistantPlatformContext() }
      : {}),
    summarizePluginConfig: summarizeOfficialPluginConfig
  });

  return {
    appConfig: context.config,
    assistantConfig: config,
    plane: pending.plane,
    source: pending.source,
    message: pending.message,
    actor: {
      wid: pending.actorWid,
      aliases: pending.actorAliases,
      fromMe: false
    },
    scopeId: pending.scopeId,
    ...(pending.groupId ? { groupId: pending.groupId } : {}),
    ...(groupWid ? { groupWid } : {}),
    ...(pending.managementMode ? { managementMode: pending.managementMode } : {}),
    context: assistantContext,
    ...(translate ? { translate } : {}),
    ...(context.catalog ? { catalog: context.catalog } : {}),
    commandInventory: context.commandInventory,
    ...(botCapabilities ? { botCapabilities } : {}),
    ...(runtime.mediaStore ? { mediaStore: runtime.mediaStore } : {}),
    flowEngine: context.flowEngine,
    ephemeralStore: runtime.ephemeralStore,
    ...(context.executeCommand ? { executeCommand: context.executeCommand } : {}),
    ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
    ...(context.assistantPlatformContext ? { assistantPlatformContext: context.assistantPlatformContext } : {})
  };
}

function formatAssistantConfig(config: AssistantConfig): string {
  return [
    `enabled=${config.enabled}`,
    `respondToMentions=${config.respondToMentions}`,
    `requireConfirmation=${config.requireConfirmation}`,
    `allowCommandExecution=${config.allowCommandExecution}`,
    `model.provider=${config.model.provider}`,
    `model.reasoningEffort=${config.model.reasoningEffort}`,
    `model.endpoint=${config.model.endpoint || 'provider default'}`,
    `acknowledgement.enabled=${config.acknowledgement.enabled}`,
    `acknowledgement.text=${config.acknowledgement.text || 'localized default'}`,
    `failure.text=${config.failure.text || 'localized default'}`,
    `maxQuestionLength=${config.maxQuestionLength}`,
    `quota.enabled=${config.quota.enabled}`,
    `quota.mode=${config.quota.mode}`,
    `quota.accountDailyLimit=${config.quota.accountDailyLimit}`,
    `quota.accountMonthlyLimit=${config.quota.accountMonthlyLimit}`,
    `quota.scopeDailyLimit=${config.quota.scopeDailyLimit ?? 'disabled'}`,
    `audit.storeQuestionText=${config.audit.storeQuestionText}`
  ].join('\n');
}

function configPatch(args: string[], current: AssistantConfig): Record<string, unknown> | undefined {
  const patch: Record<string, unknown> = {};
  let modelPatch: Record<string, unknown> | undefined;
  let acknowledgementPatch: Record<string, unknown> | undefined;
  let failurePatch: Record<string, unknown> | undefined;
  let auditPatch: Record<string, unknown> | undefined;
  let quotaConfigPatch: Record<string, unknown> | undefined;

  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      return undefined;
    }
    const key = arg.slice(0, separator);
    const value = arg.slice(separator + 1);
    switch (key) {
      case 'enabled':
      case 'respondToMentions':
      case 'requireConfirmation':
      case 'allowCommandExecution': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch[key] = parsed;
        break;
      }
      case 'model.provider':
        if (!ASSISTANT_MODEL_PROVIDERS.includes(value as typeof ASSISTANT_MODEL_PROVIDERS[number])) {
          return undefined;
        }
        modelPatch = { ...(modelPatch ?? {}), provider: value };
        break;
      case 'model.reasoningEffort':
        if (!['minimal', 'low', 'medium', 'high'].includes(value)) {
          return undefined;
        }
        modelPatch = { ...(modelPatch ?? {}), reasoningEffort: value };
        break;
      case 'model.endpoint':
        modelPatch = { ...(modelPatch ?? {}), endpoint: value };
        break;
      case 'acknowledgement.enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        acknowledgementPatch = { ...(acknowledgementPatch ?? {}), enabled: parsed };
        break;
      }
      case 'acknowledgement.text':
        acknowledgementPatch = { ...(acknowledgementPatch ?? {}), text: value };
        break;
      case 'failure.text':
        failurePatch = { ...(failurePatch ?? {}), text: value };
        break;
      case 'maxQuestionLength': {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          return undefined;
        }
        patch.maxQuestionLength = parsed;
        break;
      }
      case 'quota.enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), enabled: parsed };
        break;
      }
      case 'quota.mode':
        if (!['enforce', 'audit'].includes(value)) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), mode: value };
        break;
      case 'quota.accountDailyLimit': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), accountDailyLimit: parsed };
        break;
      }
      case 'quota.accountMonthlyLimit': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), accountMonthlyLimit: parsed };
        break;
      }
      case 'quota.scopeDailyLimit': {
        const parsed = value === 'none' || value === 'disabled'
          ? null
          : parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        quotaConfigPatch = { ...(quotaConfigPatch ?? {}), scopeDailyLimit: parsed };
        break;
      }
      case 'audit.storeQuestionText': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        auditPatch = { ...(auditPatch ?? {}), storeQuestionText: parsed };
        break;
      }
      default:
        return undefined;
    }
  }

  if (modelPatch) {
    patch.model = { ...current.model, ...modelPatch };
  }
  if (acknowledgementPatch) {
    patch.acknowledgement = { ...current.acknowledgement, ...acknowledgementPatch };
  }
  if (failurePatch) {
    patch.failure = { ...current.failure, ...failurePatch };
  }
  if (auditPatch) {
    patch.audit = { ...current.audit, ...auditPatch };
  }
  if (quotaConfigPatch) {
    patch.quota = assistantQuotaConfigSchema.parse({ ...current.quota, ...quotaConfigPatch });
  }
  return patch;
}

const quotaCommandPatchSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(['enforce', 'audit']).optional(),
  accountDailyLimit: z.number().int().min(0).max(1_000_000).optional(),
  accountMonthlyLimit: z.number().int().min(0).max(10_000_000).optional(),
  scopeDailyLimit: z.number().int().min(0).max(1_000_000).nullable().optional()
}).strict().refine((value) => Object.keys(value).length > 0);

function quotaPatch(args: string[], current: AssistantQuotaConfig): AssistantQuotaConfig | undefined {
  const patch: Record<string, unknown> = {};
  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      return undefined;
    }
    const key = arg.slice(0, separator);
    const value = arg.slice(separator + 1);
    switch (key) {
      case 'enabled': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.enabled = parsed;
        break;
      }
      case 'mode':
        patch.mode = value;
        break;
      case 'daily':
      case 'accountDaily': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.accountDailyLimit = parsed;
        break;
      }
      case 'monthly':
      case 'accountMonthly': {
        const parsed = parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.accountMonthlyLimit = parsed;
        break;
      }
      case 'scopeDaily': {
        const parsed = value === 'none' || value === 'disabled'
          ? null
          : parseNonNegativeInteger(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch.scopeDailyLimit = parsed;
        break;
      }
      default:
        return undefined;
    }
  }

  const parsed = quotaCommandPatchSchema.safeParse(patch);
  if (!parsed.success) {
    return undefined;
  }
  return assistantQuotaConfigSchema.parse({ ...current, ...parsed.data });
}

function parseNonNegativeInteger(input: string): number | undefined {
  const value = Number(input);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function formatAssistantQuota(quota: AssistantQuotaConfig): string {
  return [
    `quota.enabled=${quota.enabled}`,
    `quota.mode=${quota.mode}`,
    `quota.accountDailyLimit=${quota.accountDailyLimit}`,
    `quota.accountMonthlyLimit=${quota.accountMonthlyLimit}`,
    `quota.scopeDailyLimit=${quota.scopeDailyLimit ?? 'disabled'}`
  ].join('\n');
}

function quotaConfigAudit(operation: 'set' | 'clear', targetWid: string, quota?: AssistantQuotaConfig | undefined): PluginAction {
  return {
    type: 'audit.record',
    action: 'assistant.quota.config.changed',
    targetJson: {
      pluginId,
      targetWid
    },
    metadataJson: {
      operation,
      ...(quota ? { quota } : {})
    }
  };
}
