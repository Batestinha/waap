import { api, withQueryParams } from '../../api/client';

export interface ConversationCapabilities {
  mentionOptions: Array<{ value: string; label: string }>;
  refreshIntervalMs: number;
  canSend: boolean;
  messageKinds: string[];
  attachmentControls?: Array<{ key: string; label: string }>;
  chatActions: boolean;
  contactActions: boolean;
  messageActions?: string[];
  group?: { canDeleteMessages?: boolean };
}

interface Snapshot {
  value?: ConversationCapabilities;
  at: number;
  pending?: Promise<ConversationCapabilities>;
}
const cache = new Map<string, Snapshot>();

/** The composer and message menus share the conversation's provider snapshot. */
export function conversationCapabilities(runtimeBindingId: string, chatId: string, refresh = false): Promise<ConversationCapabilities> {
  const key = `${runtimeBindingId}:${chatId}`;
  let entry = cache.get(key);
  if (entry?.value && !refresh) {
    if (Date.now() - entry.at > 60000 && !entry.pending) {
      void conversationCapabilities(runtimeBindingId, chatId, true).catch(() => {});
    }
    return Promise.resolve(entry.value);
  }
  if (entry?.pending) return entry.pending;
  if (!entry) {
    entry = { at: 0 };
    cache.set(key, entry);
    if (cache.size > 128) cache.delete(cache.keys().next().value!);
  }
  const current = entry;
  current.pending = api<ConversationCapabilities>(withQueryParams('/api/v1/whatsapp/capabilities', { runtimeBindingId, chatId }))
    .then(value => { current.value = value; current.at = Date.now(); return value; })
    .finally(() => { delete current.pending; });
  return current.pending;
}
