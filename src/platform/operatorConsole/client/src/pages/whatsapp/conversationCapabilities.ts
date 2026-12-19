import { readGeneration } from '../../app/pageReadCache';
import { ApiError, api, withQueryParams } from '../../api/client';

export interface ConversationCapabilities {
  mentionOptions: Array<{ value: string; label: string }>;
  refreshIntervalMs: number;
  canSend: boolean;
  quickReplies?: boolean;
  messageKinds: string[];
  attachmentControls?: Array<{ key: string; label: string }>;
  chatActions: boolean;
  chatControls?: Array<{ id: string; availability?: { enabled: boolean } }>;
  contactActions: boolean;
  messageActions?: string[];
  nativeMethods?: string[];
  group?: { canDeleteMessages?: boolean; botIsMember?: boolean; canChangeInfo?: boolean };
}

interface Snapshot {
  value?: ConversationCapabilities;
  at: number;
  pending?: Promise<ConversationCapabilities>;
}
const cache = new Map<string, Snapshot>();
let generation = readGeneration();

/** Row menus reuse a recent capability read when the composer has already loaded it. */
export function cachedConversationCapabilities(runtimeBindingId: string, chatId: string): ConversationCapabilities | undefined {
  const entry = cache.get(`${runtimeBindingId}:${chatId}`);
  return generation === readGeneration() && entry && Date.now() - entry.at <= 60_000 ? entry.value : undefined;
}

/** The composer and message menus share the conversation's provider snapshot. */
export function conversationCapabilities(runtimeBindingId: string, chatId: string, refresh = false): Promise<ConversationCapabilities> {
  if (generation !== readGeneration()) {
    cache.clear();
    generation = readGeneration();
  }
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

/** Recover the composer's read-only capability check independently of the operator's draft. */
export function loadComposerCapabilities(runtimeBindingId: string, chatId: string, signal: AbortSignal,
  loaded: (value: ConversationCapabilities) => void, failed: (error: unknown) => void): () => void {
  const delays = [1000, 2000, 4000, 8000, 16000];
  let retries = 0;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => clearTimeout(timer);
  signal.addEventListener('abort', cancel, { once: true });

  async function load(refresh: boolean) {
    if (pending || signal.aborted) return;
    cancel();
    pending = true;
    try {
      const value = await conversationCapabilities(runtimeBindingId, chatId, refresh);
      if (!signal.aborted) loaded(value);
    } catch (error) {
      if (signal.aborted) return;
      failed(error);
      const transient = error instanceof TypeError || (error instanceof ApiError && [502, 503, 504].includes(error.status));
      const delay = delays[retries];
      if (transient && delay !== undefined) {
        retries++;
        timer = setTimeout(() => void load(true), delay);
      }
    } finally {
      pending = false;
    }
  }
  void load(false);
  return () => { retries = 0; void load(true); };
}
