import { z } from 'zod';

export const DOAS_POLL_SERVICE_ID = 'official.doas.poll.v1';
export const DOAS_POLL_PUBLISH_METHOD = 'publish';
export const DOAS_POLL_IDEMPOTENCY_KEY_MAX_BYTES = 512;

const doasPollIdempotencyKeySchema = z.string()
  .trim()
  .min(1)
  .refine(
    (value) => Buffer.byteLength(value, 'utf8') <= DOAS_POLL_IDEMPOTENCY_KEY_MAX_BYTES,
    `Idempotency key must not exceed ${DOAS_POLL_IDEMPOTENCY_KEY_MAX_BYTES} UTF-8 bytes.`
  );

export const doasPollPublishInputSchema = z.object({
  groupWid: z.string().trim().min(1),
  question: z.string().trim().min(1),
  options: z.array(z.string().trim().min(1)).min(1),
  allowMultipleAnswers: z.boolean().optional(),
  idempotencyKey: doasPollIdempotencyKeySchema.optional(),
  reason: z.string().trim().min(1).optional(),
  sourcePluginId: z.string().trim().min(1).optional()
}).strict();

export const doasPollPublishOutputSchema = z.object({
  messageId: z.string().optional(),
  remoteChatId: z.string().optional(),
  ack: z.number().optional(),
  addressMode: z.enum(['pn', 'lid', 'direct']).optional(),
  deliveryChatId: z.string().optional(),
  attempts: z.array(z.object({
    addressMode: z.enum(['pn', 'lid', 'direct']),
    chatId: z.string(),
    messageId: z.string().optional(),
    remoteChatId: z.string().optional(),
    ack: z.number().optional(),
    error: z.string().optional()
  }).strict()).optional(),
  privateDeliveryFallback: z.object({
    chatId: z.string(),
    mentionedWids: z.array(z.string()),
    reason: z.string(),
    quotePolicy: z.unknown().optional(),
    quotedMessageId: z.string().optional()
  }).strict().optional()
}).strict();

export type DoasPollPublishInput = z.infer<typeof doasPollPublishInputSchema>;
export type DoasPollPublishOutput = z.infer<typeof doasPollPublishOutputSchema>;
