import { createHash } from 'node:crypto';
import {
  Prisma,
  type PrismaClient
} from '@prisma/client';
import {
  canonicalJson,
  IdentityLedgerImportExpectationsV1Schema,
  IdentityMigrationLedgerV2Schema,
  type IdentityLedgerImportExpectationsV1,
  type IdentityMigrationLedgerV2
} from '@topomare/contracts';
import {
  publicKeySpkiSha256,
  verifyLedgerSignature,
  type DetachedLedgerSignature
} from '@topomare/migration-tools';

const IMPORT_LOCK_NAMESPACE = 9_465_217;
const QUERY_CHUNK_SIZE = 5_000;
const MAX_SERIALIZABLE_ATTEMPTS = 3;

export type FederatedSubjectLinkImportErrorCode =
  | 'EXPECTED_ISSUER_MISMATCH'
  | 'EXPECTED_KEY_MISMATCH'
  | 'EXPECTED_ARTIFACT_MISMATCH'
  | 'CAPTURE_EPOCH_MISMATCH'
  | 'LEDGER_IDENTITY_CONFLICT'
  | 'UNKNOWN_IDENTITY'
  | 'UNKNOWN_SCOPE'
  | 'LOCAL_LINK_STATE_INVALID'
  | 'IDENTITY_LINK_COLLISION'
  | 'REVOKED_LINK'
  | 'UNDECLARED_ACTIVE_LINK'
  | 'UNPROVEN_EXISTING_LINK'
  | 'REPLAY_DIVERGED'
  | 'LOCAL_STATE_CHANGED'
  | 'PLAN_APPROVAL_MISMATCH'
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
  ledger: IdentityMigrationLedgerV2;
  signature: DetachedLedgerSignature;
  publicKeySpkiSha256: string;
  expectations: IdentityLedgerImportExpectationsV1;
  captureEpochManifestSha256: string;
}

export interface VerifyIdentityLedgerArtifactInput {
  ledgerInput: unknown;
  signatureInput: unknown;
  publicKey: string | Buffer;
  expectationsInput: unknown;
  captureEpochManifestSha256: string;
}

export type RawIdentityLedgerArtifactInput = VerifyIdentityLedgerArtifactInput;

export function verifyIdentityLedgerArtifact(
  input: VerifyIdentityLedgerArtifactInput
): VerifiedIdentityLedgerArtifact {
  const ledger = IdentityMigrationLedgerV2Schema.parse(input.ledgerInput);
  const signature = verifyLedgerSignature(ledger, input.signatureInput, input.publicKey);
  const expectations = IdentityLedgerImportExpectationsV1Schema.parse(
    input.expectationsInput
  );
  const publicKeyFingerprint = publicKeySpkiSha256(input.publicKey);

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
  if (publicKeyFingerprint !== expectations.expectedPublicKeySpkiSha256) {
    throw new FederatedSubjectLinkImportError(
      'EXPECTED_ARTIFACT_MISMATCH',
      'The signing key fingerprint does not match the operator expectation.'
    );
  }
  if (
    canonicalJson(ledger.evidenceDigests) !==
      canonicalJson(expectations.expectedEvidenceDigests) ||
    ledger.providerNamespaces.piwigo !==
      expectations.expectedProviderNamespaces.piwigo ||
    ledger.providerNamespaces.wabp !==
      expectations.expectedProviderNamespaces.wabp ||
    ledger.operatorConsoleOwnerTopomareUserId !==
      expectations.expectedComposition.operatorConsoleOwnerTopomareUserId ||
    ledger.composition.operatorMappingSha256 !==
      expectations.expectedComposition.operatorMappingSha256 ||
    ledger.composition.reconciliationReportSha256 !==
      expectations.expectedComposition.reconciliationReportSha256 ||
    canonicalJson(ledger.composition.joinToken) !==
      canonicalJson(expectations.expectedComposition.joinToken)
  ) {
    throw new FederatedSubjectLinkImportError(
      'EXPECTED_ARTIFACT_MISMATCH',
      'The verified ledger does not match the complete operator expectation artifact.'
    );
  }
  if (
    ledger.composition.captureEpochSha256 !==
      expectations.expectedComposition.captureEpochSha256 ||
    ledger.composition.captureEpochSha256 !== input.captureEpochManifestSha256
  ) {
    throw new FederatedSubjectLinkImportError(
      'CAPTURE_EPOCH_MISMATCH',
      'The verified ledger is not bound to the supplied capture-epoch manifest bytes.'
    );
  }

  return {
    ledger,
    signature,
    publicKeySpkiSha256: publicKeyFingerprint,
    expectations,
    captureEpochManifestSha256: input.captureEpochManifestSha256
  };
}

export interface LocalFederatedSubjectLink {
  issuer: string;
  subject: string;
  identityId: string;
  topomareUserId: string;
  verifiedAt: Date;
  revokedAt: Date | null;
}

export interface FederatedSubjectLinkLocalSnapshot {
  identityIds: readonly string[];
  scopeIds: readonly string[];
  existingLinks: readonly LocalFederatedSubjectLink[];
  replayReceiptVerified?: boolean;
}

export interface PlannedFederatedSubjectLink {
  issuer: string;
  subject: string;
  identityId: string;
  topomareUserId: string;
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
  version: 2;
  mode: 'dry-run' | 'apply';
  issuer: string;
  ledgerGeneratedAt: string;
  ledgerContentSha256: string;
  signature: {
    algorithm: 'Ed25519';
    keyId: string;
    publicKeySpkiSha256: string;
  };
  evidenceDigests: {
    oidcEnrollment: string;
    piwigo: string;
    wabp: string;
  };
  captureEpochManifestSha256: string;
  providerNamespaces: {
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
    topomareUserId: string;
    subjectSha256: string;
    action: 'create' | 'unchanged';
  }>;
}

type ImportReadClient = Pick<
  Prisma.TransactionClient,
  'waIdentity' | 'botProfile' | 'federatedSubjectLink' | 'auditLog'
>;

export function buildFederatedSubjectLinkImportPlan(
  ledger: IdentityMigrationLedgerV2,
  snapshot: FederatedSubjectLinkLocalSnapshot
): FederatedSubjectLinkImportPlan {
  const desired = desiredLinks(ledger);
  if (snapshot.existingLinks.length > 0 && snapshot.replayReceiptVerified !== true) {
    throw new FederatedSubjectLinkImportError(
      'UNPROVEN_EXISTING_LINK',
      'Existing same-issuer links are not backed by the exact immutable import receipt.'
    );
  }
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
    ledger.rows.flatMap((row) => row.wabpScopeLinks.map((link) => link.scopeId))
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
    if (
      existing.subject !== desiredLink.subject ||
      existing.topomareUserId !== desiredLink.topomareUserId ||
      existing.verifiedAt.toISOString() !== desiredLink.verifiedAt.toISOString()
    ) {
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
  const plan = {
    ...basePlan,
    planSha256: hashCanonical({
      issuer: basePlan.issuer,
      generatedAt: basePlan.generatedAt.toISOString(),
      requiredScopeIds,
      create: create.map(serializableLink),
      unchanged: unchanged.map(serializableLink)
    })
  };
  if (snapshot.replayReceiptVerified === true && plan.create.length > 0) {
    throw new FederatedSubjectLinkImportError(
      'REPLAY_DIVERGED',
      'A proven replay must contain every originally imported subject link.'
    );
  }
  return plan;
}

export async function planFederatedSubjectLinkImport(
  db: ImportReadClient,
  artifact: VerifiedIdentityLedgerArtifact
): Promise<FederatedSubjectLinkImportPlan> {
  const loaded = await loadLocalSnapshot(db, artifact);
  if (loaded.batchReceipt === null) {
    if (loaded.linkReceipts.length > 0) {
      throw new FederatedSubjectLinkImportError(
        'AUDIT_COLLISION',
        'Per-link import provenance exists without its deterministic batch receipt.'
      );
    }
    return buildFederatedSubjectLinkImportPlan(artifact.ledger, loaded.snapshot);
  }
  const replayPlan = buildFederatedSubjectLinkImportPlan(artifact.ledger, {
    ...loaded.snapshot,
    replayReceiptVerified: true
  });
  assertExactAuditRecord(loaded.batchReceipt, batchAuditRecord(artifact, replayPlan));
  const linkReceiptById = new Map(loaded.linkReceipts.map((receipt) => [receipt.id, receipt]));
  for (const link of replayPlan.unchanged) {
    const expected = linkAuditRecord(artifact, link);
    assertExactAuditRecord(linkReceiptById.get(expected.id) ?? null, expected);
  }
  return replayPlan;
}

export async function runFederatedSubjectLinkImport(input: {
  db: PrismaClient;
  artifactInput: RawIdentityLedgerArtifactInput;
  mode: 'dry-run' | 'apply';
  expectedPlanSha256?: string;
}): Promise<FederatedSubjectLinkImportReport> {
  // Reparse and reverify at the database boundary. A caller cannot verify an
  // object, mutate it, and then apply under stale signature metadata.
  const artifact = verifyIdentityLedgerArtifact(input.artifactInput);
  const preflight = await planFederatedSubjectLinkImport(input.db, artifact);
  if (input.mode === 'dry-run') {
    if (input.expectedPlanSha256 !== undefined) {
      throw new FederatedSubjectLinkImportError(
        'PLAN_APPROVAL_MISMATCH',
        'A dry run cannot accept an apply-plan approval digest.'
      );
    }
    return buildReport(artifact, preflight, 'dry-run');
  }
  if (input.expectedPlanSha256 !== preflight.planSha256) {
    throw new FederatedSubjectLinkImportError(
      'PLAN_APPROVAL_MISMATCH',
      'The apply plan does not match the explicitly approved dry-run digest.'
    );
  }

  const appliedPlan = await runSerializable(input.db, async (tx) => {
    await lockImport(tx, artifact.ledger.issuer, desiredIdentityIds(artifact.ledger));
    const lockedPlan = await planFederatedSubjectLinkImport(tx, artifact);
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
          topomareUserId: link.topomareUserId,
          identityId: link.identityId,
          verifiedAt: link.verifiedAt,
          revokedAt: null
        }
      });
    }
    for (const link of [...lockedPlan.create, ...lockedPlan.unchanged].sort(compareLinks)) {
      await ensureAuditRecord(tx, linkAuditRecord(artifact, link));
    }
    await ensureAuditRecord(tx, batchAuditRecord(artifact, lockedPlan));
    return lockedPlan;
  });

  return buildReport(artifact, appliedPlan, 'apply');
}

async function loadLocalSnapshot(
  db: ImportReadClient,
  artifact: VerifiedIdentityLedgerArtifact
): Promise<{
  snapshot: FederatedSubjectLinkLocalSnapshot;
  batchReceipt: ExistingAuditRecord | null;
  linkReceipts: ExistingAuditRecord[];
}> {
  const ledger = artifact.ledger;
  const identityIds = desiredIdentityIds(ledger);
  const requiredScopeIds = uniqueSorted(
    ledger.rows.flatMap((row) => row.wabpScopeLinks.map((link) => link.scopeId))
  );
  const desired = desiredLinks(ledger);
  const linkReceiptIds = desired.map((link) =>
    deterministicAuditId('link', artifact.signature.contentSha256, link.identityId)
  );
  const [identityRows, scopeRows, existingLinks, batchReceipt, linkReceipts] =
    await Promise.all([
    findIdentityIds(db, identityIds),
    findScopeIds(db, requiredScopeIds),
    db.federatedSubjectLink.findMany({
      where: { issuer: ledger.issuer },
      select: {
        issuer: true,
        subject: true,
        topomareUserId: true,
        identityId: true,
        verifiedAt: true,
        revokedAt: true
      },
      orderBy: [{ identityId: 'asc' }, { subject: 'asc' }]
    }),
    db.auditLog.findUnique({
      where: {
        id: deterministicAuditId('batch', artifact.signature.contentSha256, ledger.issuer)
      },
      select: auditRecordSelection
    }),
    db.auditLog.findMany({
      where: { id: { in: linkReceiptIds } },
      select: auditRecordSelection,
      orderBy: { id: 'asc' }
    })
  ]);
  return {
    snapshot: {
      identityIds: identityRows,
      scopeIds: scopeRows,
      existingLinks
    },
    batchReceipt,
    linkReceipts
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
  const rows = await Promise.all(chunks(scopeIds).map((ids) => db.botProfile.findMany({
    where: { id: { in: ids } },
    select: { id: true },
    orderBy: { id: 'asc' }
  })));
  return uniqueSorted(rows.flat().map((row) => row.id));
}

function desiredLinks(ledger: IdentityMigrationLedgerV2): PlannedFederatedSubjectLink[] {
  const verifiedAt = new Date(ledger.generatedAt);
  return ledger.rows.flatMap((row) => row.wabpIdentities.map((identity) => ({
    issuer: ledger.issuer,
    subject: row.oidcIdentity.providerSubject,
    identityId: identity.providerSubject,
    topomareUserId: row.topomareUserId,
    verifiedAt
  }))).sort(compareLinks);
}

function desiredIdentityIds(ledger: IdentityMigrationLedgerV2): string[] {
  return uniqueSorted(ledger.rows.flatMap((row) =>
    row.wabpIdentities.map((identity) => identity.providerSubject)
  ));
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
    version: 2,
    mode,
    issuer: plan.issuer,
    ledgerGeneratedAt: artifact.ledger.generatedAt,
    ledgerContentSha256: artifact.signature.contentSha256,
    signature: {
      algorithm: artifact.signature.algorithm,
      keyId: artifact.signature.keyId,
      publicKeySpkiSha256: artifact.publicKeySpkiSha256
    },
    evidenceDigests: { ...artifact.ledger.evidenceDigests },
    captureEpochManifestSha256: artifact.captureEpochManifestSha256,
    providerNamespaces: {
      piwigo: artifact.ledger.providerNamespaces.piwigo,
      wabp: artifact.ledger.providerNamespaces.wabp
    },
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
      topomareUserId: link.topomareUserId,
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

const auditRecordSelection = {
  id: true,
  action: true,
  actorIdentityId: true,
  scopeId: true,
  groupId: true,
  targetJson: true,
  metadataJson: true
} as const;

interface ExistingAuditRecord {
  id: string;
  action: string;
  actorIdentityId: string | null;
  scopeId: string | null;
  groupId: string | null;
  targetJson: Prisma.JsonValue | null;
  metadataJson: Prisma.JsonValue | null;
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
      topomareUserId: link.topomareUserId,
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
      requiredScopeCount: plan.requiredScopeIds.length,
      desiredProjectionSha256: hashCanonical({
        issuer: plan.issuer,
        generatedAt: plan.generatedAt.toISOString(),
        requiredScopeIds: plan.requiredScopeIds,
        links: [...plan.create, ...plan.unchanged]
          .sort(compareLinks)
          .map(serializableLink)
      })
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
    publicKeySpkiSha256: artifact.publicKeySpkiSha256,
    captureEpochManifestSha256: artifact.captureEpochManifestSha256,
    oidcEnrollmentEvidenceSha256: artifact.ledger.evidenceDigests.oidcEnrollment,
    piwigoEvidenceSha256: artifact.ledger.evidenceDigests.piwigo,
    wabpEvidenceSha256: artifact.ledger.evidenceDigests.wabp,
    operatorMappingSha256: artifact.ledger.composition.operatorMappingSha256,
    reconciliationReportSha256:
      artifact.ledger.composition.reconciliationReportSha256,
    wabpProviderNamespace: artifact.ledger.providerNamespaces.wabp
  };
}

async function ensureAuditRecord(
  tx: Prisma.TransactionClient,
  record: AuditRecord
): Promise<void> {
  const existing = await tx.auditLog.findUnique({
    where: { id: record.id },
    select: auditRecordSelection
  });
  if (existing) {
    assertExactAuditRecord(existing, record);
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

function assertExactAuditRecord(
  existing: ExistingAuditRecord | null,
  record: AuditRecord
): void {
  if (existing === null) {
    throw new FederatedSubjectLinkImportError(
      'UNPROVEN_EXISTING_LINK',
      'Existing subject links have incomplete immutable import provenance.'
    );
  }
  const expected = canonicalJson({
    action: record.action,
    actorIdentityId: null,
    scopeId: null,
    groupId: null,
    targetJson: record.targetJson,
    metadataJson: record.metadataJson
  });
  if (canonicalJson({
    action: existing.action,
    actorIdentityId: existing.actorIdentityId,
    scopeId: existing.scopeId,
    groupId: existing.groupId,
    targetJson: existing.targetJson,
    metadataJson: existing.metadataJson
  }) !== expected) {
    throw new FederatedSubjectLinkImportError(
      'AUDIT_COLLISION',
      `Deterministic audit id ${record.id} is occupied by different provenance.`
    );
  }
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
  left: Pick<PlannedFederatedSubjectLink, 'identityId' | 'subject'>,
  right: Pick<PlannedFederatedSubjectLink, 'identityId' | 'subject'>
): number {
  return left.identityId.localeCompare(right.identityId) || left.subject.localeCompare(right.subject);
}

function serializableLink(link: PlannedFederatedSubjectLink): Record<string, string> {
  return {
    issuer: link.issuer,
    subject: link.subject,
    identityId: link.identityId,
    topomareUserId: link.topomareUserId,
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
