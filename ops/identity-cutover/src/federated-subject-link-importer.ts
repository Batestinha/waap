import { createHash } from 'node:crypto';
import {
  Prisma,
  type FederatedSubjectLink,
  type PrismaClient
} from '@prisma/client';
import {
  canonicalJson,
  IdentityMigrationLedgerV1Schema,
  Sha256Schema,
  type IdentityMigrationLedgerV1
} from '@topomare/contracts';
import {
  verifyLedgerSignature,
  type DetachedLedgerSignature
} from '@topomare/migration-tools';
import { z } from 'zod';

const expectedArtifactSchema = z.object({
  expectedIssuer: z.string().url(),
  expectedKeyId: z.string().min(1).max(255),
  expectedWabpSourceDigest: Sha256Schema
}).strict();

const IMPORT_LOCK_NAMESPACE = 9_465_217;
const QUERY_CHUNK_SIZE = 5_000;
const MAX_SERIALIZABLE_ATTEMPTS = 3;

export type FederatedSubjectLinkImportErrorCode =
  | 'EXPECTED_ISSUER_MISMATCH'
  | 'EXPECTED_KEY_MISMATCH'
  | 'EXPECTED_WABP_DIGEST_MISMATCH'
  | 'LEDGER_IDENTITY_CONFLICT'
  | 'UNKNOWN_IDENTITY'
  | 'UNKNOWN_SCOPE'
  | 'LOCAL_LINK_STATE_INVALID'
  | 'IDENTITY_LINK_COLLISION'
  | 'REVOKED_LINK'
  | 'UNDECLARED_ACTIVE_LINK'
  | 'LOCAL_STATE_CHANGED'
  | 'AUDIT_COLLISION';

export class FederatedSubjectLinkImportError extends Error {
  constructor(
    readonly code: FederatedSubjectLinkImportErrorCode,
    message: string,
    readonly identifiers: readonly string[] = []
  ) {
    super(message);
    this.name = 'FederatedSubjectLinkImportError';
  }
}

export interface VerifiedIdentityLedgerArtifact {
  ledger: IdentityMigrationLedgerV1;
  signature: DetachedLedgerSignature;
}

export interface VerifyIdentityLedgerArtifactInput {
  ledgerInput: unknown;
  signatureInput: unknown;
  publicKey: string | Buffer;
  expectations: unknown;
}

export function verifyIdentityLedgerArtifact(
  input: VerifyIdentityLedgerArtifactInput
): VerifiedIdentityLedgerArtifact {
  const ledger = IdentityMigrationLedgerV1Schema.parse(input.ledgerInput);
  const signature = verifyLedgerSignature(ledger, input.signatureInput, input.publicKey);
  const expectations = expectedArtifactSchema.parse(input.expectations);

  if (signature.keyId !== expectations.expectedKeyId) {
    throw new FederatedSubjectLinkImportError(
      'EXPECTED_KEY_MISMATCH',
      'The verified ledger signature key id does not match the operator expectation.'
    );
  }
  if (ledger.issuer !== expectations.expectedIssuer) {
    throw new FederatedSubjectLinkImportError(
      'EXPECTED_ISSUER_MISMATCH',
      'The verified ledger issuer does not match the operator expectation.'
    );
  }
  if (ledger.sourceDigests.wabp !== expectations.expectedWabpSourceDigest) {
    throw new FederatedSubjectLinkImportError(
      'EXPECTED_WABP_DIGEST_MISMATCH',
      'The verified ledger WABP freeze-artifact digest does not match the operator expectation.'
    );
  }

  return { ledger, signature };
}

export interface LocalFederatedSubjectLink {
  issuer: string;
  subject: string;
  identityId: string;
  verifiedAt: Date;
  revokedAt: Date | null;
}

export interface FederatedSubjectLinkLocalSnapshot {
  identityIds: readonly string[];
  scopeIds: readonly string[];
  existingLinks: readonly LocalFederatedSubjectLink[];
}

export interface PlannedFederatedSubjectLink {
  issuer: string;
  subject: string;
  identityId: string;
  verifiedAt: Date;
}

export interface FederatedSubjectLinkImportPlan {
  issuer: string;
  generatedAt: Date;
  requiredScopeIds: string[];
  create: PlannedFederatedSubjectLink[];
  unchanged: PlannedFederatedSubjectLink[];
  planSha256: string;
}

export interface FederatedSubjectLinkImportReport {
  version: 1;
  mode: 'dry-run' | 'apply';
  issuer: string;
  ledgerGeneratedAt: string;
  ledgerContentSha256: string;
  signature: {
    algorithm: 'Ed25519';
    keyId: string;
  };
  sourceDigests: {
    piwigo: string;
    wabp: string;
  };
  planSha256: string;
  totals: {
    desiredLinks: number;
    create: number;
    unchanged: number;
    requiredScopes: number;
  };
  requiredScopeIds: string[];
  links: Array<{
    identityId: string;
    subjectSha256: string;
    action: 'create' | 'unchanged';
  }>;
}

type ImportReadClient = Pick<
  Prisma.TransactionClient,
  'waIdentity' | 'scope' | 'federatedSubjectLink'
>;

export function buildFederatedSubjectLinkImportPlan(
  ledger: IdentityMigrationLedgerV1,
  snapshot: FederatedSubjectLinkLocalSnapshot
): FederatedSubjectLinkImportPlan {
  const desired = desiredLinks(ledger);
  const desiredByIdentity = new Map<string, PlannedFederatedSubjectLink>();
  for (const link of desired) {
    const existing = desiredByIdentity.get(link.identityId);
    if (existing) {
      throw new FederatedSubjectLinkImportError(
        'LEDGER_IDENTITY_CONFLICT',
        `The ledger declares WABP identity ${link.identityId} more than once.`,
        [link.identityId]
      );
    }
    desiredByIdentity.set(link.identityId, link);
  }

  const localIdentityIds = new Set(snapshot.identityIds);
  const unknownIdentityIds = desired
    .map((link) => link.identityId)
    .filter((identityId) => !localIdentityIds.has(identityId));
  if (unknownIdentityIds.length > 0) {
    throw new FederatedSubjectLinkImportError(
      'UNKNOWN_IDENTITY',
      `The ledger references unknown WABP identities: ${unknownIdentityIds.join(', ')}.`,
      unknownIdentityIds
    );
  }

  const requiredScopeIds = uniqueSorted(
    ledger.rows.flatMap((row) => row.waScopeLinks.map((link) => link.scopeId))
  );
  const localScopeIds = new Set(snapshot.scopeIds);
  const unknownScopeIds = requiredScopeIds.filter((scopeId) => !localScopeIds.has(scopeId));
  if (unknownScopeIds.length > 0) {
    throw new FederatedSubjectLinkImportError(
      'UNKNOWN_SCOPE',
      `The ledger references unknown WABP scopes: ${unknownScopeIds.join(', ')}.`,
      unknownScopeIds
    );
  }

  const existingByIdentity = new Map<string, LocalFederatedSubjectLink>();
  for (const existing of sortedExistingLinks(snapshot.existingLinks)) {
    if (existing.issuer !== ledger.issuer || existingByIdentity.has(existing.identityId)) {
      throw new FederatedSubjectLinkImportError(
        'LOCAL_LINK_STATE_INVALID',
        `Local federated-link state is invalid for WABP identity ${existing.identityId}.`,
        [existing.identityId]
      );
    }
    existingByIdentity.set(existing.identityId, existing);
    if (existing.revokedAt === null && !desiredByIdentity.has(existing.identityId)) {
      throw new FederatedSubjectLinkImportError(
        'UNDECLARED_ACTIVE_LINK',
        `Active local link for WABP identity ${existing.identityId} is absent from the full ledger.`,
        [existing.identityId]
      );
    }
  }

  const create: PlannedFederatedSubjectLink[] = [];
  const unchanged: PlannedFederatedSubjectLink[] = [];
  for (const desiredLink of desired) {
    const existing = existingByIdentity.get(desiredLink.identityId);
    if (!existing) {
      create.push(desiredLink);
      continue;
    }
    if (existing.revokedAt !== null) {
      throw new FederatedSubjectLinkImportError(
        'REVOKED_LINK',
        `WABP identity ${desiredLink.identityId} has a revoked local link; automatic resurrection is forbidden.`,
        [desiredLink.identityId]
      );
    }
    if (existing.subject !== desiredLink.subject) {
      throw new FederatedSubjectLinkImportError(
        'IDENTITY_LINK_COLLISION',
        `WABP identity ${desiredLink.identityId} is already linked to another central subject.`,
        [desiredLink.identityId]
      );
    }
    unchanged.push(desiredLink);
  }

  const basePlan = {
    issuer: ledger.issuer,
    generatedAt: new Date(ledger.generatedAt),
    requiredScopeIds,
    create,
    unchanged
  };
  return {
    ...basePlan,
    planSha256: hashCanonical({
      issuer: basePlan.issuer,
      generatedAt: basePlan.generatedAt.toISOString(),
      requiredScopeIds,
      create: create.map(serializableLink),
      unchanged: unchanged.map(serializableLink)
    })
  };
}

export async function planFederatedSubjectLinkImport(
  db: ImportReadClient,
  artifact: VerifiedIdentityLedgerArtifact
): Promise<FederatedSubjectLinkImportPlan> {
  const snapshot = await loadLocalSnapshot(db, artifact.ledger);
  return buildFederatedSubjectLinkImportPlan(artifact.ledger, snapshot);
}

export async function runFederatedSubjectLinkImport(input: {
  db: PrismaClient;
  artifact: VerifiedIdentityLedgerArtifact;
  mode: 'dry-run' | 'apply';
}): Promise<FederatedSubjectLinkImportReport> {
  const preflight = await planFederatedSubjectLinkImport(input.db, input.artifact);
  if (input.mode === 'dry-run') {
    return buildReport(input.artifact, preflight, 'dry-run');
  }

  const appliedPlan = await runSerializable(input.db, async (tx) => {
    await lockImport(tx, input.artifact.ledger.issuer, desiredIdentityIds(input.artifact.ledger));
    const lockedPlan = await planFederatedSubjectLinkImport(tx, input.artifact);
    if (lockedPlan.planSha256 !== preflight.planSha256) {
      throw new FederatedSubjectLinkImportError(
        'LOCAL_STATE_CHANGED',
        'Local identity, scope, or link state changed after the importer preflight.'
      );
    }

    for (const link of lockedPlan.create) {
      await tx.federatedSubjectLink.create({
        data: {
          issuer: link.issuer,
          subject: link.subject,
          identityId: link.identityId,
          verifiedAt: link.verifiedAt,
          revokedAt: null
        }
      });
    }
    for (const link of [...lockedPlan.create, ...lockedPlan.unchanged].sort(compareLinks)) {
      await ensureAuditRecord(tx, linkAuditRecord(input.artifact, link));
    }
    await ensureAuditRecord(tx, batchAuditRecord(input.artifact, lockedPlan));
    return lockedPlan;
  });

  return buildReport(input.artifact, appliedPlan, 'apply');
}

async function loadLocalSnapshot(
  db: ImportReadClient,
  ledger: IdentityMigrationLedgerV1
): Promise<FederatedSubjectLinkLocalSnapshot> {
  const identityIds = desiredIdentityIds(ledger);
  const requiredScopeIds = uniqueSorted(
    ledger.rows.flatMap((row) => row.waScopeLinks.map((link) => link.scopeId))
  );
  const [identityRows, scopeRows, existingLinks] = await Promise.all([
    findIdentityIds(db, identityIds),
    findScopeIds(db, requiredScopeIds),
    db.federatedSubjectLink.findMany({
      where: { issuer: ledger.issuer },
      select: {
        issuer: true,
        subject: true,
        identityId: true,
        verifiedAt: true,
        revokedAt: true
      },
      orderBy: [{ identityId: 'asc' }, { subject: 'asc' }]
    })
  ]);
  return {
    identityIds: identityRows,
    scopeIds: scopeRows,
    existingLinks
  };
}

async function findIdentityIds(db: ImportReadClient, identityIds: string[]): Promise<string[]> {
  const rows = await Promise.all(chunks(identityIds).map((ids) => db.waIdentity.findMany({
    where: { id: { in: ids } },
    select: { id: true },
    orderBy: { id: 'asc' }
  })));
  return uniqueSorted(rows.flat().map((row) => row.id));
}

async function findScopeIds(db: ImportReadClient, scopeIds: string[]): Promise<string[]> {
  const rows = await Promise.all(chunks(scopeIds).map((ids) => db.scope.findMany({
    where: { id: { in: ids } },
    select: { id: true },
    orderBy: { id: 'asc' }
  })));
  return uniqueSorted(rows.flat().map((row) => row.id));
}

function desiredLinks(ledger: IdentityMigrationLedgerV1): PlannedFederatedSubjectLink[] {
  const verifiedAt = new Date(ledger.generatedAt);
  return ledger.rows.flatMap((row) => row.waIdentityIds.map((identityId) => ({
    issuer: ledger.issuer,
    subject: row.oidcSubject,
    identityId,
    verifiedAt
  }))).sort(compareLinks);
}

function desiredIdentityIds(ledger: IdentityMigrationLedgerV1): string[] {
  return uniqueSorted(ledger.rows.flatMap((row) => row.waIdentityIds));
}

function buildReport(
  artifact: VerifiedIdentityLedgerArtifact,
  plan: FederatedSubjectLinkImportPlan,
  mode: 'dry-run' | 'apply'
): FederatedSubjectLinkImportReport {
  const links = [
    ...plan.create.map((link) => ({ ...link, action: 'create' as const })),
    ...plan.unchanged.map((link) => ({ ...link, action: 'unchanged' as const }))
  ].sort(compareLinks);
  return {
    version: 1,
    mode,
    issuer: plan.issuer,
    ledgerGeneratedAt: artifact.ledger.generatedAt,
    ledgerContentSha256: artifact.signature.contentSha256,
    signature: {
      algorithm: artifact.signature.algorithm,
      keyId: artifact.signature.keyId
    },
    sourceDigests: { ...artifact.ledger.sourceDigests },
    planSha256: plan.planSha256,
    totals: {
      desiredLinks: links.length,
      create: plan.create.length,
      unchanged: plan.unchanged.length,
      requiredScopes: plan.requiredScopeIds.length
    },
    requiredScopeIds: [...plan.requiredScopeIds],
    links: links.map((link) => ({
      identityId: link.identityId,
      subjectSha256: sha256(link.subject),
      action: link.action
    }))
  };
}

async function lockImport(
  tx: Prisma.TransactionClient,
  issuer: string,
  identityIds: readonly string[]
): Promise<void> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`federated-subject-import:${issuer}`}, ${IMPORT_LOCK_NAMESPACE}::bigint))`
  );
  for (const identityId of uniqueSorted(identityIds)) {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${issuer}:${identityId}`}, ${IMPORT_LOCK_NAMESPACE}::bigint))`
    );
  }
}

interface AuditRecord {
  id: string;
  action: string;
  targetJson: Prisma.InputJsonValue;
  metadataJson: Prisma.InputJsonValue;
}

function linkAuditRecord(
  artifact: VerifiedIdentityLedgerArtifact,
  link: PlannedFederatedSubjectLink
): AuditRecord {
  const subjectSha256 = sha256(link.subject);
  return {
    id: deterministicAuditId('link', artifact.signature.contentSha256, link.identityId),
    action: 'identity.federated_subject_link.import',
    targetJson: {
      issuer: link.issuer,
      identityId: link.identityId,
      subjectSha256
    },
    metadataJson: {
      ...stableAuditMetadata(artifact),
      verifiedAt: link.verifiedAt.toISOString()
    }
  };
}

function batchAuditRecord(
  artifact: VerifiedIdentityLedgerArtifact,
  plan: FederatedSubjectLinkImportPlan
): AuditRecord {
  const desiredLinkCount = plan.create.length + plan.unchanged.length;
  return {
    id: deterministicAuditId('batch', artifact.signature.contentSha256, plan.issuer),
    action: 'identity.federated_subject_link.import_batch',
    targetJson: {
      issuer: plan.issuer,
      desiredLinkCount,
      requiredScopeCount: plan.requiredScopeIds.length
    },
    metadataJson: stableAuditMetadata(artifact)
  };
}

function stableAuditMetadata(
  artifact: VerifiedIdentityLedgerArtifact
): Prisma.InputJsonObject {
  return {
    ledgerVersion: artifact.ledger.version,
    ledgerGeneratedAt: artifact.ledger.generatedAt,
    ledgerContentSha256: artifact.signature.contentSha256,
    signatureAlgorithm: artifact.signature.algorithm,
    signatureKeyId: artifact.signature.keyId,
    piwigoSourceDigest: artifact.ledger.sourceDigests.piwigo,
    wabpSourceDigest: artifact.ledger.sourceDigests.wabp
  };
}

async function ensureAuditRecord(
  tx: Prisma.TransactionClient,
  record: AuditRecord
): Promise<void> {
  const existing = await tx.auditLog.findUnique({
    where: { id: record.id },
    select: {
      action: true,
      actorIdentityId: true,
      scopeId: true,
      groupId: true,
      targetJson: true,
      metadataJson: true
    }
  });
  if (existing) {
    const expected = canonicalJson({
      action: record.action,
      actorIdentityId: null,
      scopeId: null,
      groupId: null,
      targetJson: record.targetJson,
      metadataJson: record.metadataJson
    });
    if (canonicalJson(existing) !== expected) {
      throw new FederatedSubjectLinkImportError(
        'AUDIT_COLLISION',
        `Deterministic audit id ${record.id} is already occupied by different data.`
      );
    }
    return;
  }
  await tx.auditLog.create({
    data: {
      id: record.id,
      action: record.action,
      targetJson: record.targetJson,
      metadataJson: record.metadataJson
    }
  });
}

async function runSerializable<T>(
  db: PrismaClient,
  operation: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_SERIALIZABLE_ATTEMPTS; attempt += 1) {
    try {
      return await db.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 60_000
      });
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2034' ||
        attempt === MAX_SERIALIZABLE_ATTEMPTS
      ) {
        throw error;
      }
    }
  }
  throw new Error('Federated subject-link import transaction retries were exhausted.');
}

function sortedExistingLinks(
  links: readonly LocalFederatedSubjectLink[]
): LocalFederatedSubjectLink[] {
  return [...links].sort(compareLinks);
}

function compareLinks(
  left: Pick<FederatedSubjectLink, 'identityId' | 'subject'>,
  right: Pick<FederatedSubjectLink, 'identityId' | 'subject'>
): number {
  return left.identityId.localeCompare(right.identityId) || left.subject.localeCompare(right.subject);
}

function serializableLink(link: PlannedFederatedSubjectLink): Record<string, string> {
  return {
    issuer: link.issuer,
    subject: link.subject,
    identityId: link.identityId,
    verifiedAt: link.verifiedAt.toISOString()
  };
}

function chunks(values: readonly string[]): string[][] {
  const result: string[][] = [];
  for (let offset = 0; offset < values.length; offset += QUERY_CHUNK_SIZE) {
    result.push(values.slice(offset, offset + QUERY_CHUNK_SIZE));
  }
  return result;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function hashCanonical(value: unknown): string {
  return sha256(canonicalJson(value));
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function deterministicAuditId(kind: string, ledgerDigest: string, discriminator: string): string {
  return `fsl_${sha256(`${kind}\n${ledgerDigest}\n${discriminator}`)}`;
}
