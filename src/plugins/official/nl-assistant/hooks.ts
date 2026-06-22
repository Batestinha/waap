import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginMessageEvent, PluginRuntimeHooks } from '../../../platform/pluginRuntime/types';
import {
  assistantInteractionAuditRecord,
  buildAssistantContext,
  checkAssistantQuota,
  commandInventoryForAssistant,
  createAssistantModelFromSettings,
  parseAssistantConfig,
  runAssistant,
  type AssistantModel,
  type AssistantQuotaStore
} from '../../../platform/nlAssistant';
import { assistantAuditRecordToPluginAction, assistantAuditRecordsToPluginActions } from './auditAdapter';
import { summarizeOfficialPluginConfig } from './contextSummaries';
import { resolveAssistantExecution } from './execution';

const pluginId = 'official.nl-assistant';

export interface AssistantHookOptions {
  model?: AssistantModel | undefined;
  quotaStore?: AssistantQuotaStore | undefined;
  now?: (() => Date) | undefined;
}

export function createAssistantHooks(
  context: PluginRuntimeContext,
  options: AssistantHookOptions = {}
): PluginRuntimeHooks {
  return {
    async onMessage(event) {
      const config = parseAssistantConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !config.respondToMentions || event.isCommandLike || !isBotMention(event)) {
        return;
      }

      const permission = await context.explainPermission?.({
        actorWid: event.actorWid,
        action: 'plugin.configure',
        scopeId: event.scopeId,
        pluginId,
        ...(event.groupId ? { groupId: event.groupId } : {})
      }) ?? {
        allowed: false,
        reasons: ['Permission explanation is unavailable.']
      };
      if (!permission.allowed) {
        return [{
          type: 'audit.record',
          action: 'assistant.mention.denied',
          targetJson: {
            pluginId,
            scopeId: event.scopeId,
            actorWid: event.actorWid
          },
          metadataJson: {
            reasons: permission.reasons
          }
        }];
      }

      const question = questionFromMention(event);
      if (question.length > config.maxQuestionLength) {
        return [{
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: `Question is too long. Limit=${config.maxQuestionLength} characters.`
        }];
      }

      const botCapabilities = event.groupWid && context.botCapabilitiesFor
        ? await context.botCapabilitiesFor(event.groupWid).catch(() => undefined)
        : undefined;
      const commandInventory = await commandInventoryForAssistant({
        commands: context.commandInventory?.() ?? [],
        plane: 'managed_group',
        actorWid: event.actorWid,
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        catalog: context.catalog,
        botCapabilities,
        explainPermission: context.explainPermission
      });
      const assistantContext = await buildAssistantContext({
        plane: 'managed_group',
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        ...(event.managementMode ? { managementMode: event.managementMode } : {}),
        actorWid: event.actorWid,
        assistantConfig: config,
        permission,
        catalog: context.catalog,
        botCapabilities,
        commandInventory,
        summarizePluginConfig: summarizeOfficialPluginConfig
      });
      const model = options.model ?? await createAssistantModelFromSettings(config, context.config);
      const quota = await checkAssistantQuota({
        quotaKey: pluginId,
        config,
        actorWid: event.actorWid,
        scopeId: event.scopeId,
        source: 'mention',
        ...(options.quotaStore ? { store: options.quotaStore } : {}),
        now: options.now?.() ?? event.receivedAt
      });
      if (quota.kind === 'blocked') {
        if (event.managementMode === 'OBSERVE') {
          return [{
            type: 'audit.record',
            action: 'assistant.reply.skipped',
            metadataJson: {
              reason: 'management mode OBSERVE permits audit-only plugin actions',
              decisionKind: 'quota-blocked'
            }
          }, ...assistantAuditRecordsToPluginActions(quota.auditRecords)];
        }
        return [
          ...assistantAuditRecordsToPluginActions(quota.auditRecords),
          {
            type: 'message.sendText',
            chatId: event.message.chatId,
            quotedMessageId: event.message.id,
            text: quota.text
          }
        ];
      }
      const result = await runAssistant({
        question,
        context: assistantContext,
        config,
        model
      });
      const execution = await resolveAssistantExecution({
        decision: result.decision,
        renderedText: result.text,
        config,
        plane: 'managed_group',
        source: 'mention',
        message: event.message,
        actor: {
          wid: event.actorWid,
          aliases: [event.actorWid],
          fromMe: event.message.fromMe
        },
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        ...(event.managementMode ? { managementMode: event.managementMode } : {}),
        runtime: {
          flowEngine: context.flowEngine,
          ephemeralStore: context.ephemeralStore,
          ...(context.executeCommand ? { executeCommand: context.executeCommand } : {})
        }
      });
      const audit = assistantAuditRecordToPluginAction(assistantInteractionAuditRecord({
        source: 'mention',
        decisionKind: result.decision.kind,
        question,
        config,
        proposedCommandCount: result.decision.kind === 'proposal' ? result.decision.proposedCommands.length : 0
      }));

      if (event.managementMode === 'OBSERVE') {
        return [
          {
            type: 'audit.record',
            action: 'assistant.reply.skipped',
            metadataJson: {
              reason: 'management mode OBSERVE permits audit-only plugin actions',
              decisionKind: result.decision.kind
            }
          },
          ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
          audit,
          ...execution.pluginActions
        ];
      }

      const actions: PluginAction[] = [
        ...(quota.kind === 'allowed' ? assistantAuditRecordsToPluginActions(quota.auditRecords) : []),
        audit,
        ...execution.pluginActions,
        {
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: execution.text
        }
      ];
      return actions;
    }
  };
}

function isBotMention(event: PluginMessageEvent): boolean {
  return Boolean(event.botWid && event.message.mentionedWids.includes(event.botWid));
}

function questionFromMention(event: PluginMessageEvent): string {
  return event.message.body
    .replace(/@\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
