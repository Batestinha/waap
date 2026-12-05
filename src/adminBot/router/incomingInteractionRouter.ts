import { isStructuredFlowReply } from '../flows/nativeFlowPrompt';
import type { ActiveFlowLookup } from './replyRouter';
import type { FlowPromptLock } from '../flows/flowEngine';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import type { TranslateFn } from '../../platform/i18n';

export function isAttachmentMessage(message: NormalizedMessage): boolean {
  return message.hasMedia || Boolean(message.media)
    || ['document', 'image', 'video', 'audio', 'ptt', 'sticker'].includes(message.type);
}

/** Attachments belong to media consumers, even when a menu is open or quoted. */
export async function routeIncomingInteraction(input: {
  message: NormalizedMessage;
  flowLookup: Pick<ActiveFlowLookup, 'observeQuotedReply' | 'observePlainReply' | 'observeNativeReply'>;
  transport: TransportAdapter;
  /** The sender's translator, resolved only when the message reaches an open prompt. */
  resolveTranslator?: (() => Promise<TranslateFn | undefined>) | undefined;
  dispatchPromptLock(lock: FlowPromptLock): Promise<unknown>;
  onUnclaimed(kind: 'structured' | 'ordinary'): Promise<void>;
}): Promise<void> {
  const { message, flowLookup, transport } = input;
  if (isStructuredFlowReply(message)) {
    const observed = await flowLookup.observeNativeReply?.(message, transport);
    if (observed?.handled) {
      if (observed.locked) await input.dispatchPromptLock(observed.lock);
    } else await input.onUnclaimed('structured');
    return;
  }
  if (!isAttachmentMessage(message)) {
    const reply = { voterWid: message.senderWid, body: message.body, fromMe: message.fromMe, transport, incoming: message,
      ...(input.resolveTranslator ? { resolveT: input.resolveTranslator } : {}) };
    const prompt = message.replyTo
      ? await flowLookup.observeQuotedReply({ ...reply, quotedMessageId: message.replyTo.messageId })
      : message.context === 'private'
        ? await flowLookup.observePlainReply({ ...reply, chatId: message.chatId })
        : { handled: false as const };
    if (prompt.handled) {
      if (prompt.locked) await input.dispatchPromptLock(prompt.lock);
      return;
    }
  }
  await input.onUnclaimed('ordinary');
}
