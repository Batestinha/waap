import type { CommandResponse } from '../../../packages/plugin-sdk/src/commands';
export type { CommandResponse } from '../../../packages/plugin-sdk/src/commands';
import { OutboxDeliveryClass } from '@prisma/client';
import type { ConversationMode, ResolvedCommandMetadata } from './commandMetadata';
import {
  optionalQuotePolicy,
  requiredQuotePolicy,
  type NormalizedMessage,
  type PrivateDeliveryFallback,
  type QuotePolicy,
  type TransportAdapter
} from '../../platform/transport/transportTypes';
import type { OutboxService } from '../../platform/outbox/outboxService';
import type { BotJobQueue } from '../../platform/jobs/queue';
import { UserLabelService } from '../../platform/identity/userLabel';
import { requireIdentityAddress, type MessageActor } from '../../platform/identity/messageActor';
import { botSendOriginForPlugin, withBotSendOrigin } from '../../platform/delivery/sendOrigin';
import { I18nService, type TranslateFn } from '../../platform/i18n';
import { prisma } from '../../platform/db/prisma';
import type { CommandConversationContext } from './commandMetadata';
import { CommandConversationService, conversationAudienceChat } from './commandConversation';

export async function dispatchCommandResponse(input: {
  message: NormalizedMessage;
  actor?: MessageActor | undefined;
  metadata: ResolvedCommandMetadata;
  response?: CommandResponse | undefined;
  transport: TransportAdapter;
  outbox?: OutboxService | undefined;
  queue?: BotJobQueue | undefined;
  dedupeKeyPrefix?: string | undefined;
  responsePath?: string | undefined;
  privateDeliveryFallbackChatId?: string | undefined;
  /**
   * The member message a delegated command answers. An assistant-run command carries a
   * synthetic message id (unique per command, for dedupe) that WhatsApp never saw, so replies
   * must quote, and send origins must cite, the real message instead.
   */
  sourceMessageId?: string | undefined;
  /** A classified command's conversation: replies go to its audiences, after the private-handoff notice. */
  commandConversation?: CommandConversationContext | undefined;
  conversations?: CommandConversationService | undefined;
  t?: TranslateFn | undefined;
  /** The requester's translator for the private-handoff notice; tests inject one. */
  noticeTranslator?: ((identityId: string) => Promise<TranslateFn>) | undefined;
}): Promise<void> {
  const pluginId = input.metadata.pluginId;
  // A plugin command's reply is that plugin's message, also when the outbox sends it later.
  return withBotSendOrigin(
    pluginId ? botSendOriginForPlugin(pluginId, { triggerMessageId: input.sourceMessageId ?? input.message.id }) : undefined,
    () => dispatchResolvedCommandResponse(input)
  );
}

async function dispatchResolvedCommandResponse(input: Parameters<typeof dispatchCommandResponse>[0]): Promise<void> {
  const response = input.response;
  if (!response || response.kind === 'none' || input.metadata.conversation === 'silent') {
    return;
  }

  if (response.kind === 'multi') {
    for (const [index, child] of response.responses.entries()) {
      await dispatchCommandResponse({
        ...input,
        response: child,
        responsePath: input.responsePath ? `${input.responsePath}.${index}` : String(index)
      });
    }
    return;
  }

  const conversation = input.commandConversation;
  const chatId = response.chatId ?? (conversation
    ? conversationAudienceChat(conversation, response.audience ?? conversation.policy.resultAudience)
    : resolveConversationChatId(input.message, input.metadata.conversation, input.actor));
  if (conversation && conversation.originContext === 'group' && isPrivateWid(chatId)) {
    // The notice speaks the requester's language, as the transport and flow handoffs do.
    const translator = input.noticeTranslator ?? ((identityId: string) => new I18nService({ db: prisma }).translatorForIdentity(identityId));
    const t = input.t ?? await translator(conversation.actorIdentityId);
    await (input.conversations ?? new CommandConversationService()).beforePrivateDelivery(conversation, chatId, input.transport, t);
  }
  const text = await new UserLabelService().render(response.text, input.transport);
  // A classified reply quotes the invocation in its original chat, also after a delegated or child step.
  const quoteMessage = conversation?.originMessageId ? { ...input.message,
    id: conversation.originMessageId, chatId: conversation.originChatId, context: conversation.originContext } : input.message;
  const quotePolicy = commandResponseQuotePolicy(quoteMessage, chatId, response.quotedMessageId, input.sourceMessageId);
  const quotedMessageId = quotePolicy?.mode !== 'none' ? quotePolicy?.messageId : undefined;
  const privateDeliveryFallback = conversation || response.disablePrivateDeliveryFallback
    ? undefined
    : buildPrivateDeliveryFallback({
        targetChatId: chatId,
        fallbackChatId: input.privateDeliveryFallbackChatId,
        message: input.message,
        quoteMessageId: input.sourceMessageId ?? input.message.id,
        actor: input.actor
      });
  if (input.outbox) {
    await input.outbox.enqueue({
      dedupeKey: buildDedupeKey(input.message, chatId, input.responsePath ?? '0', input.dedupeKeyPrefix),
      chatId,
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: {
        kind: 'text',
        text,
        ...(response.messageSlot ? { messageSlot: response.messageSlot } : {}),
        ...(quotePolicy ? { quotePolicy } : {}),
        ...(quotedMessageId ? { quotedMessageId } : {}),
        ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
      }
    });
    return;
  }

  await input.transport.sendText(chatId, text, {
    ...(response.messageSlot ? { messageSlot: response.messageSlot } : {}),
    ...(quotePolicy ? { quotePolicy } : {}),
    ...(quotedMessageId ? { quotedMessageId } : {}),
    ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
  });
}

function resolveConversationChatId(message: NormalizedMessage, mode: ConversationMode, actor?: MessageActor | undefined): string {
  switch (mode) {
    case 'private_chat':
    case 'group_to_private':
      if (!actor) {
        throw new Error('Authoritative identity address is required for private command delivery.');
      }
      return requireIdentityAddress(actor).deliveryChatId;
    case 'group_ack_then_private':
    case 'same_chat':
    case 'silent':
      return message.chatId;
  }
}

function buildDedupeKey(
  message: NormalizedMessage,
  chatId: string,
  responsePath: string,
  prefix?: string | undefined
): string {
  return `${prefix ?? 'command-response'}:${message.id}:${chatId}:${responsePath}:text`;
}

function buildPrivateDeliveryFallback(input: {
  targetChatId: string;
  fallbackChatId?: string | undefined;
  message: NormalizedMessage;
  quoteMessageId: string;
  actor?: MessageActor | undefined;
}): PrivateDeliveryFallback | undefined {
  if (!isPrivateWid(input.targetChatId)) {
    return undefined;
  }
  const fallbackChatId = input.fallbackChatId?.trim() || (
    input.message.context === 'group' ? input.message.chatId : ''
  );
  if (!fallbackChatId.endsWith('@g.us')) {
    return undefined;
  }
  const mentionedWids = preferredMentionWids(input.actor, input.message);
  return mentionedWids.length > 0
    ? {
        chatId: fallbackChatId,
        mentionedWids,
        ...(input.message.context === 'group' ? {
          quotePolicy: requiredQuotePolicy(input.quoteMessageId, input.message.chatId, 'group-private-delivery-fallback'),
          quotedMessageId: input.quoteMessageId
        } : {})
      }
    : undefined;
}

function commandResponseQuotePolicy(
  message: NormalizedMessage,
  chatId: string,
  quotedMessageId?: string | undefined,
  sourceMessageId?: string | undefined
): QuotePolicy | undefined {
  if (message.context === 'group' && chatId === message.chatId) {
    return requiredQuotePolicy(quotedMessageId ?? sourceMessageId ?? message.id, message.chatId, 'same-group-command-response');
  }
  return quotedMessageId ? optionalQuotePolicy(quotedMessageId, undefined, 'explicit-command-response') : undefined;
}

function preferredMentionWids(actor: MessageActor | undefined, message: NormalizedMessage): string[] {
  void message;
  const mentionWid = actor ? requireIdentityAddress(actor).mentionWid.trim() : undefined;
  return mentionWid ? [mentionWid] : [];
}

function isPrivateWid(wid: string): boolean {
  return wid.endsWith('@c.us') || wid.endsWith('@s.whatsapp.net') || wid.endsWith('@lid');
}
