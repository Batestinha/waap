import { createHash } from 'node:crypto';
import { z } from 'zod';

export const GROUP_PARTICIPANT_IDENTITY_EVIDENCE_VERSION = 1 as const;

const phoneProtocolWidSchema = z.string().regex(/^\d{7,15}@s\.whatsapp\.net$/);
const lidProtocolWidSchema = z.string().regex(/^\d{1,30}@lid$/);
const protocolCorrelationWidSchema = z.union([phoneProtocolWidSchema, lidProtocolWidSchema]);

const groupParticipantProviderTargetsSchema = z.object({
  baileys: phoneProtocolWidSchema,
  whatsmeow: protocolCorrelationWidSchema
}).strict().readonly();

const groupParticipantIdentityEvidenceShapeSchema = z.object({
  version: z.literal(GROUP_PARTICIPANT_IDENTITY_EVIDENCE_VERSION),
  identityId: z.string().trim().min(1),
  canonicalWid: z.string().trim().min(1),
  providerTargets: groupParticipantProviderTargetsSchema,
  correlationWids: z.array(protocolCorrelationWidSchema).min(1).readonly(),
  evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/)
}).strict().readonly();

export type GroupParticipantIdentityEvidence = z.infer<
  typeof groupParticipantIdentityEvidenceShapeSchema
>;

export interface GroupParticipantIdentityObservation {
  readonly jid: string;
  readonly lid?: string | undefined;
  readonly phoneNumber?: string | undefined;
}

export class GroupParticipantIdentityCorrelationError extends Error {
  constructor(
    readonly code:
      | 'unknown_alias'
      | 'contradictory_aliases'
      | 'ambiguous_alias'
      | 'duplicate_identity',
    message: string
  ) {
    super(message);
    this.name = 'GroupParticipantIdentityCorrelationError';
  }
}

export const groupParticipantIdentityEvidenceSchema = groupParticipantIdentityEvidenceShapeSchema
  .superRefine((value, context) => {
    const normalizedCorrelationWids = normalizedProtocolWids(value.correlationWids);
    if (
      normalizedCorrelationWids.length !== value.correlationWids.length
      || normalizedCorrelationWids.some((wid, index) => wid !== value.correlationWids[index])
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['correlationWids'],
        message: 'Participant identity correlation WIDs must be unique, normalized, and sorted.'
      });
    }
    if (!normalizedCorrelationWids.includes(value.providerTargets.baileys)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerTargets', 'baileys'],
        message: 'The Baileys participant target must be present in correlationWids.'
      });
    }
    if (!normalizedCorrelationWids.includes(value.providerTargets.whatsmeow)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['providerTargets', 'whatsmeow'],
        message: 'The whatsmeow participant target must be present in correlationWids.'
      });
    }
    const expectedDigest = groupParticipantIdentityEvidenceDigest({
      version: value.version,
      identityId: value.identityId,
      canonicalWid: value.canonicalWid,
      providerTargets: value.providerTargets,
      correlationWids: normalizedCorrelationWids
    });
    if (value.evidenceDigest !== expectedDigest) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['evidenceDigest'],
        message: 'Participant identity evidence digest does not match its immutable payload.'
      });
    }
  });

interface GroupParticipantIdentityEvidencePayload {
  readonly version: typeof GROUP_PARTICIPANT_IDENTITY_EVIDENCE_VERSION;
  readonly identityId: string;
  readonly canonicalWid: string;
  readonly providerTargets: Readonly<{
    baileys: string;
    whatsmeow: string;
  }>;
  readonly correlationWids: readonly string[];
}

/** @internal IdentityAddressService is the sole production builder. */
export function buildGroupParticipantIdentityEvidence(
  input: Omit<GroupParticipantIdentityEvidencePayload, 'version'>
): GroupParticipantIdentityEvidence {
  const correlationWids = normalizedProtocolWids(input.correlationWids);
  const payload: GroupParticipantIdentityEvidencePayload = {
    version: GROUP_PARTICIPANT_IDENTITY_EVIDENCE_VERSION,
    identityId: input.identityId.trim(),
    canonicalWid: input.canonicalWid.trim(),
    providerTargets: Object.freeze({
      baileys: normalizeProtocolWid(input.providerTargets.baileys),
      whatsmeow: normalizeProtocolWid(input.providerTargets.whatsmeow)
    }),
    correlationWids: Object.freeze(correlationWids)
  };
  const parsed = groupParticipantIdentityEvidenceSchema.parse({
    ...payload,
    evidenceDigest: groupParticipantIdentityEvidenceDigest(payload)
  });
  return Object.freeze({
    ...parsed,
    providerTargets: Object.freeze({ ...parsed.providerTargets }),
    correlationWids: Object.freeze([...parsed.correlationWids])
  });
}

/**
 * Correlate provider-observed participant aliases against IAS-owned evidence.
 * Every observed alias must belong to exactly the same stable identity.
 */
function groupParticipantIdentityEvidenceDigest(
  payload: GroupParticipantIdentityEvidencePayload
): string {
  return createHash('sha256').update(JSON.stringify({
    version: payload.version,
    identityId: payload.identityId,
    canonicalWid: payload.canonicalWid,
    providerTargets: {
      baileys: payload.providerTargets.baileys,
      whatsmeow: payload.providerTargets.whatsmeow
    },
    correlationWids: payload.correlationWids
  })).digest('hex');
}

function normalizedProtocolWids(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values
    .map((value) => normalizeProtocolWid(value ?? ''))
    .filter(isProtocolCorrelationWid))]
    .sort((left, right) => left.localeCompare(right));
}

function normalizeProtocolWid(value: string): string {
  return value.trim().replace(/^([^:@]+):\d+@(lid|s\.whatsapp\.net)$/i, '$1@$2');
}

function isProtocolCorrelationWid(value: string): boolean {
  return /^\d{7,15}@s\.whatsapp\.net$/.test(value) || /^\d{1,30}@lid$/.test(value);
}
