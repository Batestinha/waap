import type { ChatArchiveService } from '../chatArchive/chatArchiveService';
import type { NormalizedMessage } from '../transport/transportTypes';
import type { ChatEventPublisher } from './chatEvents';

/** Attach hints at live entry points so history sync, repair and replay can use the same archive without publishing. */
export async function archiveLiveMessage(
  archive: Pick<ChatArchiveService, 'archiveMessageIfEligible'>,
  message: NormalizedMessage,
  options: Parameters<ChatArchiveService['archiveMessageIfEligible']>[1],
  events?: Pick<ChatEventPublisher, 'publish'>
) {
  const result = await archive.archiveMessageIfEligible(message, options);
  if (result.archived && !message.isHistoryMessage) {
    events?.publish(result.chatId, 'message');
    if (message.type === 'pin_in_chat') events?.publish(result.chatId, 'message-state');
  }
  return result;
}
