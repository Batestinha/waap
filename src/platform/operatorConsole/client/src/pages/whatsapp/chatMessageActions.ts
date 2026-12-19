import { api, withQueryParams } from '../../api/client';
import type { MessageActionItem } from './messageSelection';

export interface ChatMessageMenu {
  text: string;
  actions: Array<MessageActionItem & { danger?: boolean }>;
  message: { id?: string; providerMessageId: string; chatId: string; sender?: string; senderName: string; text: string };
}

export interface ChatMessageDetail {
  timestamp: string;
  bodyText: string;
  authorIdentity?: { displayName: string };
  media?: { id: string; filename?: string | null; hasBinary: boolean; expiresAt?: string | null; availability?: string }[];
  payload?: { kind: string; poll?: { options: { id: string; name: string }[] } };
}

export function messageDetail(binding: string, chatId: string, messageId: string, signal?: AbortSignal) {
  return api<ChatMessageDetail>(withQueryParams('/api/v1/chat/archive/messages/' + encodeURIComponent(messageId), {
    runtimeBindingId: binding, chatId, perspective: chatId.endsWith('@g.us') ? undefined : 'account'
  }), signal ? { signal } : {});
}

export function readMessageMenu(binding: string, chatId: string, messageId: string, signal?: AbortSignal) {
  return api<ChatMessageMenu>(withQueryParams('/api/v1/whatsapp/message-menu', { runtimeBindingId: binding, chatId, messageId }),
    signal ? { signal } : {});
}

export interface MessageActionResponse {
  completed?: boolean;
  state?: 'recorded' | 'unknown' | 'reconciliation_required';
  operationId?: string;
  result?: MessageActionResponse;
}

let messageActionTail: Promise<unknown> = Promise.resolve();
export function serializeMessageAction<T>(run: () => Promise<T>): Promise<T> {
  const request = messageActionTail.then(run);
  messageActionTail = request.catch(() => undefined);
  return request;
}

export function sendMessageAction(binding: string, chatId: string, providerId: string, action: string,
  value: Record<string, unknown> = {}, requestId: string = crypto.randomUUID(), valid: () => boolean = () => true) {
  return serializeMessageAction(async () => {
    if (!valid()) throw new Error(navigator.language.startsWith('pt')
      ? 'A conversa ou a conta selecionada mudou.' : 'The selected conversation or account changed.');
    const response = await api<MessageActionResponse | unknown[]>('/api/v1/whatsapp/chat-actions', {
      method: 'POST', bodyJson: {
        runtimeBindingId: binding, chatId, confirm: action.startsWith('delete-') || action === 'report-to-admins',
        ...(action === 'info' ? {} : { requestId }),
        operation: { kind: 'message', messageId: providerId, action, ...value }
      }
    });
    if (response && !Array.isArray(response) && response.state === 'reconciliation_required') {
      throw new Error(navigator.language.startsWith('pt')
        ? 'Não foi possível confirmar o resultado deste pedido.' : 'The outcome of this request could not be confirmed.');
    }
    return response;
  });
}
