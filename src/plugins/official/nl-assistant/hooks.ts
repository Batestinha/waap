import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginMessageEvent, PluginRuntimeHooks } from '../../../platform/pluginRuntime/types';
import { runAssistant } from './assistant';
import { assistantAuditInteraction } from './commands';
import { buildAssistantContext } from './context';
import { parseAssistantConfig } from './config';
import { createAssistantModelFromSettings, type AssistantModel } from './model';
import { checkAssistantQuota, type AssistantQuotaStore } from './quota';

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
      const assistantContext = await buildAssistantContext({
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        ...(event.managementMode ? { managementMode: event.managementMode } : {}),
        actorWid: event.actorWid,
        assistantConfig: config,
        permission,
        catalog: context.catalog,
        botCapabilities
      });
      const model = options.model ?? await createAssistantModelFromSettings(config, context.config);
      const quota = await checkAssistantQuota({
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
          }, ...quota.auditActions];
        }
        return [
          ...quota.auditActions,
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
      const audit = assistantAuditInteraction(
        'mention',
        result.decision.kind,
        question,
        config,
        result.decision.kind === 'proposal' ? result.decision.proposedCommands.length : 0
      );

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
          ...(quota.kind === 'allowed' ? quota.auditActions : []),
          audit
        ];
      }

      const actions: PluginAction[] = [
        ...(quota.kind === 'allowed' ? quota.auditActions : []),
        audit,
        {
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: result.text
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
