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

export const chatOrganizationCollections = ['favorites', 'lists'] as const;
const actionAt = z.number().int().nonnegative().safe();
export const chatOrganizationActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('favorites'), at: actionAt, chats: z.array(address).max(20_000) }),
  z.object({ kind: z.literal('list'), at: actionAt, id: address, name: z.string().max(200).nullable(),
    businessLabel: z.object({ name: z.string().min(1).max(200), color: z.number().int().nullable() }).optional() }),
  z.object({ kind: z.literal('membership'), at: actionAt, id: address, chatId: address, member: z.boolean() })
]);

export const chatOrganizationSnapshotSchema = z.object({
  collection: z.enum(chatOrganizationCollections),
  version: z.string().regex(/^[1-9]\d{0,19}$/),
  startedAt: actionAt,
  businessLabels: z.boolean().optional(),
  actions: z.array(chatOrganizationActionSchema)
}).refine(value => value.actions.every(action => (action.kind === 'favorites') === (value.collection === 'favorites')));

export type ChatOrganizationAction = z.infer<typeof chatOrganizationActionSchema>;
export type ChatOrganizationSnapshot = z.infer<typeof chatOrganizationSnapshotSchema>;
export type ChatOrganizationCollection = typeof chatOrganizationCollections[number];

export type GroupMessageSent = z.infer<typeof groupMessageSentSchema>;
export type ChatReceipt = z.infer<typeof chatReceiptSchema>;
export type ChatStateObservation = z.infer<typeof chatStateObservationSchema>;
export const chatPresenceSchema = z.object({
  chatId: address,
  participant: address,
  kind: z.enum(['typing', 'recording', 'paused', 'online', 'offline']),
  lastSeen: time.optional()
});

export type ChatPresence = z.infer<typeof chatPresenceSchema>;

export const messageStarSchema = z.object({
  chatId: z.string().min(1).max(200),
  stanzaId: z.string().min(1).max(160),
  fromMe: z.boolean(),
  starred: z.boolean(),
  at: z.string().datetime({ offset: true })
});

export type MessageStar = z.infer<typeof messageStarSchema>;

export interface ChatStateObserver {
  onMessageStar?(observation: MessageStar): Promise<void>;
  onPresence?(presence: ChatPresence): void;
  onReceipts(receipts: ChatReceipt[]): Promise<void>;
  onGroupMessageSent(sent: GroupMessageSent): Promise<void>;
  onState(observations: ChatStateObservation[]): Promise<void>;
  onOrganization?(observation: ChatOrganizationAction[] | ChatOrganizationSnapshot): Promise<void>;
}
