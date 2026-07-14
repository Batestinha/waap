import type { ConversationMode, ResolvedCommandMetadata } from './commandMetadata';
import type { NormalizedMessage, PrivateDeliveryFallback, TransportAdapter } from '../../platform/transport/transportTypes';
import type { OutboxService } from '../../platform/outbox/outboxService';
import { enqueueJob, type BotJobQueue } from '../../platform/jobs/queue';
import { UserLabelService, type UserFacingText } from '../../platform/identity/userLabel';
import type { MessageActor } from '../../platform/identity/messageActor';

export type CommandResponse =
  | { kind: 'none' }
  | { kind: 'text'; text: UserFacingText; chatId?: string | undefined; quotedMessageId?: string | undefined }
  | { kind: 'multi'; responses: CommandResponse[] };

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
}): Promise<void> {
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

  const chatId = response.chatId ?? resolveConversationChatId(input.message, input.metadata.conversation, input.actor);
  const text = await new UserLabelService().render(response.text, input.transport);
  const quotedMessageId = response.quotedMessageId ?? defaultGroupResponseQuote(input.message, chatId);
  const privateDeliveryFallback = buildPrivateDeliveryFallback({
    targetChatId: chatId,
    fallbackChatId: input.privateDeliveryFallbackChatId,
    message: input.message,
    actor: input.actor
  });
  if (input.outbox) {
    await input.outbox.enqueue({
      dedupeKey: buildDedupeKey(input.message, chatId, input.responsePath ?? '0', input.dedupeKeyPrefix),
      chatId,
      payload: {
        kind: 'text',
        text,
        ...(quotedMessageId ? { quotedMessageId } : {}),
        ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
      }
    });
    if (input.queue) {
      await enqueueJob(input.queue, 'outbox.send', { limit: 25 });
    }
    return;
  }

  await input.transport.sendText(chatId, text, {
    ...(quotedMessageId ? { quotedMessageId } : {}),
    ...(privateDeliveryFallback ? { privateDeliveryFallback } : {})
  });
}

function resolveConversationChatId(message: NormalizedMessage, mode: ConversationMode, actor?: MessageActor | undefined): string {
  switch (mode) {
    case 'private_chat':
    case 'group_to_private':
      return actor?.wid ?? message.senderWid;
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
        ...(input.message.context === 'group' ? { quotedMessageId: input.message.id } : {})
      }
    : undefined;
}

function defaultGroupResponseQuote(message: NormalizedMessage, chatId: string): string | undefined {
  return message.context === 'group' && chatId === message.chatId ? message.id : undefined;
}

function preferredMentionWids(actor: MessageActor | undefined, message: NormalizedMessage): string[] {
  const candidates = [
    ...(actor?.aliases ?? []),
    actor?.wid,
    message.senderWid,
    message.authorWid
  ].map((wid) => wid?.trim() ?? '').filter((wid) => wid && !wid.endsWith('@g.us'));
  const phone = candidates.find((wid) => wid.endsWith('@c.us'));
  const lid = candidates.find((wid) => wid.endsWith('@lid'));
  const fallback = phone ?? lid ?? candidates[0];
  return fallback ? [fallback] : [];
}

function isPrivateWid(wid: string): boolean {
  return wid.endsWith('@c.us') || wid.endsWith('@lid');
}
