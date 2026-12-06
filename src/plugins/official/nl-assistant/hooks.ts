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
import { personalityReflectionJob } from '../../../platform/nlAssistant/personality';
import { createAssistantModelFromSettings } from '../../../platform/nlAssistant/accounts';
import { interpretFeedback } from './personality';
import { logger } from '../../../platform/logging/logger';
import { askAssistant } from './service';
import { explainManagedAssistantAccess } from './accessPolicy';
import { ASSISTANT_TASK_APPROVAL_PURPOSE } from './taskWorkflow';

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
    async onPluginJob(event) {
      const store = context.assistantPersonality;
      if (event.jobName !== personalityReflectionJob || !store || !event.groupWid) return;
      const address = store.address(event.scopeId, event.groupWid);
      const config = parseAssistantConfig(await context.configFor(event.scopeId));
      if (!address || !config.enabled) return;
      await store.reflect(address, event.payload, async input =>
        interpretFeedback(input, options.model ?? await createAssistantModelFromSettings(config, context.config, { scopeId: event.scopeId }), config));
    },
    async onMessage(event) {
      const config = parseAssistantConfig(await context.configFor(event.scopeId, event.actorIdentityId));
      const store = context.assistantPersonality;
      const enqueue = context.enqueuePluginJob;
      if (config.enabled && store && enqueue && event.botIdentityId && event.groupWid && !event.isCommandLike
        && !event.message.fromMe && (event.message.replyTo || event.message.reaction)) {
        const address = store.address(event.scopeId, event.groupWid, event.botIdentityId);
        if (address) await store.observe(address, event.actorIdentityId, event.message, enqueue)
          .catch(error => logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Could not queue assistant feedback'));
      }
      const proposal = event.isQuoteReplyToBot && event.message.replyTo && context.flowEngine
        ? await context.flowEngine.resolveAssistantProposalReply({
          quotedMessageId: event.message.replyTo.messageId,
          chatId: event.message.chatId,
          actorIdentityId: event.actorIdentityId,
          scopeId: event.scopeId,
          purpose: ASSISTANT_TASK_APPROVAL_PURPOSE
        }) : undefined;
      const invocation = groupAssistantInvocation(event, Boolean(proposal));
      if (!config.enabled || !config.respondToMentions || event.isCommandLike || !invocation) {
        return;
      }

      const permission = await explainManagedAssistantAccess({
        actorIdentityId: event.actorIdentityId,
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
          actor: event.actor,
          scopeId: event.scopeId
        });
        const t = context.i18n.translator(locale.locale, locale.languagePackScopes);
        return [{
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: t('official.nl-assistant.questionTooLong', {
            limit: String(config.maxQuestionLength)
          }), messageSlot: { key: 'official.nl-assistant.questionTooLong' }
        }];
      }

      const helpSnapshot = isAssistantHelpQuery(question) && context.assistantHelpSnapshotFor
          ? await context.assistantHelpSnapshotFor({
            message: event.message,
            actor: event.actor,
            scopeId: event.scopeId,
            ...(event.groupId ? { groupId: event.groupId } : {}),
            ...(event.groupWid ? { groupWid: event.groupWid } : {}),
            surface: 'group'
          })
        : undefined;

      const result = await askAssistant({
        message: event.message,
        actor: event.actor,
        plane: 'managed_group',
        scopeId: event.scopeId,
        ...(event.groupId ? { groupId: event.groupId } : {}),
        ...(event.groupWid ? { groupWid: event.groupWid } : {}),
        ...(event.managementMode ? { managementMode: event.managementMode } : {}),
        invocation,
        ...(proposal ? { quotedAssistantTaskRunId: proposal.id } : {}),
        chatSurface: 'group',
        question,
        ...(helpSnapshot ? { helpSnapshot } : {}),
        config,
        runtime: {
          templateMentions: context,
          assistantPersonality: context.assistantPersonality,
          config: context.config,
          executeAssistantToolPluginActions: context.executeAssistantToolPluginActions,
          ...(context.flowEngine ? { flowEngine: context.flowEngine } : {}),
          ephemeralStore: context.ephemeralStore,
          ...(context.mediaStore ? { mediaStore: context.mediaStore } : {}),
          ...(context.executeCommand ? { executeCommand: context.executeCommand } : {}),
          ...(context.preflightCommand ? { preflightCommand: context.preflightCommand } : {}),
          ...(context.commandInventory ? { commandInventory: context.commandInventory } : {}),
          ...(context.catalog ? { catalog: context.catalog } : {}),
          ...(context.botCapabilitiesFor ? { botCapabilitiesFor: context.botCapabilitiesFor } : {}),
          ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
          ...(context.assistantPlatformContext ? { assistantPlatformContext: context.assistantPlatformContext } : {}),
          ...(context.assistantTools ? { assistantTools: context.assistantTools } : {}),
          ...(context.assistantRunRegistry ? { runRegistry: context.assistantRunRegistry } : {}),
          ...(context.resolveAssistantQuoteThread ? { resolveQuoteThread: context.resolveAssistantQuoteThread } : {}),
          ...(context.resolveAssistantAmbientConversation ? { resolveAmbientConversation: context.resolveAssistantAmbientConversation } : {}),
          ...(context.assistantSelfActivity ? { selfActivity: context.assistantSelfActivity } : {}),
          ...(context.assistantReplyMedia ? { replyMedia: context.assistantReplyMedia } : {}),
          ...(context.rememberAssistantQuoteThreadMessage ? { rememberQuoteThreadMessage: context.rememberAssistantQuoteThreadMessage } : {}),
          ...(context.sendAssistantStatusText ? { sendStatusText: context.sendAssistantStatusText } : {}),
          resolveLocale: (localeInput) => context.i18n.resolveLocale(localeInput),
          translateResolvedLocale: (locale) => context.i18n.translator(locale.locale, locale.languagePackScopes)
        },
        model: options.model,
        quotaStore: options.quotaStore,
        now: options.now?.() ?? event.receivedAt,
        ...(event.botIdentityId ? { botIdentityId: event.botIdentityId } : {}),
        mentionsBot: event.mentionsBot,
        ...(event.isQuoteReplyToBot !== undefined ? { isQuoteReplyToBot: event.isQuoteReplyToBot } : {})
      });

      const actions: PluginAction[] = [...result.pluginActions];
      if (result.reply && result.text.trim()) {
        actions.push({
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: result.text,
          ...(result.personalityTicket ? { assistantPersonalityTicket: result.personalityTicket } : {}),
          ...result.messageMentions
        });
        if (result.visual) actions.push({
          type: 'message.sendMedia', chatId: event.message.chatId, file: result.visual,
          quotedMessageId: event.message.id, requiredRemoteChatId: event.message.chatId,
          idempotencyKey: 'assistant:chart:' + event.message.id
        });
        actions.push(...result.deliveryActions ?? []);
      }
      return actions;
    }
  };
}

function groupAssistantInvocation(event: PluginMessageEvent, quotesProposal: boolean): AssistantInvocationKind | undefined {
  if (!event.mentionsBot && !quotesProposal) {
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
