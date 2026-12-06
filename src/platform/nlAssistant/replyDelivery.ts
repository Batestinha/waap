import { z } from 'zod';

/**
 * What the assistant sends with its reply besides text: a quick poll, a sticker from the bot's favourites (one, or a
 * pack), a sticker made from a photo in the conversation, a photo, video or file already in the conversation, or a
 * file it writes. Never an event card: events are announced by Event Manager, through its own tools.
 */
export const ASSISTANT_REPLY_DELIVERY_JSON_MAX_CHARACTERS = 60_000;
export const ASSISTANT_REPLY_FILE_MAX_CHARACTERS = 50_000;

const favoriteId = z.string().regex(/^[a-f0-9]{64}$/);
const messageId = z.string().trim().min(1).max(200);
const distinct = (values: readonly string[]) => new Set(values.map((value) => value.toLocaleLowerCase())).size === values.length;

export const ASSISTANT_REPLY_FILE_FORMATS = {
  csv: { mimeType: 'text/csv', extension: 'csv' },
  markdown: { mimeType: 'text/markdown', extension: 'md' },
  json: { mimeType: 'application/json', extension: 'json' },
  calendar: { mimeType: 'text/calendar', extension: 'ics' },
  text: { mimeType: 'text/plain', extension: 'txt' }
} as const;

export const assistantReplyDeliverySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('poll'),
    question: z.string().trim().min(1).max(255),
    options: z.array(z.string().trim().min(1).max(100)).min(2).max(12).refine(distinct, 'Poll options must differ'),
    multipleAnswers: z.boolean().default(false)
  }).strict(),
  z.object({ kind: z.literal('sticker'), favoriteId }).strict(),
  z.object({
    kind: z.literal('sticker_pack'),
    name: z.string().trim().min(1).max(60),
    favoriteIds: z.array(favoriteId).min(2).max(30).refine((ids) => new Set(ids).size === ids.length, 'Stickers must differ')
  }).strict(),
  z.object({ kind: z.literal('make_sticker'), messageId }).strict(),
  z.object({ kind: z.literal('media'), messageId, caption: z.string().trim().min(1).max(1000).optional() }).strict(),
  /** A contact card for the phone numbers in a message of this conversation; never a number from anywhere else. */
  z.object({ kind: z.literal('contact'), messageId, name: z.string().trim().min(1).max(100).optional() }).strict(),
  z.object({
    kind: z.literal('file'),
    format: z.enum(['csv', 'markdown', 'json', 'calendar', 'text']),
    name: z.string().trim().min(1).max(80).regex(/^[^/\\\0<>:"|?*]+$/),
    content: z.string().min(1).max(ASSISTANT_REPLY_FILE_MAX_CHARACTERS)
  }).strict()
]);

export type AssistantReplyDelivery = z.infer<typeof assistantReplyDeliverySchema>;

/** A malformed delivery is dropped: the text reply still goes out. */
export function parseAssistantReplyDelivery(value: unknown): AssistantReplyDelivery | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const parsed = assistantReplyDeliverySchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The file name a written file is sent under: the model's name with the format's extension. */
export function assistantReplyFileName(delivery: Extract<AssistantReplyDelivery, { kind: 'file' }>): string {
  const extension = ASSISTANT_REPLY_FILE_FORMATS[delivery.format].extension;
  const base = delivery.name.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim() || 'file';
  return `${base}.${extension}`;
}

export const ASSISTANT_REPLY_DELIVERY_PROMPT = [
  'deliveryJson is null unless one native message makes the reply better; it then holds one JSON object, sent after your text, which still says what you sent.',
  '{"kind":"poll","question":"…","options":["…","…"],"multipleAnswers":false} when a group should decide or show preferences (2 to 12 options). It is a plain WhatsApp poll; for a poll with a deadline, reminders or announced results, use the poll plugin\'s actions instead.',
  '{"kind":"sticker","favoriteId":"…"} only when a sticker adds tone the text cannot, at most one per reply; pick it from assistant.stickers.favorites by its emojis. {"kind":"sticker_pack","name":"…","favoriteIds":["…"]} only when asked for several stickers or a pack.',
  '{"kind":"make_sticker","messageId":"…"} turns a photo or sticker in this conversation (the message you answer, the quoted message or a recent one, by waMsgId) into a new sticker, when asked.',
  '{"kind":"media","messageId":"…","caption":"…"} sends again a photo, video, voice note or document from this conversation, when asked to show or share it.',
  '{"kind":"file","format":"csv|markdown|json|calendar|text","name":"…","content":"…"} when asked for a file, or when a long table reads better as a spreadsheet (at most 50,000 characters).',
  '{"kind":"contact","messageId":"…","name":"…"} sends a contact card, when asked for someone\'s or a place\'s contact, for the phone numbers in one message of this conversation (by waMsgId): a contact card there is sent again with the numbers it writes with a country code; for a text message give the name the card shows, and only numbers written there with their country code (+…) are used. Never a number from anywhere else.',
  'Never send an event card yourself: to create or announce an event, use Event Manager\'s actions.'
].join(' ');
