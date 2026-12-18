import { UnitResolver } from '../governance/units/unitResolver';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PrismaClient } from '@prisma/client';
import {
  planMessageSlot,
  type MessageSlotAttachment,
  type MessageSlotRef,
  type MessageSlotStep
} from '../../../packages/plugin-sdk/src/message-slot';
import { renderValueTemplate } from '../../../packages/plugin-sdk/src/templates-v2';
import type { OutboundSendResult, SendTextOptions, TransportAdapter, TransportFile } from '../transport/transportTypes';
import { MessageAttachmentStore } from './messageAttachmentStore';

export interface SlotDeliveryDeps {
  db: PrismaClient;
  runtimeBindingId: string;
  whatsAppAccountId: string;
}

/** Send the text, and any files the operator coupled to that message slot. */
export async function sendTextResolvingSlot(input: SlotDeliveryDeps & {
  transport: TransportAdapter;
  sendText: TransportAdapter['sendText'];
  chatId: string;
  text: string;
  options?: SendTextOptions | undefined;
}): Promise<OutboundSendResult> {
  const slot = input.options?.messageSlot;
  if (!slot?.key) return input.sendText(input.chatId, input.text, input.options);
  const store = new MessageAttachmentStore(input.db, input.whatsAppAccountId);
  const profileId = slot.unitId
    ? await new UnitResolver(input.db, input.runtimeBindingId).profileInContext(slot.unitId)
    : null;
  const attachments = await store.slot(slot.key, profileId);
  const mentioned = applyConcreteMentions(input.text);
  const steps = planMessageSlot(mentioned.text, attachments);
  if (steps.length === 0) return {};
  const baseKey = input.options?.idempotencyKey;
  // Attachment-only slots still need a message to carry the reply.
  const attachmentQuoteIndex = steps.some(step => step.role === 'body') ? -1 : steps.findIndex(({ attachment }) =>
    attachment && !['poll', 'event', 'location', 'live-location', 'contacts'].includes(attachment.kind)
  );
  let body: OutboundSendResult = {};
  for (const [index, step] of steps.entries()) {
    const idempotencyKey = baseKey ? `${baseKey}:slot:${index}` : undefined;
    const carriesQuote = step.role === 'body' || index === attachmentQuoteIndex;
    const options = stepOptions(input.options, step, mentioned, idempotencyKey, carriesQuote);
    const result = await sendStep(input, step, options);
    if (step.role === 'body') body = result;
    else if (!body.messageId) body = result;
  }
  return body;
}

export function bindMessageSlotDelivery<T extends TransportAdapter>(transport: T, deps: SlotDeliveryDeps): T {
  // The captured sender must stay the transport we were given. Assigning the
  // wrapper onto that object punches through the chat-archive proxy and replaces
  // the router method the captured sender calls, so every send recurses until
  // the stack overflows and the login code never leaves the process.
  const sendText = transport.sendText.bind(transport);
  const wrapped = (chatId: string, text: string, options?: SendTextOptions) => sendTextResolvingSlot({
    ...deps,
    transport,
    sendText,
    chatId,
    text,
    options
  });
  return new Proxy(transport, {
    get(target, property, receiver) {
      if (property === 'sendText') return wrapped;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as T;
}

async function sendStep(
  input: SlotDeliveryDeps & { transport: TransportAdapter; sendText: TransportAdapter['sendText']; chatId: string },
  step: MessageSlotStep,
  options: SendTextOptions
): Promise<OutboundSendResult> {
  if (!step.attachment) return input.sendText(input.chatId, step.text ?? '', options);
  const attachment = step.attachment;
  const caption = step.caption ? step.text : undefined;
  if (attachment.kind === 'document') {
    return input.transport.sendDocument(input.chatId, await loadFile(input, attachment.mediaId), { ...options, ...(caption ? { caption } : {}) });
  }
  if (attachment.kind === 'sticker') {
    return input.transport.sendMedia(input.chatId, await loadFile(input, attachment.mediaId), { ...options, sticker: true });
  }
  if (attachment.kind === 'sticker-pack') {
    if (!input.transport.sendStickerPack) throw new Error('Sticker packs are unavailable on the linked session.');
    const stickers = [];
    for (const mediaId of attachment.packMediaIds ?? []) stickers.push({ file: await loadFile(input, mediaId) });
    return input.transport.sendStickerPack(input.chatId, {
      id: attachment.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128) || 'stickers',
      name: attachment.packName || 'Stickers',
      stickers
    }, options);
  }
  if (attachment.kind === 'poll') {
    return input.transport.sendPoll(input.chatId, attachment.pollQuestion || 'Poll', attachment.pollOptions ?? [], {
      ...(attachment.pollMultiple ? { allowMultipleAnswers: true } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {})
    });
  }
  if (attachment.kind === 'event') {
    const sent = await input.transport.sendScheduledEvent(input.chatId, {
      title: attachment.eventTitle || 'Event',
      ...(attachment.eventDescription ? { description: attachment.eventDescription } : {}),
      ...(attachment.eventLocation ? { location: attachment.eventLocation } : {}),
      startsAt: new Date(attachment.eventStartsAt || 0),
      ...(attachment.eventEndsAt ? { endsAt: new Date(attachment.eventEndsAt) } : {}),
      timezone: attachment.eventTimezone || 'UTC'
    });
    return sent ?? {};
  }
  if (attachment.kind === 'location' || attachment.kind === 'live-location') {
    if (attachment.kind === 'live-location') throw new Error('The linked WhatsApp session cannot share a live location yet.');
    return operate(input, {
      kind: 'location',
      latitude: attachment.latitude,
      longitude: attachment.longitude,
      ...(attachment.placeName ? { name: attachment.placeName } : {}),
      ...(attachment.address ? { address: attachment.address } : {})
    });
  }
  if (attachment.kind === 'contacts') {
    return operate(input, {
      kind: 'contacts',
      vcards: (attachment.contacts ?? []).map(contact => `BEGIN:VCARD\nVERSION:3.0\nFN:${contact.name.replace(/[\r\n;:\\]/g, ' ')}\nTEL;TYPE=CELL:+${contact.phone.replace(/\D/g, '')}\nEND:VCARD`)
    });
  }
  const file = await loadFile(input, attachment.mediaId);
  return input.transport.sendMedia(input.chatId, file, {
    ...options,
    ...(caption ? { caption } : {}),
    ...(attachment.kind === 'gif' ? { gif: true } : {}),
    ...(attachment.kind === 'voice' ? { voice: true } : {}),
    ...(attachment.viewOnce ? { viewOnce: true } : {})
  });
}

function stepOptions(
  options: SendTextOptions | undefined,
  step: MessageSlotStep,
  mentioned: MentionedText,
  idempotencyKey: string | undefined,
  carriesQuote: boolean
): SendTextOptions {
  const side = step.role !== 'body';
  return {
    ...(options?.requiredProviderId ? { requiredProviderId: options.requiredProviderId } : {}),
    ...(options?.privateDeliveryFallback ? { privateDeliveryFallback: options.privateDeliveryFallback } : {}),
    ...(options?.requiredRemoteChatId ? { requiredRemoteChatId: options.requiredRemoteChatId } : {}),
    ...(options?.waitForServerAck ? { waitForServerAck: true } : {}),
    ...(options?.sensitiveContent ? { sensitiveContent: options.sensitiveContent } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(carriesQuote && options?.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
    ...(carriesQuote && options?.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {}),
    ...(carriesQuote && options?.quotedMessageText ? { quotedMessageText: options.quotedMessageText } : {}),
    ...(!side && options?.urlPreview ? { urlPreview: options.urlPreview } : {}),
    ...(!side && mentioned.mentionedWids?.length ? { mentionedWids: mentioned.mentionedWids } : {}),
    ...(!side && mentioned.mentionAll ? { mentionAll: true } : {}),
    ...(!side && mentioned.groupMentions?.length ? { groupMentions: mentioned.groupMentions } : {}),
    ...(!side && mentioned.inlineMentions ? { inlineMentions: true } : {})
  };
}

interface MentionedText {
  text: string;
  mentionedWids?: string[] | undefined;
  mentionAll?: boolean | undefined;
  inlineMentions?: boolean | undefined;
  groupMentions?: NonNullable<SendTextOptions['groupMentions']> | undefined;
}

function applyConcreteMentions(text: string): MentionedText {
  if (!text.includes('{{mention')) return { text };
  try {
    const fragment = renderValueTemplate(text, { variables: [], mentions: { people: true, groups: true, all: true } }, { displayValues: {} });
    const mentionedWids = new Set<string>();
    const groupMentions = new Map<string, { groupJid: string; groupSubject: string }>();
    let mentionAll = false;
    const rendered = fragment.segments.map(segment => {
      if (segment.kind !== 'mention') return segment.kind === 'text' ? segment.text : '';
      const reference = segment.reference;
      if (reference.kind === 'all') { mentionAll = true; return '@all'; }
      if (reference.kind === 'group') {
        groupMentions.set(reference.id, { groupJid: reference.id, groupSubject: reference.label || reference.id });
        return `@${reference.label || reference.id}`;
      }
      if (reference.kind === 'person' && /^\d+@(c\.us|s\.whatsapp\.net|lid)$/u.test(reference.id)) mentionedWids.add(reference.id);
      return `@${reference.label || reference.id}`;
    }).join('');
    return {
      text: rendered,
      ...(mentionedWids.size ? { mentionedWids: [...mentionedWids].sort(), inlineMentions: true } : {}),
      ...(mentionAll ? { mentionAll: true } : {}),
      ...(groupMentions.size ? { groupMentions: [...groupMentions.values()] } : {})
    };
  } catch {
    return { text };
  }
}

async function loadFile(input: SlotDeliveryDeps, mediaId: string | undefined): Promise<TransportFile> {
  if (!mediaId) throw new Error('A message attachment is missing its file.');
  const row = await input.db.operatorConsoleAttachment.findFirst({ where: { id: mediaId, runtimeBindingId: input.runtimeBindingId } });
  if (!row?.sha256) throw new Error('A message attachment file is no longer available.');
  const buffer = await readFile(row.path);
  if (createHash('sha256').update(buffer).digest('hex') !== row.sha256) throw new Error('A message attachment file changed on disk.');
  return { filename: row.filename, mimeType: row.mimeType, buffer };
}

async function operate(input: { transport: TransportAdapter; chatId: string }, operation: unknown): Promise<OutboundSendResult> {
  const transport = input.transport as TransportAdapter & { operateChat?: (chatId: string, operation: unknown) => Promise<{ providerMessageId?: string } | unknown> };
  if (!transport.operateChat) throw new Error('The linked session cannot send this message.');
  const result = await transport.operateChat(input.chatId, operation) as { providerMessageId?: string };
  return result?.providerMessageId ? { messageId: result.providerMessageId } : {};
}

export function scopeMessageSlot(slot: MessageSlotRef | undefined, unitId?: string | null): MessageSlotRef | undefined {
  if (!slot?.key) return undefined;
  return { key: slot.key, unitId: slot.unitId ?? unitId ?? null };
}
