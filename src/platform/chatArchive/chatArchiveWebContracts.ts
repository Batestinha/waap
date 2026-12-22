import { z } from 'zod';

/** Shared browser/BFF/WABP wire contract. IDs are opaque archive IDs, never WhatsApp addresses. */
export const chatArchiveWebIdSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/u);
const date = z.string().datetime();
// The signed-in person. accountId is their account at the issuer's service; Topomare's site sends the same value
// as topomareUserId (a UUID), which stays accepted.
const actor = z.object({ issuer: z.string().url().max(512), subject: z.string().min(1).max(160),
  accountId: z.string().min(1).max(255).optional(), topomareUserId: z.string().uuid().optional() }).strict()
  .refine(value => Boolean(value.accountId ?? value.topomareUserId), { message: 'actor needs accountId (or topomareUserId)' });
export const chatArchiveWebSelectionSchema = z.union([
  z.object({ unitId: chatArchiveWebIdSchema }).strict(),
  z.object({ personal: z.literal(true) }).strict()
]);
const base = { schemaVersion: z.literal(1), actor };
const selected = { ...base, selection: chatArchiveWebSelectionSchema };
const filters = { query: z.string().trim().max(300).optional(), since: date.optional(), until: date.optional() };
const ordering = { order: z.enum(['asc', 'desc']).optional() };
const presentation = { presentation: z.enum(['document', 'embedded']).optional(), locale: z.enum(['en', 'pt-PT']).optional(),
  deferredMedia: z.literal(true).optional(), knownRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), snapshot: date.optional() };
const page = { pageSize: z.number().int().min(1).max(100).optional(), cursor: z.string().min(1).max(2048).optional() };
export const chatArchiveWebRequestSchema = z.discriminatedUnion('op', [
  z.object({ ...base, op: z.literal('catalog') }).strict(),
  z.object({ ...selected, op: z.literal('chats'), chatId: chatArchiveWebIdSchema.optional(), ...filters, ...page, status: z.enum(['all', 'active', 'retired']).optional() }).strict(),
  z.object({ ...selected, op: z.literal('avatars'), chatIds: z.array(chatArchiveWebIdSchema).min(1).max(80) }).strict(),
  z.object({ ...selected, op: z.literal('messages'), chatId: chatArchiveWebIdSchema, ...filters, ...page, ...ordering }).strict(),
  z.object({ ...selected, op: z.literal('view'), chatId: chatArchiveWebIdSchema, ...filters, ...page, ...ordering, ...presentation, includeMediaTotal: z.literal(true).optional(), includeTimelineEvents: z.literal(true).optional() }).strict(),
  z.object({ ...selected, op: z.literal('media-view'), chatId: chatArchiveWebIdSchema, ...filters, ...page, ...ordering, ...presentation }).strict(),
  z.object({ ...selected, op: z.literal('message'), chatId: chatArchiveWebIdSchema, messageId: chatArchiveWebIdSchema, locale: z.enum(['en', 'pt-PT']).optional() }).strict(),
  z.object({ ...selected, op: z.literal('send-sticker'), chatId: chatArchiveWebIdSchema, messageId: chatArchiveWebIdSchema, locale: z.enum(['en', 'pt-PT']).optional() }).strict(),
  z.object({ ...selected, op: z.literal('send-sticker-pack'), chatId: chatArchiveWebIdSchema, messageId: chatArchiveWebIdSchema, locale: z.enum(['en', 'pt-PT']).optional(), mediaIds: z.array(chatArchiveWebIdSchema).min(1).max(60).optional() }).strict(),
  z.object({ ...selected, op: z.literal('locate-message'), chatId: chatArchiveWebIdSchema, messageId: chatArchiveWebIdSchema,
    ...ordering, pageSize: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ ...selected, op: z.literal('locate-page'), chatId: chatArchiveWebIdSchema,
    section: z.enum(['messages', 'media']), page: z.number().int().min(1).max(1_000_000),
    ...filters, ...ordering, pageSize: z.number().int().min(1).max(100).optional(), snapshot: date.optional() }).strict(),
  z.object({ ...selected, op: z.literal('media'), chatId: chatArchiveWebIdSchema, mediaId: chatArchiveWebIdSchema }).strict(),
  z.object({ ...selected, op: z.literal('export'), chatId: chatArchiveWebIdSchema, ...filters, locale: z.enum(['en', 'pt-PT']).optional(), format: z.enum(['html', 'pdf']) }).strict()
]);
export type ChatArchiveWebRequest = z.infer<typeof chatArchiveWebRequestSchema>;
export type ChatArchiveWebActor = ChatArchiveWebRequest['actor'];
export type ChatArchiveWebSelection = z.infer<typeof chatArchiveWebSelectionSchema>;

/** Private Platform-to-WABP envelope. Evidence never enters browser requests or cursors. */
export const chatArchiveBackendAuthorizationSchema = z.object({
  installationId: z.string().min(1).max(255).regex(/^[A-Za-z0-9._-]+$/u),
  identityIds: z.array(z.string().min(1).max(512)).max(128),
  unitIds: z.array(chatArchiveWebIdSchema).max(1024),
  expiresAt: date,
}).strict();
export const chatArchiveBackendRequestSchema = z.object({
  schemaVersion: z.literal(2),
  request: chatArchiveWebRequestSchema,
  authorization: chatArchiveBackendAuthorizationSchema,
}).strict();
export type ChatArchiveBackendAuthorization = z.infer<typeof chatArchiveBackendAuthorizationSchema>;
export type ChatArchiveBackendRequest = z.infer<typeof chatArchiveBackendRequestSchema>;


const pageInfo = z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean(),
  previousCursor: z.string().nullable().optional(), hasPreviousPage: z.boolean().optional(), snapshot: date.optional() }).strict();
export const chatArchiveWebMediaSchema = z.object({
  id: chatArchiveWebIdSchema, mimeType: z.string(), filename: z.string().optional(), sizeBytes: z.number().int().nonnegative().optional()
}).strict();
// Only public display data; raw payloads, transport IDs, addresses and diagnostic metadata never cross this boundary.
export const chatArchiveWebObjectViewSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('poll'), question: z.string(), totalVoters: z.number().int(), options: z.array(z.object({ id: z.string(), name: z.string(), voteCount: z.number().int() }).strict()) }).strict(),
  z.object({ kind: z.literal('event'), title: z.string(), description: z.string().optional(), startsAt: date.optional(), endsAt: date.optional(), cancelled: z.boolean(), location: z.object({ latitude: z.number(), longitude: z.number(), name: z.string().optional(), address: z.string().optional() }).strict().optional(), rsvp: z.object({ going: z.number().int(), notGoing: z.number().int(), maybe: z.number().int() }).strict().optional() }).strict(),
  z.object({ kind: z.literal('location'), latitude: z.number(), longitude: z.number(), name: z.string().optional(), address: z.string().optional(), live: z.boolean() }).strict(),
  z.object({ kind: z.literal('contacts'), contacts: z.array(z.object({ displayName: z.string().optional(), phones: z.array(z.string()) }).strict()) }).strict(),
  z.object({ kind: z.literal('interactive_response'), label: z.string() }).strict(),
  z.object({
    kind: z.literal('sticker_pack'),
    name: z.string().optional(),
    publisher: z.string().optional(),
    stickerCount: z.number().int().nonnegative(),
    thumbnailMediaId: chatArchiveWebIdSchema.optional(),
    stickers: z.array(z.object({
      mediaId: chatArchiveWebIdSchema.optional(),
      emoji: z.string().optional(),
      animated: z.boolean().optional(),
      lottie: z.boolean().optional()
    }).strict())
  }).strict(),
  z.object({ kind: z.literal('video_note') }).strict(),
  z.object({
    kind: z.literal('prompt'),
    controlType: z.enum(['buttons', 'list', 'template', 'interactive']),
    title: z.string().optional(),
    text: z.string().optional(),
    footer: z.string().optional(),
    actionLabel: z.string().optional(),
    options: z.array(z.string())
  }).strict(),
  z.object({
    kind: z.literal('group_invite'),
    groupName: z.string().optional(),
    caption: z.string().optional(),
    thumbnailMediaId: chatArchiveWebIdSchema.optional()
  }).strict(),
  z.object({
    kind: z.literal('call_log'),
    callType: z.enum(['voice', 'video']),
    outcome: z.string().optional(),
    durationSeconds: z.number().int().nonnegative().optional()
  }).strict(),
  z.object({
    kind: z.literal('scheduled_call'),
    title: z.string().optional(),
    scheduledAt: date.optional()
  }).strict(),
  z.object({
    kind: z.literal('product'),
    title: z.string().optional(),
    description: z.string().optional(),
    price: z.string().optional()
  }).strict(),
  z.object({
    kind: z.literal('order'),
    title: z.string().optional(),
    message: z.string().optional(),
    itemCount: z.number().int().nonnegative().optional(),
    status: z.string().optional(),
    price: z.string().optional(),
    thumbnailMediaId: chatArchiveWebIdSchema.optional()
  }).strict()
]);
export const chatArchiveWebMessageSchema = z.object({
  id: chatArchiveWebIdSchema, chatId: chatArchiveWebIdSchema, sentAt: date,
  author: z.object({ name: z.string() }).strict(), fromMe: z.boolean(), type: z.string(), text: z.string(), textTruncated: z.boolean(),
  media: z.array(chatArchiveWebMediaSchema),
  reply: z.object({ messageId: chatArchiveWebIdSchema, text: z.string(), authorName: z.string() }).strict().optional(),
  objectView: chatArchiveWebObjectViewSchema.optional()
}).strict();
export const chatArchiveWebChatSchema = z.object({
  section: z.object({ id: z.string().min(1).max(200), label: z.string().min(1).max(120),
    labelPt: z.string().min(1).max(120).optional(), order: z.number().int().nonnegative() }).strict().optional(),
  avatarDataUrl: z.string().max(400000).regex(/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/u).optional(), id: chatArchiveWebIdSchema, title: z.string(), kind: z.enum(['group', 'personal']), retired: z.boolean(), community: z.object({ id: chatArchiveWebIdSchema, title: z.string(), avatarDataUrl: z.string().max(400000).regex(/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/u).optional() }).strict().optional(), lastMessage: z.object({ sentAt: date, authorName: z.string(), text: z.string().max(200), type: z.string() }).strict().optional(), messageCount: z.number().int().nonnegative(), firstMessageAt: date.nullable(), lastMessageAt: date.nullable()
}).strict();
export const chatArchiveWebCatalogSchema = z.object({ schemaVersion: z.literal(1), units: z.array(z.object({ id: chatArchiveWebIdSchema, name: z.string() }).strict()), personal: z.object({ available: z.boolean() }).strict() }).strict();
export const chatArchiveWebChatsSchema = z.object({ schemaVersion: z.literal(1), items: z.array(chatArchiveWebChatSchema), pageInfo }).strict();
export const chatArchiveWebAvatarsSchema = z.object({
  schemaVersion: z.literal(1),
  avatars: z.array(z.object({
    id: chatArchiveWebIdSchema,
    avatarDataUrl: chatArchiveWebChatSchema.shape.avatarDataUrl,
    communityAvatarDataUrl: chatArchiveWebChatSchema.shape.avatarDataUrl
  }).strict()).max(80)
}).strict();
export const chatArchiveWebActivitySchema = z.object({
  at: date,
  key: z.string().min(1).max(200)
}).strict();
export const chatArchiveWebMessagesSchema = z.object({
  schemaVersion: z.literal(1),
  items: z.array(chatArchiveWebMessageSchema),
  pageInfo,
  total: z.number().int().nonnegative(),
  activity: chatArchiveWebActivitySchema.optional()
}).strict();
export const chatArchiveWebUnchangedSchema = z.object({ schemaVersion: z.literal(1), notModified: z.literal(true),
  revision: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
const browserPage = { revision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), media: z.array(chatArchiveWebMediaSchema).max(1000).optional() };
export const chatArchiveWebViewSchema = z.union([chatArchiveWebUnchangedSchema, z.object({ schemaVersion: z.literal(1), html: z.string().max(50 * 1024 * 1024), pageInfo, total: z.number().int().nonnegative(), mediaTotal: z.number().int().nonnegative().optional(), ...browserPage }).strict()]);
export const chatArchiveWebMediaViewSchema = z.union([chatArchiveWebUnchangedSchema, z.object({ schemaVersion: z.literal(1), html: z.string().max(50 * 1024 * 1024), pageInfo, total: z.number().int().nonnegative(), ...browserPage }).strict()]);
export const chatArchiveWebLocationSchema = z.object({ schemaVersion: z.literal(1), messageId: chatArchiveWebIdSchema,
  cursor: z.string().nullable(), page: z.number().int().positive(), snapshot: date }).strict();
export const chatArchiveWebPageLocationSchema = z.object({ schemaVersion: z.literal(1), cursor: z.string().nullable(),
  page: z.number().int().positive(), pageCount: z.number().int().positive(), snapshot: date }).strict();
export const chatArchiveWebMessageActionSchema = z.object({
  id: z.enum(['send-sticker', 'send-sticker-pack']),
  label: z.string().min(1).max(120)
}).strict();
export const chatArchiveWebMessageResponseSchema = z.object({
  schemaVersion: z.literal(1),
  message: chatArchiveWebMessageSchema,
  actions: z.array(chatArchiveWebMessageActionSchema).max(4).optional()
}).strict();
export const chatArchiveWebSendStickerResponseSchema = z.object({
  schemaVersion: z.literal(1),
  result: z.enum(['sent', 'already-sent', 'refused'])
}).strict();
export const chatArchiveWebErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }).strict() }).strict();
export type ChatArchiveWebMessage = z.infer<typeof chatArchiveWebMessageSchema>;
export type ChatArchiveWebChat = z.infer<typeof chatArchiveWebChatSchema>;
export type ChatArchiveWebCatalog = z.infer<typeof chatArchiveWebCatalogSchema>;
export type ChatArchiveWebJsonResponse = ChatArchiveWebCatalog | z.infer<typeof chatArchiveWebAvatarsSchema> | z.infer<typeof chatArchiveWebChatsSchema> | z.infer<typeof chatArchiveWebMessagesSchema> | z.infer<typeof chatArchiveWebViewSchema> | z.infer<typeof chatArchiveWebMediaViewSchema> | z.infer<typeof chatArchiveWebMessageResponseSchema> | z.infer<typeof chatArchiveWebSendStickerResponseSchema> | z.infer<typeof chatArchiveWebLocationSchema> | z.infer<typeof chatArchiveWebPageLocationSchema>;
