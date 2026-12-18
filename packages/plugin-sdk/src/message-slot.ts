/** Host-owned attachments for one configured WhatsApp message. */

export const MESSAGE_SLOT_PLACEMENTS = ['coupled', 'before', 'after'] as const;
export type MessageSlotPlacement = (typeof MESSAGE_SLOT_PLACEMENTS)[number];

export const MESSAGE_SLOT_KINDS = [
  'image', 'video', 'gif', 'document', 'sticker', 'sticker-pack',
  'audio', 'voice', 'video-note', 'contacts', 'location', 'live-location',
  'poll', 'event'
] as const;
export type MessageSlotKind = (typeof MESSAGE_SLOT_KINDS)[number];

export interface MessageSlotContact {
  name: string;
  phone: string;
}

/** One file or card coupled to a configured message, or sent on either side of it. */
export interface MessageSlotAttachment {
  id: string;
  kind: MessageSlotKind;
  placement: MessageSlotPlacement;
  mediaId?: string | undefined;
  filename?: string | undefined;
  mimeType?: string | undefined;
  viewOnce?: boolean | undefined;
  latitude?: number | undefined;
  longitude?: number | undefined;
  placeName?: string | undefined;
  address?: string | undefined;
  liveSeconds?: number | undefined;
  pollQuestion?: string | undefined;
  pollOptions?: string[] | undefined;
  pollMultiple?: boolean | undefined;
  eventTitle?: string | undefined;
  eventStartsAt?: string | undefined;
  eventEndsAt?: string | undefined;
  eventDescription?: string | undefined;
  eventLocation?: string | undefined;
  eventTimezone?: string | undefined;
  contacts?: MessageSlotContact[] | undefined;
  packName?: string | undefined;
  packMediaIds?: string[] | undefined;
}

export interface MessageSlotRef {
  /** Catalog message key, or the editor id of a localized WhatsApp message. */
  key: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | null | undefined;
}

/** WhatsApp caption limit for a photo, video, GIF, or document. */
export const MESSAGE_SLOT_CAPTION_LIMIT = 1024;

const CAPTION_KINDS = new Set<MessageSlotKind>(['image', 'video', 'gif', 'document', 'live-location']);

export function messageSlotPlacements(attachment: Pick<MessageSlotAttachment, 'kind' | 'viewOnce'>): MessageSlotPlacement[] {
  if (attachment.kind === 'video-note' || attachment.viewOnce && attachment.kind === 'voice') return ['before', 'after'];
  if (attachment.viewOnce && (attachment.kind === 'image' || attachment.kind === 'video')) return ['coupled', 'before', 'after'];
  if (CAPTION_KINDS.has(attachment.kind)) return ['coupled', 'before', 'after'];
  return ['before', 'after'];
}

export function messageSlotPlacementAllowed(attachment: Pick<MessageSlotAttachment, 'kind' | 'viewOnce' | 'placement'>): boolean {
  return messageSlotPlacements(attachment).includes(attachment.placement);
}

export interface MessageSlotStep {
  role: 'before' | 'body' | 'after';
  attachment?: MessageSlotAttachment | undefined;
  /** Caption or text carried by this step. Absent when the step has no text. */
  text?: string | undefined;
  caption: boolean;
}

/**
 * Order a slot for delivery.
 * Photos and videos that share Coupled become one run: the first carries the
 * text when it fits in a caption, and the rest follow with no caption.
 * A view-once item, a document, or a live location keeps the caption alone.
 * A sticker, voice note, poll, event, contact, pin, pack, or video note never
 * carries the text. Text longer than a caption stays its own message and the
 * coupled items follow it.
 */
export function planMessageSlot(text: string, attachments: readonly MessageSlotAttachment[]): MessageSlotStep[] {
  const normalized = attachments.map(attachment => (
    messageSlotPlacementAllowed(attachment) ? attachment : { ...attachment, placement: 'after' as const }
  ));
  const before = normalized.filter(attachment => attachment.placement === 'before');
  const coupled = normalized.filter(attachment => attachment.placement === 'coupled');
  const after = normalized.filter(attachment => attachment.placement === 'after');
  const bodyText = text.trim();
  const captionFits = bodyText.length > 0 && bodyText.length <= MESSAGE_SLOT_CAPTION_LIMIT;
  const exclusive = captionFits ? [...coupled].reverse().find(attachment => !sharesCaption(attachment)) : undefined;
  const album = !exclusive && captionFits ? coupled.filter(sharesCaption) : [];
  const coupledBody = exclusive ? [exclusive] : album;
  const used = new Set(coupledBody);
  const displaced = coupled.filter(attachment => !used.has(attachment));
  const steps: MessageSlotStep[] = [];
  for (const attachment of before) steps.push({ role: 'before', attachment, caption: false });
  if (coupledBody.length > 0 && captionFits) {
    const [first, ...rest] = coupledBody;
    steps.push({ role: 'body', attachment: first, text: bodyText, caption: true });
    for (const attachment of rest) steps.push({ role: 'body', attachment, caption: false });
    for (const attachment of [...displaced, ...after]) steps.push({ role: 'after', attachment, caption: false });
    return steps;
  }
  if (bodyText) steps.push({ role: 'body', text: bodyText, caption: false });
  for (const attachment of [...coupled, ...after]) steps.push({ role: 'after', attachment, caption: false });
  return steps;
}

function sharesCaption(attachment: MessageSlotAttachment): boolean {
  return !attachment.viewOnce && (attachment.kind === 'image' || attachment.kind === 'video' || attachment.kind === 'gif');
}
