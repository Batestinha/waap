import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Version 2 (Core API 0.3.81, 2026-12-10): one target per use instead of one per provider. Version 1 named a `baileys` target (the
 * phone-number JID) and a `whatsmeow` target; WABP has had only the whatsmeow connection since 2026-12-09. Evidence is
 * built fresh by the identity address service for each operation and never stored, so no version 1 value is read.
 */
export const GROUP_PARTICIPANT_IDENTITY_EVIDENCE_VERSION = 2 as const;

const phoneProtocolWidSchema = z.string().regex(/^\d{7,15}@s\.whatsapp\.net$/);
const lidProtocolWidSchema = z.string().regex(/^\d{1,30}@lid$/);
const protocolCorrelationWidSchema = z.union([phoneProtocolWidSchema, lidProtocolWidSchema]);

const groupParticipantTargetsSchema = z.object({
  /** The person's phone-number JID (number@s.whatsapp.net): how a group create, add or link names them. */
  phoneNumberJid: phoneProtocolWidSchema,
  /** The address WhatsApp stores them under: their current LID when known, else the phone-number JID. */
  storageJid: protocolCorrelationWidSchema
}).strict().readonly();

const groupParticipantIdentityEvidenceShapeSchema = z.object({
  version: z.literal(GROUP_PARTICIPANT_IDENTITY_EVIDENCE_VERSION),
  identityId: z.string().trim().min(1),
  canonicalWid: z.string().trim().min(1),
  targets: groupParticipantTargetsSchema,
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
    if (!normalizedCorrelationWids.includes(value.targets.phoneNumberJid)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targets', 'phoneNumberJid'],
        message: 'The participant phone-number JID must be present in correlationWids.'
      });
    }
    if (!normalizedCorrelationWids.includes(value.targets.storageJid)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targets', 'storageJid'],
        message: 'The participant storage JID must be present in correlationWids.'
      });
    }
    const expectedDigest = groupParticipantIdentityEvidenceDigest({
      version: value.version,
      identityId: value.identityId,
      canonicalWid: value.canonicalWid,
      targets: value.targets,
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
  readonly targets: Readonly<{
    phoneNumberJid: string;
    storageJid: string;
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
    targets: Object.freeze({
      phoneNumberJid: normalizeProtocolWid(input.targets.phoneNumberJid),
      storageJid: normalizeProtocolWid(input.targets.storageJid)
    }),
    correlationWids: Object.freeze(correlationWids)
  };
  const parsed = groupParticipantIdentityEvidenceSchema.parse({
    ...payload,
    evidenceDigest: groupParticipantIdentityEvidenceDigest(payload)
  });
  return Object.freeze({
    ...parsed,
    targets: Object.freeze({ ...parsed.targets }),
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
    targets: {
      phoneNumberJid: payload.targets.phoneNumberJid,
      storageJid: payload.targets.storageJid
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
