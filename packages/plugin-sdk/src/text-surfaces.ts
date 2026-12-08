/**
 * Core API 0.3.73: where a plugin's text ends up in WhatsApp, and WhatsApp's own length limit there.
 *
 * A text setting names its surface (`ui.textSurface`, or `surface` in a builder's text capabilities), so the console's
 * text builders count the rendered preview against that limit, and the plugin fits what it sends with
 * `fitWhatsAppText`. Lengths are Unicode code points, as WhatsApp's character-limit plugin and the transport count them
 * (poll-contract.ts; the daemon's utf8.RuneCountInString).
 *
 * Evidence for the numbers: polls as in poll-contract.ts (WhatsApp Web's AB props); group and channel names 100 and
 * descriptions 2048 as WhatsApp Web's group and newsletter editors cap them (WABP's own channel.create and the group
 * plugins already used them); captions 1024 (message-slot.ts); a text message 65536.
 */
export const WHATSAPP_TEXT_SURFACE_IDS = [
  'message',
  'caption',
  'group-name',
  'group-description',
  'community-name',
  'community-description',
  'channel-name',
  'channel-description',
  'poll-question',
  'poll-option',
  'contact-name'
] as const;

export type WhatsAppTextSurface = (typeof WHATSAPP_TEXT_SURFACE_IDS)[number];

export interface WhatsAppTextSurfaceLimit {
  /** What the operator reads next to the counter, e.g. "WhatsApp group name". */
  label: string;
  maxCodepoints: number;
}

export const WHATSAPP_TEXT_SURFACES: Readonly<Record<WhatsAppTextSurface, Readonly<WhatsAppTextSurfaceLimit>>> = Object.freeze({
  message: { label: 'WhatsApp message', maxCodepoints: 65536 },
  caption: { label: 'WhatsApp caption', maxCodepoints: 1024 },
  'group-name': { label: 'WhatsApp group name', maxCodepoints: 100 },
  'group-description': { label: 'WhatsApp group description', maxCodepoints: 2048 },
  'community-name': { label: 'WhatsApp community name', maxCodepoints: 100 },
  'community-description': { label: 'WhatsApp community description', maxCodepoints: 2048 },
  'channel-name': { label: 'WhatsApp channel name', maxCodepoints: 100 },
  'channel-description': { label: 'WhatsApp channel description', maxCodepoints: 2048 },
  'poll-question': { label: 'WhatsApp poll question', maxCodepoints: 255 },
  'poll-option': { label: 'WhatsApp poll option', maxCodepoints: 100 },
  'contact-name': { label: 'WhatsApp contact name', maxCodepoints: 100 }
});

export function isWhatsAppTextSurface(value: unknown): value is WhatsAppTextSurface {
  return typeof value === 'string' && (WHATSAPP_TEXT_SURFACE_IDS as readonly string[]).includes(value);
}

export function whatsAppTextLimit(surface: WhatsAppTextSurface): number {
  return WHATSAPP_TEXT_SURFACES[surface].maxCodepoints;
}

/** WhatsApp's length of a text: Unicode code points (an emoji with a skin tone counts 2, as in WhatsApp). */
export function whatsAppTextLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

export function whatsAppTextFits(text: string, surface: WhatsAppTextSurface | number): boolean {
  return whatsAppTextLength(text) <= (typeof surface === 'number' ? surface : whatsAppTextLimit(surface));
}

function graphemes(text: string): string[] {
  const Segmenter = (Intl as unknown as { Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => {
    segment(input: string): Iterable<{ segment: string }>;
  } }).Segmenter;
  if (Segmenter) return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
  return Array.from(text);
}

/**
 * The text as WhatsApp keeps it on the surface: unchanged when it fits; otherwise cut at a whole character (an emoji
 * is never split) before the limit, trailing spaces dropped, and an ellipsis added so the cut shows.
 */
export function fitWhatsAppText(text: string, surface: WhatsAppTextSurface | number, options: { ellipsis?: string } = {}): string {
  const limit = typeof surface === 'number' ? surface : whatsAppTextLimit(surface);
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('A WhatsApp text limit is a positive whole number');
  if (whatsAppTextLength(text) <= limit) return text;
  const ellipsis = options.ellipsis ?? '…';
  const room = Math.max(0, limit - whatsAppTextLength(ellipsis));
  let kept = '';
  let length = 0;
  for (const part of graphemes(text)) {
    const size = whatsAppTextLength(part);
    if (length + size > room) break;
    kept += part;
    length += size;
  }
  const trimmed = kept.replace(/\s+$/u, '');
  return whatsAppTextLength(trimmed + ellipsis) <= limit ? trimmed + ellipsis : trimmed;
}
