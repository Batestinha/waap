import { z } from 'zod';

const address = z.string().min(1).max(200);
const time = z.string().datetime({ offset: true });
export const chatReceiptSchema = z.object({
  chatId: address,
  messageIds: z.array(z.string().min(1).max(200)).min(1).max(1024),
  participant: address,
  // Local address mapping can become available after an earlier receipt.
  participantAlias: address.optional(),
  type: z.enum(['delivered', 'read', 'played']),
  at: time
});

export const chatStateObservationSchema = z.object({
  chatId: address,
  at: time,
  fromFullSync: z.boolean(),
  snapshot: z.literal(true).optional(),
  readThroughAt: time.optional(),
  markedUnread: z.boolean().optional(),
  seededUnread: z.number().int().nonnegative().max(2147483647).optional(),
  pinned: z.boolean().optional(),
  mutedUntil: time.nullable().optional(),
  archived: z.boolean().optional()
});

export const groupMessageSentSchema = z.object({
  chatId: address.refine(id => id.endsWith('@g.us')),
  messageId: address,
  recipientCount: z.number().int().nonnegative().max(2147483647)
});

export type GroupMessageSent = z.infer<typeof groupMessageSentSchema>;
export type ChatReceipt = z.infer<typeof chatReceiptSchema>;
export type ChatStateObservation = z.infer<typeof chatStateObservationSchema>;
export interface ChatStateObserver {
  onReceipts(receipts: ChatReceipt[]): Promise<void>;
  onGroupMessageSent(sent: GroupMessageSent): Promise<void>;
  onState(observations: ChatStateObservation[]): Promise<void>;
}
