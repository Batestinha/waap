import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import {
  FederatedSubjectLinkImportError,
  runFederatedSubjectLinkImport,
  verifyIdentityLedgerArtifact,
  type VerifiedIdentityLedgerArtifact
} from '../src/federated-subject-link-importer.js';

const testDatabaseUrl = process.env.IDENTITY_CUTOVER_TEST_DATABASE_URL;
const describeDatabase = testDatabaseUrl ? describe : describe.skip;
const fixtureBase = new URL('./fixtures/', import.meta.url);
const issuer = 'https://accounts.topomare.test/realms/topomare';
const identityOne = 'cm4waidentity0001abcdefghij';
const identityTwo = 'cm4waidentity0002abcdefghij';
const scopeOne = 'cm4scope0001abcdefghijklmno';
const accountId = 'identity-cutover-integration-account';

function isolatedDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (!loopbackHosts.has(parsed.hostname) || !/(?:test|migrate)/u.test(parsed.pathname)) {
    throw new Error(
      'IDENTITY_CUTOVER_TEST_DATABASE_URL must target a loopback test or migration database.'
    );
  }
  return rawUrl;
}

async function loadArtifact(): Promise<VerifiedIdentityLedgerArtifact> {
  const ledgerInput = JSON.parse(await readFile(
    new URL('identity-ledger-cuid-v1.json', fixtureBase),
    'utf8'
  )) as unknown;
  const signatureInput = JSON.parse(await readFile(
    new URL('identity-ledger-cuid-v1.signature.json', fixtureBase),
    'utf8'
  )) as unknown;
  const publicKey = await readFile(
    new URL('identity-ledger-cuid-v1.public.pem', fixtureBase),
    'utf8'
  );
  return verifyIdentityLedgerArtifact({
    ledgerInput,
    signatureInput,
    publicKey,
    expectations: {
      expectedIssuer: issuer,
      expectedKeyId: 'golden-cuid-v1',
      expectedWabpSourceDigest: 'b'.repeat(64)
    }
  });
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describeDatabase('federated subject-link importer PostgreSQL integration', () => {
  let db: PrismaClient;
  let artifact: VerifiedIdentityLedgerArtifact;

  beforeAll(async () => {
    db = new PrismaClient({
      datasources: { db: { url: isolatedDatabaseUrl(testDatabaseUrl!) } }
    });
    artifact = await loadArtifact();
  });

  beforeEach(async () => {
    await db.federatedSubjectLink.deleteMany({ where: { issuer } });
    await db.auditLog.deleteMany({
      where: {
        OR: [
          { id: { startsWith: 'fsl_' } },
          { action: { startsWith: 'identity.federated_subject_link.' } }
        ]
      }
    });
    await db.scope.deleteMany({ where: { id: scopeOne } });
    await db.whatsAppAccount.deleteMany({ where: { id: accountId } });
    await db.waIdentity.deleteMany({ where: { id: { in: [identityOne, identityTwo] } } });

    await db.whatsAppAccount.create({ data: { id: accountId, displayName: 'Identity cutover test' } });
    await db.waIdentity.create({
      data: {
        id: identityOne,
        wid: 'identity-cutover-one@integration.test',
        displayName: 'Identity one'
      }
    });
    await db.scope.create({
      data: {
        id: scopeOne,
        whatsAppAccountId: accountId,
        kind: 'GLOBAL',
        name: 'Identity cutover scope'
      }
    });
  });

  afterAll(async () => {
    await db.federatedSubjectLink.deleteMany({ where: { issuer } });
    await db.auditLog.deleteMany({ where: { id: { startsWith: 'fsl_' } } });
    await db.scope.deleteMany({ where: { id: scopeOne } });
    await db.whatsAppAccount.deleteMany({ where: { id: accountId } });
    await db.waIdentity.deleteMany({ where: { id: { in: [identityOne, identityTwo] } } });
    await db.$disconnect();
  });

  it('dry-runs without writes, applies atomically, and replays idempotently', async () => {
    const dryRun = await runFederatedSubjectLinkImport({ db, artifact, mode: 'dry-run' });
    expect(dryRun.totals).toMatchObject({ create: 1, unchanged: 0 });
    expect(await db.federatedSubjectLink.count({ where: { issuer } })).toBe(0);
    expect(await db.auditLog.count({ where: { id: { startsWith: 'fsl_' } } })).toBe(0);

    const applied = await runFederatedSubjectLinkImport({ db, artifact, mode: 'apply' });
    expect(applied.totals).toMatchObject({ create: 1, unchanged: 0 });
    await expect(db.federatedSubjectLink.findUniqueOrThrow({
      where: { issuer_identityId: { issuer, identityId: identityOne } }
    })).resolves.toMatchObject({
      subject: 'keycloak-subject-golden',
      identityId: identityOne,
      revokedAt: null,
      verifiedAt: new Date('2026-08-16T10:00:00.000Z')
    });
    expect(await db.auditLog.count({ where: { id: { startsWith: 'fsl_' } } })).toBe(2);

    const replay = await runFederatedSubjectLinkImport({ db, artifact, mode: 'apply' });
    expect(replay.totals).toMatchObject({ create: 0, unchanged: 1 });
    expect(await db.federatedSubjectLink.count({ where: { issuer } })).toBe(1);
    const audits = await db.auditLog.findMany({ where: { id: { startsWith: 'fsl_' } } });
    expect(audits).toHaveLength(2);
    expect(JSON.stringify(audits)).not.toContain('keycloak-subject-golden');
  });

  it('enforces one issuer/identity owner while allowing one subject to own many identities', async () => {
    await db.waIdentity.create({
      data: { id: identityTwo, wid: 'identity-cutover-two@integration.test' }
    });
    await db.federatedSubjectLink.createMany({
      data: [identityOne, identityTwo].map((identityId) => ({
        issuer,
        subject: 'shared-central-subject',
        identityId,
        verifiedAt: new Date('2026-08-16T10:00:00.000Z')
      }))
    });
    expect(await db.federatedSubjectLink.count({
      where: { issuer, subject: 'shared-central-subject' }
    })).toBe(2);

    await expect(db.federatedSubjectLink.create({
      data: {
        issuer,
        subject: 'different-central-subject',
        identityId: identityOne,
        verifiedAt: new Date('2026-08-16T10:00:00.000Z')
      }
    })).rejects.toMatchObject({ code: 'P2002' });
    await expect(db.federatedSubjectLink.create({
      data: {
        issuer,
        subject: 'shared-central-subject',
        identityId: 'unknown-identity-anchor',
        verifiedAt: new Date('2026-08-16T10:00:00.000Z')
      }
    })).rejects.toMatchObject({ code: 'P2003' });
  });

  it('rolls link creation back when deterministic audit data collides', async () => {
    const auditId = `fsl_${sha256(
      `link\n${artifact.signature.contentSha256}\n${identityOne}`
    )}`;
    await db.auditLog.create({
      data: { id: auditId, action: 'identity-cutover.test-collision' }
    });

    try {
      await runFederatedSubjectLinkImport({ db, artifact, mode: 'apply' });
      expect.unreachable('apply should have failed on the audit collision');
    } catch (error) {
      expect(error).toBeInstanceOf(FederatedSubjectLinkImportError);
      expect((error as FederatedSubjectLinkImportError).code).toBe('AUDIT_COLLISION');
    }
    expect(await db.federatedSubjectLink.count({ where: { issuer } })).toBe(0);
    expect(await db.auditLog.count({
      where: { action: 'identity.federated_subject_link.import_batch' }
    })).toBe(0);
  });
});
