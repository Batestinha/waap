import type { CommandContext } from '../../../../router/commandRouter';
import type { PluginCommandContext } from '../../types';
import { commandText, groupPluginCommand, parseBoolean, requireOfficialCommandRuntime, requireScopeId } from '../shared';
import { runAssistant } from './assistant';
import { buildAssistantContext, commandInventoryFromRouter } from './context';
import { parseAssistantConfig, type AssistantConfig } from './config';
import type { AssistantModel } from './model';
import type { PluginAction } from '../../runtime/pluginActionTypes';

const pluginId = 'official.nl-assistant';

export interface AssistantCommandOptions {
  model?: AssistantModel | undefined;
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

  router.register('assistant', 'ask', groupPluginCommand(pluginId, {
    mutation: 'none',
    auditAction: 'assistant.ask'
  }), async (ctx) => {
    const question = commandText(ctx);
    if (!question) {
      return { handled: true, text: ctx.t('official.nl-assistant.usageAsk') };
    }
    const scopeId = requireScopeId(ctx);
    const config = parseAssistantConfig(await runtime.configFor(scopeId));
    if (question.length > config.maxQuestionLength) {
      return { handled: true, text: `Question is too long. Limit=${config.maxQuestionLength} characters.` };
    }

    const result = await askAssistant({
      ctx,
      context,
      config,
      question,
      model: options.model
    });

    return {
      handled: true,
      text: result.text,
      pluginActions: [auditInteraction('command', result.decision.kind, question, config, result.decision.kind === 'proposal'
        ? result.decision.proposedCommands.length
        : 0)]
    };
  });
}

async function askAssistant(input: {
  ctx: CommandContext;
  context: PluginCommandContext;
  config: AssistantConfig;
  question: string;
  model?: AssistantModel | undefined;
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
  return runAssistant({
    question: input.question,
    context: assistantContext,
    config: input.config,
    model: input.model
  });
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
    `model.apiKeyEnv=${config.model.apiKeyEnv}`,
    `model.endpoint=${config.model.endpoint}`,
    `maxQuestionLength=${config.maxQuestionLength}`,
    `audit.storeQuestionText=${config.audit.storeQuestionText}`
  ].join('\n');
}

function configPatch(args: string[], current: AssistantConfig): Record<string, unknown> | undefined {
  const patch: Record<string, unknown> = {};
  let modelPatch: Record<string, unknown> | undefined;
  let auditPatch: Record<string, unknown> | undefined;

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
      case 'model.apiKeyEnv':
        modelPatch = { ...(modelPatch ?? {}), apiKeyEnv: value };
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
  return patch;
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
