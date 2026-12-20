import { z } from 'zod';

export const CHAT_EVENT_MAX_BYTES = 1024;
export const CHAT_EVENT_ID_MAX_LENGTH = 200;

// A direct chat can be addressed by the author's phone number. Only group IDs
// and opaque LIDs can cross the hint channel as-is.
export const publicChatEventId = /^(?:[\w-]+@g\.us|\d+@(?:hosted\.)?lid)$/u;
const wireChatId = z.string().max(CHAT_EVENT_ID_MAX_LENGTH)
  .refine(id => publicChatEventId.test(id) || /^sha256:[a-f0-9]{64}$/u.test(id));

export const chatEventSchema = z.object({
  v: z.literal(1),
  bindingId: z.string().min(1).max(CHAT_EVENT_ID_MAX_LENGTH),
  chatId: wireChatId,
  kind: z.enum(['message', 'receipt', 'state', 'presence', 'message-state'])
}).strict();

// A binding-wide thumbnail invalidation uses the existing state hint.
export const archiveAvatarHintId = 'archive-avatar@g.us';
export const chatResync = { kind: 'resync' } as const;
export type ChatEvent = z.infer<typeof chatEventSchema>;
export type ChatEventHint = ChatEvent | typeof chatResync;

export function parseChatEvent(payload: string): ChatEvent | undefined {
  if (payload.length > CHAT_EVENT_MAX_BYTES) return;
  try {
    const parsed = chatEventSchema.safeParse(JSON.parse(payload));
    if (parsed.success) return parsed.data;
  } catch {
    // Invalid JSON is discarded.
  }
}
