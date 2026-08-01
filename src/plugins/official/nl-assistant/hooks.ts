import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginMessageEvent, PluginRuntimeHooks } from '../../../platform/pluginRuntime/types';
import {
  parseAssistantConfig,
  isAssistantHelpQuery,
  type AssistantInvocationKind,
  type AssistantModel,
  type AssistantQuotaStore
} from '../../../platform/nlAssistant';
import { askAssistant } from './service';
import { mentionWids } from '../../../platform/transport/transportTypes';
import { explainManagedAssistantAccess } from './accessPolicy';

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
      const invocation = groupAssistantInvocation(event);
      if (!config.enabled || !config.respondToMentions || event.isCommandLike || !invocation) {
        return;
      }

      const permission = await explainManagedAssistantAccess({
        actorWids: [event.actorWid, ...(event.actorAliases ?? [])],
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        config,
        ...(context.explainPermission ? { explainPermission: context.explainPermission } : {})
      });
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

      const question = questionFromEvent(event);
      if (question.length > config.maxQuestionLength) {
        const locale = await context.i18n.resolveLocale({
          message: event.message,
          actor: {
            wid: event.actorWid,
            aliases: event.actorAliases ?? [event.actorWid],
            fromMe: event.message.fromMe
          },
          scopeId: event.scopeId
        });
        const t = context.i18n.translator(locale.locale, locale.languagePackScopes);
        return [{
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: t('official.nl-assistant.questionTooLong', {
            limit: String(config.maxQuestionLength)
          })
        }];
      }

      const helpSnapshot = isAssistantHelpQuery(question) && context.assistantHelpSnapshotFor
        ? await context.assistantHelpSnapshotFor({
            message: event.message,
            actor: {
              wid: event.actorWid,
              aliases: event.actorAliases?.length ? event.actorAliases : [event.actorWid],
              fromMe: event.message.fromMe
            },
            scopeId: event.scopeId,
            ...(event.groupId ? { groupId: event.groupId } : {}),
            ...(event.groupWid ? { groupWid: event.groupWid } : {}),
            surface: 'group'
          })
        : undefined;

      const result = await askAssistant({
        message: event.message,
        actor: {
          wid: event.actorWid,
          aliases: event.actorAliases?.length ? event.actorAliases : [event.actorWid],
          fromMe: event.message.fromMe
        },
        plane: 'managed_group',
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        ...(event.managementMode ? { managementMode: event.managementMode } : {}),
        invocation,
        chatSurface: 'group',
        question,
        ...(helpSnapshot ? { helpSnapshot } : {}),
        config,
        runtime: {
          config: context.config,
          ...(context.flowEngine ? { flowEngine: context.flowEngine } : {}),
          ephemeralStore: context.ephemeralStore,
          ...(context.mediaStore ? { mediaStore: context.mediaStore } : {}),
          ...(context.executeCommand ? { executeCommand: context.executeCommand } : {}),
          ...(context.commandInventory ? { commandInventory: context.commandInventory } : {}),
          ...(context.catalog ? { catalog: context.catalog } : {}),
          ...(context.botCapabilitiesFor ? { botCapabilitiesFor: context.botCapabilitiesFor } : {}),
          ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
          ...(context.assistantPlatformContext ? { assistantPlatformContext: context.assistantPlatformContext } : {}),
          ...(context.assistantTools ? { assistantTools: context.assistantTools } : {}),
          ...(context.assistantRunRegistry ? { runRegistry: context.assistantRunRegistry } : {}),
          ...(context.resolveAssistantQuoteThread ? { resolveQuoteThread: context.resolveAssistantQuoteThread } : {}),
          ...(context.resolveAssistantAmbientConversation ? { resolveAmbientConversation: context.resolveAssistantAmbientConversation } : {}),
          ...(context.rememberAssistantQuoteThreadMessage ? { rememberQuoteThreadMessage: context.rememberAssistantQuoteThreadMessage } : {}),
          ...(context.sendAssistantStatusText ? { sendStatusText: context.sendAssistantStatusText } : {}),
          resolveLocale: (localeInput) => context.i18n.resolveLocale(localeInput),
          translateResolvedLocale: (locale) => context.i18n.translator(locale.locale, locale.languagePackScopes)
        },
        model: options.model,
        quotaStore: options.quotaStore,
        now: options.now?.() ?? event.receivedAt,
        ...(event.botWid ? { botWid: event.botWid } : {}),
        ...(event.botWids ? { botWids: event.botWids } : {}),
        ...(event.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: event.isQuoteReplyToBot } : {})
      });

      const actions: PluginAction[] = [...result.pluginActions];
      if (result.reply) {
        actions.push({
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: result.text
        });
      }
      return actions;
    }
  };
}

function isBotMention(event: PluginMessageEvent): boolean {
  const botWids = uniqueWids([event.botWid, ...(event.botWids ?? [])]);
  return botWids.length > 0 && mentionWids(event.message).some((wid) => botWids.includes(wid));
}

function groupAssistantInvocation(event: PluginMessageEvent): AssistantInvocationKind | undefined {
  if (!isBotMention(event)) {
    return undefined;
  }
  return event.isQuoteReplyToBot ? 'quote' : 'mention';
}

function questionFromEvent(event: PluginMessageEvent): string {
  return questionFromMention(event);
}

function questionFromMention(event: PluginMessageEvent): string {
  return event.message.body
    .replace(/@\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function uniqueWids(wids: Array<string | undefined>): string[] {
  return [...new Set(wids.filter((wid): wid is string => Boolean(wid)))];
}
