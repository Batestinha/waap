import { z } from 'zod';

export const HOST_POLL_SERVICE_ID = 'core.poll.v1';
export const HOST_POLL_PUBLISH_METHOD = 'publish';
export const HOST_POLL_PUBLISH_TIMEOUT_MS = 90_000;
export const HOST_POLL_RECONCILE_METHOD = 'reconcilePoll';
export const HOST_POLL_RECONCILE_TIMEOUT_MS = 45_000;
export const HOST_PRIVATE_POLL_SERVICE_ID = 'core.private-poll.v1';
export const HOST_PRIVATE_POLL_PUBLISH_METHOD = 'publish';
export const HOST_PRIVATE_POLL_PUBLISH_TIMEOUT_MS = 90_000;
export const HOST_PRIVATE_POLL_RECONCILE_METHOD = 'reconcilePoll';
export const HOST_PRIVATE_POLL_RECONCILE_TIMEOUT_MS = 45_000;
export const HOST_PRIVATE_POLL_RELEASE_METHOD = 'releasePoll';
export const HOST_PRIVATE_POLL_RELEASE_TIMEOUT_MS = 45_000;
/** @deprecated Unused. The transport controls poll traffic. */
export const HOST_PRIVATE_POLL_SENDS_PER_MINUTE = 30;
export const HOST_POLL_IDEMPOTENCY_KEY_MAX_BYTES = 512;

const hostPollIdempotencyKeySchema = z.string()
  .trim()
  .min(1)
  .refine(
    (value) => Buffer.byteLength(value, 'utf8') <= HOST_POLL_IDEMPOTENCY_KEY_MAX_BYTES,
    `Idempotency key must not exceed ${HOST_POLL_IDEMPOTENCY_KEY_MAX_BYTES} UTF-8 bytes.`
  );

export const hostPollPublishInputSchema = z.object({
  groupWid: z.string().trim().min(1),
  question: z.string().trim().min(1),
  options: z.array(z.string().trim().min(1)).min(1),
  allowMultipleAnswers: z.boolean().optional(),
  idempotencyKey: hostPollIdempotencyKeySchema.optional(),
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

export const hostPollPublishOutputSchema = z.object({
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

export const hostPollReconcileInputSchema = z.object({
  groupWid: z.string().trim().min(1),
  idempotencyKey: hostPollIdempotencyKeySchema
}).strict();

export const hostPollReconcileOutputSchema = z.object({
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

const hostPrivatePollRecipientSchema = z.object({
  groupWid: z.string().trim().min(1),
  recipientIdentityId: z.string().trim().min(1).max(200),
  recipientDeliveryChatId: z.string().trim().min(1).max(200),
  idempotencyKey: hostPollIdempotencyKeySchema
});

export const hostPrivatePollPublishInputSchema = hostPrivatePollRecipientSchema.extend({
  question: z.string().trim().min(1),
  options: z.array(z.string().trim().min(1)).min(1),
  allowMultipleAnswers: z.boolean().optional(),
  notAfter: z.string().datetime({ offset: true }).optional(),
  reason: z.string().trim().min(1).optional()
}).strict();

export const hostPrivatePollPublishOutputSchema = hostPollPublishOutputSchema;

export const hostPrivatePollReconcileInputSchema = hostPrivatePollRecipientSchema.strict();
export const hostPrivatePollReconcileOutputSchema = hostPollReconcileOutputSchema;

export const hostPrivatePollReleaseInputSchema = hostPrivatePollRecipientSchema.strict();
export const hostPrivatePollReleaseOutputSchema = z.object({
  released: z.boolean()
}).strict();

export type HostPollPublishInput = z.infer<typeof hostPollPublishInputSchema>;
export type HostPollPublishOutput = z.infer<typeof hostPollPublishOutputSchema>;
export type HostPollReconcileInput = z.infer<typeof hostPollReconcileInputSchema>;
export type HostPollReconcileOutput = z.infer<typeof hostPollReconcileOutputSchema>;
export type HostPrivatePollPublishInput = z.infer<typeof hostPrivatePollPublishInputSchema>;
export type HostPrivatePollPublishOutput = z.infer<typeof hostPrivatePollPublishOutputSchema>;
export type HostPrivatePollReconcileInput = z.infer<typeof hostPrivatePollReconcileInputSchema>;
export type HostPrivatePollReconcileOutput = z.infer<typeof hostPrivatePollReconcileOutputSchema>;
export type HostPrivatePollReleaseInput = z.infer<typeof hostPrivatePollReleaseInputSchema>;
export type HostPrivatePollReleaseOutput = z.infer<typeof hostPrivatePollReleaseOutputSchema>;

/** The host derives the caller plugin and WhatsApp actor from this scoped identity. */
export interface HostPollEnvelope<Input> {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  actorIdentityId: string;
  groupId?: string | undefined;
  groupWid: string;
  input: Input;
}

export interface HostPolls {
  publish(request: HostPollEnvelope<HostPollPublishInput>): Promise<HostPollPublishOutput>;
  reconcile(request: HostPollEnvelope<HostPollReconcileInput>): Promise<HostPollReconcileOutput>;
}

export interface HostPrivatePolls {
  publish(request: HostPollEnvelope<HostPrivatePollPublishInput>): Promise<HostPrivatePollPublishOutput>;
  reconcile(request: HostPollEnvelope<HostPrivatePollReconcileInput>): Promise<HostPrivatePollReconcileOutput>;
  release(request: HostPollEnvelope<HostPrivatePollReleaseInput>): Promise<HostPrivatePollReleaseOutput>;
}
