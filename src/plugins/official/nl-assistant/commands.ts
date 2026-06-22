import { z } from 'zod';
import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { commandText, groupPluginCommand, parseBoolean, parseUserReference, requireOfficialCommandRuntime, requireScopeId } from '../shared';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import {
  assistantInteractionAuditRecord,
  assistantQuotaConfigSchema,
  buildAssistantContext,
  checkAssistantQuota,
  commandInventoryForAssistant,
  createAssistantModelFromSettings,
  parseAssistantConfig,
  runAssistant,
  type AssistantConfig,
  type AssistantModel,
  type AssistantPlane,
  type AssistantQuotaConfig,
  type AssistantQuotaStore
} from '../../../platform/nlAssistant';
import { assistantAuditRecordToPluginAction, assistantAuditRecordsToPluginActions } from './auditAdapter';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import {
  registerAssistantExecutionPromptHandler,
  resolveAssistantExecution,
  type AssistantExecutionRuntime
} from './execution';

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
  const executionRuntime: AssistantExecutionRuntime = {
    flowEngine: context.flowEngine,
    ephemeralStore: runtime.ephemeralStore,
    ...(context.executeCommand ? { executeCommand: context.executeCommand } : {})
  };
  registerAssistantExecutionPromptHandler(executionRuntime);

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
      plane: 'managed_group',
      question,
      executionRuntime,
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

  router.register('assistant', 'platform', {
    plane: 'bot_admin',
    interaction: 'private_same_chat',
    pluginId,
    requiredAccessPlane: 'bot_admin',
    permission: 'ops.read',
    mutation: 'none',
    auditAction: 'assistant.platform',
    help: {
      familyKey: 'official.nl-assistant.help.family',
      descriptionKey: 'official.nl-assistant.help.command',
      usage: '/assistant platform <question>'
    }
  }, async (ctx) => {
    const question = commandText(ctx);
    if (!question) {
      return { handled: true, text: 'Usage: /assistant platform <question>' };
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
      plane: 'platform_admin',
      question,
      executionRuntime,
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
  plane: AssistantPlane;
  question: string;
  executionRuntime: AssistantExecutionRuntime;
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: (() => Date) | undefined;
}) {
  const scopeId = requireScopeId(input.ctx);
  const permissionAction = input.plane === 'platform_admin' ? 'ops.read' : 'plugin.configure';
  const permission = await input.context.explainPermission?.({
    actorWid: input.ctx.message.senderWid,
    action: permissionAction,
    scopeId,
    ...(input.plane === 'managed_group' ? { pluginId } : {}),
    ...(input.ctx.groupId ? { groupId: input.ctx.groupId } : {})
  }) ?? {
    allowed: true,
    reasons: [`Command authorization succeeded for ${permissionAction}.`]
  };
  const groupWid = input.ctx.groupWid ?? input.ctx.message.chatId;
  const botCapabilities = input.plane === 'managed_group' && groupWid && input.context.botCapabilitiesFor
    ? await input.context.botCapabilitiesFor(groupWid).catch(() => undefined)
    : undefined;
  const commandInventory = await commandInventoryForAssistant({
    commands: input.context.commandInventory?.() ?? input.context.router.listCommands(),
    plane: input.plane,
    actorWid: input.ctx.message.senderWid,
    scopeId,
    ...(input.ctx.groupId ? { groupId: input.ctx.groupId } : {}),
    ...(input.plane === 'managed_group' && groupWid ? { groupWid } : {}),
    catalog: input.context.catalog,
    botCapabilities,
    explainPermission: input.context.explainPermission
  });
  const assistantContext = await buildAssistantContext({
    plane: input.plane,
    scopeId,
    ...(input.ctx.groupId ? { groupId: input.ctx.groupId } : {}),
    ...(input.plane === 'managed_group' ? { groupWid } : {}),
    ...(input.ctx.managementMode ? { managementMode: input.ctx.managementMode } : {}),
    actorWid: input.ctx.message.senderWid,
    assistantConfig: input.config,
    permission,
    catalog: input.context.catalog,
    botCapabilities,
    commandInventory,
    ...(input.plane === 'platform_admin' && input.context.assistantPlatformContext
      ? { platform: await input.context.assistantPlatformContext() }
      : {}),
    summarizePluginConfig: summarizeOfficialPluginConfig
  });
  const model = input.model ?? await createAssistantModelFromSettings(input.config, input.context.config);
  const quota = await checkAssistantQuota({
    quotaKey: pluginId,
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
      pluginActions: assistantAuditRecordsToPluginActions(quota.auditRecords)
    };
  }

  const result = await runAssistant({
    question: input.question,
    context: assistantContext,
    config: input.config,
    model
  });
  const actor = input.ctx.actor ?? {
    wid: input.ctx.message.senderWid,
    aliases: [input.ctx.message.senderWid],
    fromMe: input.ctx.message.fromMe
  };
  const execution = await resolveAssistantExecution({
    decision: result.decision,
    renderedText: result.text,
    config: input.config,
    plane: input.plane,
    source: 'command',
    message: input.ctx.message,
    actor,
    scopeId,
    ...(input.ctx.groupId ? { groupId: input.ctx.groupId } : {}),
    ...(input.ctx.groupWid ? { groupWid: input.ctx.groupWid } : {}),
    ...(input.ctx.managementMode ? { managementMode: input.ctx.managementMode } : {}),
    runtime: input.executionRuntime
  });
  return {
    text: execution.text,
    pluginActions: [
      ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
      assistantAuditRecordToPluginAction(assistantInteractionAuditRecord({
        source: 'command',
        decisionKind: result.decision.kind,
        question: input.question,
        config: input.config,
        proposedCommandCount: result.decision.kind === 'proposal'
          ? result.decision.proposedCommands.length
          : 0
      })),
      ...execution.pluginActions
    ]
  };
}

function statusPlaceholders(config: AssistantConfig): Record<string, string> {
  return {
    enabled: String(config.enabled),
    respondToMentions: String(config.respondToMentions),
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
