import { z } from 'zod';
import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { commandText, groupPluginCommand, parseBoolean, parseUserReference, requireOfficialCommandRuntime, requireScopeId } from '../shared';
import { runAssistant } from './assistant';
import { buildAssistantContext, commandInventoryFromRouter } from './context';
import { assistantQuotaConfigSchema, parseAssistantConfig, type AssistantConfig, type AssistantQuotaConfig } from './config';
import { createAssistantModelFromSettings, type AssistantModel } from './model';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import { checkAssistantQuota, type AssistantQuotaStore } from './quota';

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
        return { handled: true, text: `Invalid assistant quota config: ${result.reason}` };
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
      return { handled: true, text: `Invalid assistant quota config: ${result.reason}` };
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
      return { handled: true, text: `Question is too long. Limit=${config.maxQuestionLength} characters.` };
    }

    const result = await askAssistant({
      ctx,
      context,
      config,
      question,
      model: options.model,
      quotaStore: options.quotaStore,
      now: options.now
    });

    return {
      handled: true,
      text: result.text,
      pluginActions: result.pluginActions
    };
  });
}

async function askAssistant(input: {
  ctx: CommandContext;
  context: PluginCommandContext;
  config: AssistantConfig;
  question: string;
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: (() => Date) | undefined;
}) {
  const scopeId = requireScopeId(input.ctx);
  const permission = await input.context.explainPermission?.({
    actorWid: input.ctx.message.senderWid,
    action: 'plugin.configure',
    scopeId,
    pluginId,
    ...(input.ctx.groupId ? { groupId: input.ctx.groupId } : {})
  }) ?? {
    allowed: true,
    reasons: ['Command authorization succeeded for plugin.configure.']
  };
  const groupWid = input.ctx.groupWid ?? input.ctx.message.chatId;
  const botCapabilities = groupWid && input.context.botCapabilitiesFor
    ? await input.context.botCapabilitiesFor(groupWid).catch(() => undefined)
    : undefined;
  const assistantContext = await buildAssistantContext({
    scopeId,
    ...(input.ctx.groupId ? { groupId: input.ctx.groupId } : {}),
    groupWid,
    ...(input.ctx.managementMode ? { managementMode: input.ctx.managementMode } : {}),
    actorWid: input.ctx.message.senderWid,
    assistantConfig: input.config,
    permission,
    catalog: input.context.catalog,
    botCapabilities,
    commandInventory: commandInventoryFromRouter(input.context.router.listCommands())
  });
  const model = input.model ?? await createAssistantModelFromSettings(input.config, input.context.config);
  const quota = await checkAssistantQuota({
    config: input.config,
    actorWid: input.ctx.message.senderWid,
    scopeId,
    source: 'command',
    ...(input.quotaStore ? { store: input.quotaStore } : {}),
    now: input.now?.() ?? input.ctx.message.timestamp
  });
  if (quota.kind === 'blocked') {
    return {
      text: quota.text,
      pluginActions: quota.auditActions
    };
  }

  const result = await runAssistant({
    question: input.question,
    context: assistantContext,
    config: input.config,
    model
  });
  return {
    text: result.text,
    pluginActions: [
      ...(quota.kind === 'allowed' ? quota.auditActions : []),
      auditInteraction('command', result.decision.kind, input.question, input.config, result.decision.kind === 'proposal'
        ? result.decision.proposedCommands.length
        : 0)
    ]
  };
}

function statusPlaceholders(config: AssistantConfig): Record<string, string> {
  return {
    enabled: String(config.enabled),
    respondToMentions: String(config.respondToMentions),
    advisoryOnly: String(config.advisoryOnly),
    requireConfirmation: String(config.requireConfirmation),
    allowCommandExecution: String(config.allowCommandExecution),
    provider: config.model.provider,
    model: config.model.name
  };
}

function formatAssistantConfig(config: AssistantConfig): string {
  return [
    `enabled=${config.enabled}`,
    `respondToMentions=${config.respondToMentions}`,
    `advisoryOnly=${config.advisoryOnly}`,
    `requireConfirmation=${config.requireConfirmation}`,
    `allowCommandExecution=${config.allowCommandExecution}`,
    `model.provider=${config.model.provider}`,
    `model.name=${config.model.name}`,
    `model.reasoningEffort=${config.model.reasoningEffort}`,
    `model.credentialSetting=${config.model.credentialSetting}`,
    `model.endpoint=${config.model.endpoint}`,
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
      case 'advisoryOnly':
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
        modelPatch = { ...(modelPatch ?? {}), provider: value };
        break;
      case 'model.name':
        modelPatch = { ...(modelPatch ?? {}), name: value };
        break;
      case 'model.reasoningEffort':
        if (!['minimal', 'low', 'medium', 'high'].includes(value)) {
          return undefined;
        }
        modelPatch = { ...(modelPatch ?? {}), reasoningEffort: value };
        break;
      case 'model.credentialSetting':
        modelPatch = { ...(modelPatch ?? {}), credentialSetting: value };
        break;
      case 'model.endpoint':
        modelPatch = { ...(modelPatch ?? {}), endpoint: value };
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

function auditInteraction(
  source: 'command' | 'mention',
  decisionKind: string,
  question: string,
  config: AssistantConfig,
  proposedCommandCount: number
): PluginAction {
  return {
    type: 'audit.record',
    action: 'assistant.interaction',
    metadataJson: {
      source,
      decisionKind,
      questionLength: question.length,
      questionStored: config.audit.storeQuestionText,
      ...(config.audit.storeQuestionText ? { question } : {}),
      proposedCommandCount
    }
  };
}

export const assistantAuditInteraction = auditInteraction;
