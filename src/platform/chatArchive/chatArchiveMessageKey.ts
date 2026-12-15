import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';

/** Within a chat, bindings can record the same stanza with different directions or participants. */
export function archiveMessageKey(chatId: string, waMsgId: string): string {
  const parsed = parseSerializedWhatsAppMessageId(waMsgId);
  return parsed?.remoteChatId === chatId ? parsed.stanzaId : waMsgId.trim();
}
