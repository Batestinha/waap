import type { ConversationMode, ResolvedCommandMetadata } from './commandMetadata';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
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
  if (input.outbox) {
      await input.outbox.enqueue({
        dedupeKey: buildDedupeKey(input.message, chatId, input.responsePath ?? '0', input.dedupeKeyPrefix),
        chatId,
        payload: {
          kind: 'text',
          text,
          ...(response.quotedMessageId ? { quotedMessageId: response.quotedMessageId } : {})
        }
      });
    if (input.queue) {
      await enqueueJob(input.queue, 'outbox.send', { limit: 25 });
    }
    return;
  }

  await input.transport.sendText(chatId, text, {
    ...(response.quotedMessageId ? { quotedMessageId: response.quotedMessageId } : {})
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
