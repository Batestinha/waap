import { z } from 'zod';

export const WORKSPACE_CONNECTOR_PROTOCOL_VERSION = 1 as const;

const id = z.string().trim().min(1).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/);
const opaqueId = z.string().trim().min(1).max(512);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const httpsUrl = z.string().url().refine((value) => new URL(value).protocol === 'https:', {
  message: 'HTTPS URL required'
});

export const WorkspaceConnectorCommandAliasSchema = z.object({
  namespace: z.string().trim().min(1).max(48).regex(/^[a-z][a-z0-9-]*$/),
  capabilityId: id,
  contexts: z.array(z.enum(['private', 'group'])).min(1).max(2),
  description: z.string().trim().min(1).max(240)
}).strict();
export type WorkspaceConnectorCommandAlias = z.infer<typeof WorkspaceConnectorCommandAliasSchema>;

export const WorkspaceConnectorCapabilitySchema = z.object({
  capabilityId: id,
  kind: z.enum(['interactive', 'projection']),
  maximumPayloadBytes: z.number().int().positive().max(64 * 1024 * 1024),
  mediaMimeTypes: z.array(z.string().trim().min(1).max(160)).max(64).default([])
}).strict();

export const WorkspaceConnectorCatalogSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  workspaceId: id,
  workspaceLabel: z.string().trim().min(1).max(160),
  revision: z.number().int().nonnegative(),
  aliases: z.array(WorkspaceConnectorCommandAliasSchema).max(64),
  capabilities: z.array(WorkspaceConnectorCapabilitySchema).max(128),
  digestSha256: sha256
}).strict().superRefine((value, context) => {
  const capabilities = new Map<string, (typeof value.capabilities)[number]>();
  for (const [index, capability] of value.capabilities.entries()) {
    if (capabilities.has(capability.capabilityId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capabilities', index, 'capabilityId'],
        message: 'capability IDs must be unique'
      });
    }
    capabilities.set(capability.capabilityId, capability);
  }
  const namespaces = new Set<string>();
  for (const [index, alias] of value.aliases.entries()) {
    if (namespaces.has(alias.namespace)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['aliases', index, 'namespace'],
        message: 'command namespaces must be unique'
      });
    }
    namespaces.add(alias.namespace);
    if (capabilities.get(alias.capabilityId)?.kind !== 'interactive') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['aliases', index, 'capabilityId'],
        message: 'command aliases must reference an interactive capability'
      });
    }
  }
});

export const WorkspaceConnectorActorSchema = z.object({
  identityId: opaqueId,
  verifiedWhatsappNumber: z.string().regex(/^\+[1-9][0-9]{6,14}$/).optional(),
  displayName: z.string().trim().min(1).max(240).optional()
}).strict();

export const WorkspaceConnectorInvocationSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  installationId: id,
  catalogRevision: z.number().int().nonnegative(),
  catalogDigestSha256: sha256,
  capabilityId: id,
  scopeId: opaqueId,
  chatId: opaqueId,
  surface: z.enum(['private', 'group']),
  locale: z.string().trim().min(2).max(35),
  eventId: opaqueId,
  messageId: opaqueId,
  idempotencyKey: opaqueId,
  actor: WorkspaceConnectorActorSchema,
  arguments: z.array(z.string().max(2_000)).max(64)
}).strict();

export const WorkspaceConnectorSessionContinuationSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  installationId: id,
  catalogRevision: z.number().int().nonnegative(),
  catalogDigestSha256: sha256,
  sessionId: opaqueId,
  capabilityId: id,
  scopeId: opaqueId,
  chatId: opaqueId,
  surface: z.enum(['private', 'group']),
  locale: z.string().trim().min(2).max(35),
  eventId: opaqueId,
  idempotencyKey: opaqueId,
  actor: WorkspaceConnectorActorSchema,
  input: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), text: z.string().max(8_000) }).strict(),
    z.object({ kind: z.literal('choice'), choiceId: opaqueId }).strict(),
    z.object({ kind: z.literal('cancel') }).strict()
  ])
}).strict();

const replyAction = z.object({
  kind: z.literal('reply'),
  text: z.string().min(1).max(8_000)
}).strict();

const openUrlAction = z.object({
  kind: z.literal('open_url'),
  text: z.string().min(1).max(2_000),
  url: httpsUrl
}).strict();

const choiceAction = z.object({
  kind: z.literal('choice'),
  prompt: z.string().min(1).max(4_000),
  choices: z.array(z.object({
    id: opaqueId,
    label: z.string().min(1).max(240)
  }).strict()).min(1).max(32)
}).strict();

const requestMediaAction = z.object({
  kind: z.literal('request_media'),
  prompt: z.string().min(1).max(4_000),
  acceptedMimeTypes: z.array(z.string().min(1).max(160)).min(1).max(64),
  maximumFileBytes: z.number().int().positive().max(2 ** 31 - 1),
  maximumFiles: z.number().int().positive().max(1_000)
}).strict();

export const WorkspaceConnectorActionSchema = z.discriminatedUnion('kind', [
  replyAction,
  openUrlAction,
  choiceAction,
  requestMediaAction,
  z.object({ kind: z.literal('complete'), text: z.string().min(1).max(8_000) }).strict(),
  z.object({ kind: z.literal('denied'), text: z.string().min(1).max(8_000) }).strict()
]);

export const WorkspaceConnectorInvocationResultSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  invocationId: opaqueId,
  sessionId: opaqueId.optional(),
  sessionExpiresAt: z.string().datetime().optional(),
  actions: z.array(WorkspaceConnectorActionSchema).min(1).max(16)
}).strict().superRefine((value, context) => {
  const requestsMedia = value.actions.some((action) => action.kind === 'request_media');
  if (
    (value.sessionId === undefined) !== (value.sessionExpiresAt === undefined)
    || (requestsMedia && value.sessionId === undefined)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sessionId'],
      message: 'media requests require one expiring session'
    });
  }
});

export const WorkspaceConnectorProjectionReplaceSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  installationId: id,
  capabilityId: id,
  scopeId: opaqueId,
  resourceKey: id,
  generation: z.number().int().positive(),
  payloadSha256: sha256,
  idempotencyKey: opaqueId,
  payload: z.unknown()
}).strict().superRefine((value, context) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value.payload)).byteLength;
  if (bytes > 16 * 1024 * 1024) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['payload'], message: 'projection payload is too large' });
  }
});

export const WorkspaceConnectorProjectionReceiptSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  capabilityId: id,
  scopeId: opaqueId,
  resourceKey: id,
  generation: z.number().int().positive(),
  payloadSha256: sha256,
  disposition: z.enum(['accepted', 'idempotent'])
}).strict();

export const WorkspaceConnectorDeliverySchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  deliveryId: opaqueId,
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('identity'), identityId: opaqueId }).strict(),
    z.object({ kind: z.literal('scope'), scopeId: opaqueId }).strict()
  ]),
  action: z.discriminatedUnion('kind', [replyAction, openUrlAction]),
  idempotencyKey: opaqueId,
  expiresAt: z.string().datetime()
}).strict();

export const WorkspaceConnectorDeliveryClaimResponseSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  deliveries: z.array(WorkspaceConnectorDeliverySchema).max(100)
}).strict();

export const WorkspaceConnectorDeliveryAckSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  deliveryId: opaqueId,
  disposition: z.enum(['delivered', 'retryable_failure', 'terminal_failure']),
  providerMessageId: opaqueId.optional(),
  safeFailureCode: id.optional()
}).strict();

export const WorkspaceConnectorMediaGrantSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  grantId: z.string().uuid(),
  uploadUrl: httpsUrl,
  bearerToken: z.string().min(43).max(512),
  expiresAt: z.string().datetime(),
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(160),
  sizeBytes: z.number().int().positive().max(2 ** 31 - 1),
  sha256
}).strict();

export const WorkspaceConnectorMediaUploadMetadataSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  actorIdentityId: opaqueId,
  chatId: opaqueId,
  messageId: opaqueId,
  idempotencyKey: opaqueId,
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(160),
  sizeBytes: z.number().int().positive().max(2 ** 31 - 1),
  sha256
}).strict();

export const WorkspaceConnectorMediaGrantRequestSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  installationId: id,
  capabilityId: id,
  sessionId: opaqueId,
  fileId: opaqueId,
  metadata: WorkspaceConnectorMediaUploadMetadataSchema
}).strict();

export const WorkspaceConnectorMediaUploadReceiptSchema = z.object({
  protocolVersion: z.literal(WORKSPACE_CONNECTOR_PROTOCOL_VERSION),
  sessionId: opaqueId,
  fileId: opaqueId,
  disposition: z.enum(['accepted', 'idempotent']),
  sessionState: z.enum(['accepting', 'complete']),
  actions: z.array(WorkspaceConnectorActionSchema).min(1).max(16)
}).strict();

export function workspaceConnectorCanonicalJson(value: unknown): string {
  return JSON.stringify(sortCanonicalValue(value));
}

function sortCanonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortCanonicalValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, entry]) => [key, sortCanonicalValue(entry)])
    );
  }
  return value;
}

export type WorkspaceConnectorCatalog = z.infer<typeof WorkspaceConnectorCatalogSchema>;
export type WorkspaceConnectorAction = z.infer<typeof WorkspaceConnectorActionSchema>;
export type WorkspaceConnectorInvocation = z.infer<typeof WorkspaceConnectorInvocationSchema>;
export type WorkspaceConnectorInvocationResult = z.infer<typeof WorkspaceConnectorInvocationResultSchema>;
export type WorkspaceConnectorSessionContinuation = z.infer<typeof WorkspaceConnectorSessionContinuationSchema>;
export type WorkspaceConnectorProjectionReplace = z.infer<typeof WorkspaceConnectorProjectionReplaceSchema>;
export type WorkspaceConnectorProjectionReceipt = z.infer<typeof WorkspaceConnectorProjectionReceiptSchema>;
export type WorkspaceConnectorDelivery = z.infer<typeof WorkspaceConnectorDeliverySchema>;
export type WorkspaceConnectorDeliveryAck = z.infer<typeof WorkspaceConnectorDeliveryAckSchema>;
export type WorkspaceConnectorMediaUploadMetadata = z.infer<typeof WorkspaceConnectorMediaUploadMetadataSchema>;
export type WorkspaceConnectorMediaUploadReceipt = z.infer<typeof WorkspaceConnectorMediaUploadReceiptSchema>;
export type WorkspaceConnectorMediaGrantRequest = z.infer<typeof WorkspaceConnectorMediaGrantRequestSchema>;
export type WorkspaceConnectorMediaGrant = z.infer<typeof WorkspaceConnectorMediaGrantSchema>;
