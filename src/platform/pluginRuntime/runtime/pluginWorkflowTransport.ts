import type { GroupManager } from '../../governance/groups/groupManager';
import type { TransportAdapter } from '../../transport/transportTypes';

/** Workflow services must use the same persisted group rename path as commands and hooks. */
export function createPluginWorkflowTransport(
  transport: TransportAdapter,
  groups: Pick<GroupManager, 'setGroupSubject'>
): Pick<TransportAdapter, 'sendText' | 'deleteMessage' | 'setGroupSubject'> {
  return {
    sendText: (chatId, text, options) => transport.sendText(chatId, text, options),
    deleteMessage: (messageId) => transport.deleteMessage(messageId),
    setGroupSubject: (chatId, subject) => groups.setGroupSubject(chatId, subject, transport)
  };
}
