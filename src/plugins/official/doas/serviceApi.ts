import { z } from 'zod';

export const DOAS_POLL_SERVICE_ID = 'official.doas.poll.v1';
export const DOAS_POLL_PUBLISH_METHOD = 'publish';
export const DOAS_POLL_PUBLISH_TIMEOUT_MS = 90_000;
export const DOAS_POLL_RECONCILE_METHOD = 'reconcilePoll';
export const DOAS_POLL_RECONCILE_TIMEOUT_MS = 45_000;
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
  notAfter: z.string().datetime({ offset: true }).optional(),
  reason: z.string().trim().min(1).optional(),
  sourcePluginId: z.string().trim().min(1).max(200).optional(),
  historyHoldOwner: z.string().trim().min(1).max(200).optional()
}).strict().superRefine((input, ctx) => {
  if (input.historyHoldOwner && !input.idempotencyKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A poll history hold requires an idempotency key.',
      path: ['historyHoldOwner']
    });
  }
  if (input.historyHoldOwner && input.historyHoldOwner !== input.sourcePluginId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A poll history hold must be owned by the source plugin.',
      path: ['historyHoldOwner']
    });
  }
});

export const doasPollPublishOutputSchema = z.object({
  messageId: z.string().optional(),
  remoteChatId: z.string().optional(),
  acceptedAt: z.string().datetime({ offset: true }).optional(),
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

export const doasPollReconcileInputSchema = z.object({
  groupWid: z.string().trim().min(1),
  idempotencyKey: doasPollIdempotencyKeySchema
}).strict();

export const doasPollReconcileOutputSchema = z.object({
  status: z.enum(['found', 'absent', 'unknown']),
  providerId: z.string().trim().min(1),
  messageId: z.string().trim().min(1).optional(),
  remoteChatId: z.string().trim().min(1).optional(),
  acceptedAt: z.string().datetime({ offset: true }).optional()
}).strict().superRefine((receipt, ctx) => {
  if (receipt.status === 'found' && (!receipt.messageId || !receipt.acceptedAt)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A found poll receipt requires messageId and acceptedAt.'
    });
  }
});

export type DoasPollPublishInput = z.infer<typeof doasPollPublishInputSchema>;
export type DoasPollPublishOutput = z.infer<typeof doasPollPublishOutputSchema>;
export type DoasPollReconcileInput = z.infer<typeof doasPollReconcileInputSchema>;
export type DoasPollReconcileOutput = z.infer<typeof doasPollReconcileOutputSchema>;
