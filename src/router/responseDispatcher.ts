import type { ConversationMode, ResolvedCommandMetadata } from './commandMetadata';
import type { NormalizedMessage, TransportAdapter } from '../wa/transportTypes';

export type CommandResponse =
  | { kind: 'none' }
  | { kind: 'text'; text: string; chatId?: string | undefined }
  | { kind: 'multi'; responses: CommandResponse[] };

export async function dispatchCommandResponse(input: {
  message: NormalizedMessage;
  metadata: ResolvedCommandMetadata;
  response?: CommandResponse | undefined;
  transport: TransportAdapter;
}): Promise<void> {
  const response = input.response;
  if (!response || response.kind === 'none' || input.metadata.conversation === 'silent') {
    return;
  }

  if (response.kind === 'multi') {
    for (const child of response.responses) {
      await dispatchCommandResponse({ ...input, response: child });
    }
    return;
  }

  await input.transport.sendText(
    response.chatId ?? resolveConversationChatId(input.message, input.metadata.conversation),
    response.text
  );
}

function resolveConversationChatId(message: NormalizedMessage, mode: ConversationMode): string {
  switch (mode) {
    case 'private_chat':
    case 'group_to_private':
      return message.senderWid;
    case 'group_ack_then_private':
    case 'same_chat':
    case 'silent':
      return message.chatId;
  }
}
