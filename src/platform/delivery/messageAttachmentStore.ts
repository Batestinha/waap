import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  MESSAGE_SLOT_KINDS,
  MESSAGE_SLOT_PLACEMENTS,
  messageSlotPlacementAllowed,
  type MessageSlotAttachment
} from '../../../packages/plugin-sdk/src/message-slot';

const contactSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(1).max(40)
}).strict();

export const messageSlotAttachmentSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(MESSAGE_SLOT_KINDS),
  placement: z.enum(MESSAGE_SLOT_PLACEMENTS),
  mediaId: z.string().uuid().optional(),
  filename: z.string().max(255).optional(),
  mimeType: z.string().max(120).optional(),
  viewOnce: z.boolean().optional(),
  latitude: z.number().gte(-90).lte(90).optional(),
  longitude: z.number().gte(-180).lte(180).optional(),
  placeName: z.string().max(200).optional(),
  address: z.string().max(300).optional(),
  liveSeconds: z.number().int().positive().max(86400).optional(),
  pollQuestion: z.string().trim().min(1).max(256).optional(),
  pollOptions: z.array(z.string().trim().min(1).max(100)).max(12).optional(),
  pollMultiple: z.boolean().optional(),
  eventTitle: z.string().trim().min(1).max(200).optional(),
  eventStartsAt: z.string().datetime().optional(),
  eventEndsAt: z.string().datetime().optional(),
  eventDescription: z.string().max(2000).optional(),
  eventLocation: z.string().max(200).optional(),
  eventTimezone: z.string().min(1).max(80).optional(),
  contacts: z.array(contactSchema).max(20).optional(),
  packName: z.string().trim().min(1).max(128).optional(),
  packMediaIds: z.array(z.string().uuid()).max(60).optional()
}).strict();

const storedSchema = z.object({
  version: z.literal(1),
  slots: z.record(z.string().min(1).max(400), z.array(messageSlotAttachmentSchema).max(30))
}).strict();

export type StoredMessageAttachments = z.infer<typeof storedSchema>;

export function deliveryAttachmentSettingKey(profileId?: string | null): string {
  return `i18n.deliveryAttachments:${encodeURIComponent(profileId ?? '')}`;
}

export function assertDeliverableAttachment(attachment: MessageSlotAttachment): void {
  if (!messageSlotPlacementAllowed(attachment)) {
    throw Object.assign(new Error(`${attachment.kind} cannot be coupled with the message text.`), { statusCode: 400 });
  }
  if (attachment.kind === 'live-location') {
    throw Object.assign(new Error('The linked WhatsApp session cannot share a live location yet. Use a location pin.'), { statusCode: 400 });
  }
  const needsFile = ['image', 'video', 'gif', 'document', 'sticker', 'audio', 'voice', 'video-note'].includes(attachment.kind);
  if (needsFile && !attachment.mediaId) throw Object.assign(new Error('Choose a file for this attachment.'), { statusCode: 400 });
  if (attachment.kind === 'sticker-pack' && (!attachment.packName || !attachment.packMediaIds?.length)) {
    throw Object.assign(new Error('A sticker pack needs a name and at least one sticker.'), { statusCode: 400 });
  }
  if ((attachment.kind === 'location') && (attachment.latitude === undefined || attachment.longitude === undefined)) {
    throw Object.assign(new Error('A location needs a latitude and longitude.'), { statusCode: 400 });
  }
  if (attachment.kind === 'contacts' && !attachment.contacts?.length) {
    throw Object.assign(new Error('Add at least one contact card.'), { statusCode: 400 });
  }
  if (attachment.kind === 'poll' && (!attachment.pollQuestion || (attachment.pollOptions?.length ?? 0) < 2)) {
    throw Object.assign(new Error('A poll needs a question and at least two options.'), { statusCode: 400 });
  }
  if (attachment.kind === 'event' && (!attachment.eventTitle || !attachment.eventStartsAt)) {
    throw Object.assign(new Error('An event needs a title and a start time.'), { statusCode: 400 });
  }
}

export class MessageAttachmentStore {
  constructor(private readonly db: PrismaClient, private readonly whatsAppAccountId: string) {}

  async read(profileId?: string | null): Promise<StoredMessageAttachments> {
    const row = await this.db.runtimeSetting.findUnique({
      where: { whatsAppAccountId_key: { whatsAppAccountId: this.whatsAppAccountId, key: deliveryAttachmentSettingKey(profileId) } }
    });
    if (!row) return { version: 1, slots: {} };
    return storedSchema.parse(row.valueJson);
  }

  /** Scope entries replace the account entry for the same slot. A missing scope slot inherits. */
  async effective(profileId?: string | null): Promise<Record<string, MessageSlotAttachment[]>> {
    const account = await this.read(null);
    if (!profileId) return account.slots;
    const scoped = await this.read(profileId);
    return { ...account.slots, ...scoped.slots };
  }

  async slot(key: string, profileId?: string | null): Promise<MessageSlotAttachment[]> {
    if (profileId) {
      const scoped = await this.read(profileId);
      if (Object.hasOwn(scoped.slots, key)) return scoped.slots[key] ?? [];
    }
    const account = await this.read(null);
    return account.slots[key] ?? [];
  }

  async saveSlot(profileId: string | null, slotKey: string, attachments: MessageSlotAttachment[], runtimeBindingId?: string): Promise<MessageSlotAttachment[]> {
    const parsed = z.array(messageSlotAttachmentSchema).max(30).parse(attachments);
    for (const attachment of parsed) assertDeliverableAttachment(attachment);
    const current = await this.read(profileId);
    const previousIds = mediaIds(current.slots[slotKey] ?? []);
    const slots = { ...current.slots, [slotKey]: parsed };
    const valueJson = storedSchema.parse({ version: 1, slots }) as unknown as Prisma.InputJsonObject;
    const key = deliveryAttachmentSettingKey(profileId);
    await this.db.runtimeSetting.upsert({
      where: { whatsAppAccountId_key: { whatsAppAccountId: this.whatsAppAccountId, key } },
      create: {
        whatsAppAccountId: this.whatsAppAccountId,
        key,
        description: 'Files, stickers, and cards coupled to configured WhatsApp messages.',
        restartRequirement: 'NO_RESTART',
        valueJson
      },
      update: { valueJson }
    });
    if (runtimeBindingId) await this.releaseDroppedMedia(runtimeBindingId, previousIds);
    return parsed;
  }

  /** A file dropped from every slot expires with the ordinary upload window. */
  private async releaseDroppedMedia(runtimeBindingId: string, previousIds: string[]): Promise<void> {
    if (!previousIds.length) return;
    const rows = await this.db.runtimeSetting.findMany({
      where: { whatsAppAccountId: this.whatsAppAccountId, key: { startsWith: 'i18n.deliveryAttachments:' } },
      select: { valueJson: true }
    });
    const used = new Set<string>();
    for (const row of rows) {
      const parsed = storedSchema.safeParse(row.valueJson);
      if (!parsed.success) continue;
      for (const attachments of Object.values(parsed.data.slots)) {
        for (const id of mediaIds(attachments)) used.add(id);
      }
    }
    const dropped = previousIds.filter(id => !used.has(id));
    if (!dropped.length) return;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await this.db.operatorConsoleAttachment.updateMany({
      where: { id: { in: dropped }, runtimeBindingId, expiresAt: { gt: new Date('2098-01-01T00:00:00.000Z') } },
      data: { expiresAt }
    });
  }
}

function mediaIds(attachments: readonly MessageSlotAttachment[]): string[] {
  return attachments.flatMap(attachment => [attachment.mediaId, ...(attachment.packMediaIds ?? [])].filter((id): id is string => Boolean(id)));
}
