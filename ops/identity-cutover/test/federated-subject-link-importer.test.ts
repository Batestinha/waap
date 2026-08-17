import { generateKeyPairSync } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import {
  IdentityLedgerImportExpectationsV1Schema,
  IdentityMigrationLedgerV2Schema,
  type IdentityMigrationLedgerV2
} from '@topomare/contracts';
import { publicKeySpkiSha256, signLedger } from '@topomare/migration-tools';
import {
  buildFederatedSubjectLinkImportPlan,
  FederatedSubjectLinkImportError,
  planFederatedSubjectLinkImport,
  runFederatedSubjectLinkImport,
  type FederatedSubjectLinkLocalSnapshot,
  type RawIdentityLedgerArtifactInput,
  verifyIdentityLedgerArtifact
} from '../src/federated-subject-link-importer.js';
import { parseCliArguments } from '../src/import-federated-subject-links.js';

const issuer = 'https://accounts.topomare.test/realms/topomare';
const generatedAt = '2026-08-16T10:00:00+00:00';
const topomareUserId = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const identityOne = 'cm4waidentity0001abcdefghij';
const identityTwo = 'cm4waidentity0002abcdefghij';
const scopeOne = 'cm4scope0001abcdefghijklmno';
const captureEpochManifestSha256 = '9'.repeat(64);

function ledger(): IdentityMigrationLedgerV2 {
  return IdentityMigrationLedgerV2Schema.parse({
    version: 2,
    issuer,
    providerNamespaces: {
      oidc: issuer,
      piwigo: 'piwigo-production',
      wabp: 'wabp-production'
    },
    generatedAt,
    operatorConsoleOwnerTopomareUserId: topomareUserId,
    rows: [{
      topomareUserId,
      displayName: 'Private fixture user',
      accountState: 'ACTIVE',
      oidcIdentity: { providerNamespace: issuer, providerSubject: 'central-subject-1' },
      piwigoIdentity: { providerNamespace: 'piwigo-production', providerSubject: 2 },
      wabpIdentities: [identityTwo, identityOne].map((providerSubject) => ({
        providerNamespace: 'wabp-production', providerSubject
      })),
      wabpScopeLinks: [{
        wabpProviderNamespace: 'wabp-production',
        wabpProviderSubject: identityOne,
        scopeId: scopeOne,
        piwigoProviderNamespace: 'piwigo-production',
        piwigoProviderSubject: 2
      }],
      grants: [
        { applicationKey: 'gallery', roleKey: 'admin' },
        { applicationKey: 'operator-console', roleKey: 'platform-operator' }
      ]
    }],
    evidenceDigests: {
      oidcEnrollment: 'c'.repeat(64),
      piwigo: 'a'.repeat(64),
      wabp: 'b'.repeat(64)
    },
    composition: {
      captureEpochSha256: captureEpochManifestSha256,
      operatorMappingSha256: 'd'.repeat(64),
      reconciliationReportSha256: 'e'.repeat(64),
      joinToken: {
        algorithm: 'HMAC-SHA-256',
        domain: 'topomare.identity-migration.wabp-piwigo-join.v1'
      }
    }
  });
}

function snapshot(
  overrides: Partial<FederatedSubjectLinkLocalSnapshot> = {}
): FederatedSubjectLinkLocalSnapshot {
  return {
    identityIds: [identityTwo, identityOne],
    scopeIds: [scopeOne],
    existingLinks: [],
    ...overrides
  };
}

function artifactInput(): RawIdentityLedgerArtifactInput {
  const value = ledger();
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const expectationsInput = IdentityLedgerImportExpectationsV1Schema.parse({
    schemaVersion: 1,
    expectedIssuer: issuer,
    expectedKeyId: 'test-key',
    expectedPublicKeySpkiSha256: publicKeySpkiSha256(publicKey),
    expectedEvidenceDigests: value.evidenceDigests,
    expectedProviderNamespaces: {
      piwigo: value.providerNamespaces.piwigo,
      wabp: value.providerNamespaces.wabp
    },
    expectedComposition: {
      operatorConsoleOwnerTopomareUserId: value.operatorConsoleOwnerTopomareUserId,
      ...value.composition
    }
  });
  return {
    ledgerInput: value,
    signatureInput: signLedger(value, keys.privateKey, 'test-key'),
    publicKey,
    captureEpochManifestSha256,
    expectationsInput
  };
}

function expectCode(operation: () => unknown, code: string): void {
  try {
    operation();
    expect.unreachable('import planning should have failed');
  } catch (error) {
    expect(error).toBeInstanceOf(FederatedSubjectLinkImportError);
    expect((error as FederatedSubjectLinkImportError).code).toBe(code);
  }
}

describe('v2 federated subject-link import planning', () => {
  it('plans one canonical user across multiple stable WABP identities deterministically', () => {
    const plan = buildFederatedSubjectLinkImportPlan(ledger(), snapshot());
    expect(plan.create.map((link) => link.identityId)).toEqual([identityOne, identityTwo]);
    expect(new Set(plan.create.map((link) => link.topomareUserId)))
      .toEqual(new Set([topomareUserId]));
    expect(plan.requiredScopeIds).toEqual([scopeOne]);
    expect(buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
      identityIds: [identityOne, identityTwo]
    }))).toEqual(plan);
  });

  it('fails closed on unknown anchors and subject or canonical-user collisions', () => {
    expectCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({ identityIds: [identityOne] })),
      'UNKNOWN_IDENTITY'
    );
    expectCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({ scopeIds: [] })),
      'UNKNOWN_SCOPE'
    );
    const base = {
      issuer,
      identityId: identityOne,
      subject: 'central-subject-1',
      topomareUserId,
      verifiedAt: new Date(generatedAt),
      revokedAt: null
    };
    for (const existing of [
      { ...base, subject: 'different-subject' },
      { ...base, topomareUserId: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2b' }
    ]) {
      expectCode(
        () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
          existingLinks: [existing],
          replayReceiptVerified: true
        })),
        'IDENTITY_LINK_COLLISION'
      );
    }
  });

  it('rejects preseeded exact links and permits unchanged only for a proven complete replay', () => {
    const exactLink = {
      issuer,
      identityId: identityOne,
      subject: 'central-subject-1',
      topomareUserId,
      verifiedAt: new Date(generatedAt),
      revokedAt: null
    };
    expectCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
        existingLinks: [exactLink]
      })),
      'UNPROVEN_EXISTING_LINK'
    );
    expectCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
        existingLinks: [exactLink],
        replayReceiptVerified: true
      })),
      'REPLAY_DIVERGED'
    );
    const plan = buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
      existingLinks: [{
        ...exactLink
      }, {
        ...exactLink,
        identityId: identityTwo
      }],
      replayReceiptVerified: true
    }));
    expect(plan.create).toEqual([]);
    expect(plan.unchanged.map((link) => link.identityId)).toEqual([identityOne, identityTwo]);

    expectCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
        existingLinks: [{
          ...exactLink,
          verifiedAt: new Date('2026-08-15T10:00:00.000Z')
        }, {
          ...exactLink,
          identityId: identityTwo
        }],
        replayReceiptVerified: true
      })),
      'IDENTITY_LINK_COLLISION'
    );
  });

  it('requires every deterministic per-link audit receipt on replay', async () => {
    const input = artifactInput();
    const db = memoryDatabase();
    const dryRun = await runFederatedSubjectLinkImport({
      db,
      artifactInput: input,
      mode: 'dry-run'
    });
    await runFederatedSubjectLinkImport({
      db,
      artifactInput: input,
      mode: 'apply',
      expectedPlanSha256: dryRun.planSha256
    });

    const memory = db as unknown as MemoryDatabase;
    const linkReceiptIndex = memory.records.audits.findIndex((record) =>
      record.action === 'identity.federated_subject_link.import'
    );
    expect(linkReceiptIndex).toBeGreaterThanOrEqual(0);
    const [removed] = memory.records.audits.splice(linkReceiptIndex, 1);
    await expect(planFederatedSubjectLinkImport(
      db,
      verifyIdentityLedgerArtifact(input)
    )).rejects.toMatchObject({ code: 'UNPROVEN_EXISTING_LINK' });

    memory.records.audits.push({
      ...removed!,
      metadataJson: { tampered: true }
    });
    await expect(planFederatedSubjectLinkImport(
      db,
      verifyIdentityLedgerArtifact(input)
    )).rejects.toMatchObject({ code: 'AUDIT_COLLISION' });
  });
});

describe('v2 federated subject-link dry run', () => {
  it('performs no writes and reports stable Topomare provenance without raw subjects', async () => {
    const create = vi.fn();
    const transaction = vi.fn();
    const db = {
      waIdentity: { findMany: vi.fn(async () => [{ id: identityOne }, { id: identityTwo }]) },
      scope: { findMany: vi.fn(async () => [{ id: scopeOne }]) },
      federatedSubjectLink: { findMany: vi.fn(async () => []), create },
      auditLog: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        create: vi.fn()
      },
      $transaction: transaction
    } as unknown as PrismaClient;
    const report = await runFederatedSubjectLinkImport({
      db,
      artifactInput: artifactInput(),
      mode: 'dry-run'
    });
    expect(report.totals).toMatchObject({ create: 2, unchanged: 0 });
    expect(report.links.every((link) => link.topomareUserId === topomareUserId)).toBe(true);
    expect(JSON.stringify(report)).not.toContain('central-subject-1');
    expect(create).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('requires exact reviewed plan approval for apply and forbids it for dry-run', async () => {
    const db = {
      waIdentity: { findMany: vi.fn(async () => [{ id: identityOne }, { id: identityTwo }]) },
      scope: { findMany: vi.fn(async () => [{ id: scopeOne }]) },
      federatedSubjectLink: { findMany: vi.fn(async () => []) },
      auditLog: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => [])
      },
      $transaction: vi.fn()
    } as unknown as PrismaClient;
    await expect(runFederatedSubjectLinkImport({
      db, artifactInput: artifactInput(), mode: 'apply', expectedPlanSha256: '0'.repeat(64)
    })).rejects.toMatchObject({ code: 'PLAN_APPROVAL_MISMATCH' });
    await expect(runFederatedSubjectLinkImport({
      db, artifactInput: artifactInput(), mode: 'dry-run', expectedPlanSha256: '0'.repeat(64)
    })).rejects.toMatchObject({ code: 'PLAN_APPROVAL_MISMATCH' });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('reverifies raw bytes before any database read and rejects post-verification mutation', async () => {
    const input = artifactInput();
    const mutated = {
      ...(input.ledgerInput as IdentityMigrationLedgerV2),
      rows: [{
        ...(input.ledgerInput as IdentityMigrationLedgerV2).rows[0]!,
        displayName: 'Mutated after signing'
      }]
    };
    const findMany = vi.fn();
    const db = {
      waIdentity: { findMany },
      scope: { findMany },
      federatedSubjectLink: { findMany },
      auditLog: { findUnique: vi.fn(), findMany: vi.fn() }
    } as unknown as PrismaClient;
    await expect(runFederatedSubjectLinkImport({
      db,
      artifactInput: { ...input, ledgerInput: mutated },
      mode: 'dry-run'
    })).rejects.toThrow(/digest/u);
    expect(findMany).not.toHaveBeenCalled();
    expect(db.auditLog.findUnique).not.toHaveBeenCalled();
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('rejects an invalid signature before any database read', async () => {
    const input = artifactInput();
    const signature = input.signatureInput as { signatureBase64: string };
    const findMany = vi.fn();
    const db = {
      waIdentity: { findMany },
      scope: { findMany },
      federatedSubjectLink: { findMany },
      auditLog: { findUnique: vi.fn(), findMany: vi.fn() }
    } as unknown as PrismaClient;
    await expect(runFederatedSubjectLinkImport({
      db,
      artifactInput: {
        ...input,
        signatureInput: { ...signature, signatureBase64: Buffer.alloc(64).toString('base64') }
      },
      mode: 'dry-run'
    })).rejects.toThrow(/signature/iu);
    expect(findMany).not.toHaveBeenCalled();
    expect(db.auditLog.findUnique).not.toHaveBeenCalled();
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });
});

describe('v2 importer CLI validation', () => {
  const required = [
    '--capture-epoch-manifest', '/secure/capture.json',
    '--ledger', '/secure/ledger.json',
    '--signature', '/secure/ledger.signature.json',
    '--public-key', '/secure/ledger.public.pem',
    '--expectations', '/secure/expectations.json',
    '--database-url-file', '/secure/database-url',
    '--report', '/secure/report.json'
  ];

  it('has no v1 digest flags and requires manifest plus reviewed artifacts', () => {
    expect(parseCliArguments(['--dry-run', ...required])).toMatchObject({
      mode: 'dry-run',
      captureEpochManifestPath: '/secure/capture.json',
      expectationsPath: '/secure/expectations.json'
    });
    expect(() => parseCliArguments([
      '--dry-run', ...required, '--expected-wabp-source-digest', 'b'.repeat(64)
    ])).toThrow(/unknown/iu);
    expect(() => parseCliArguments(['--dry-run', ...required.slice(2)])).toThrow();
  });

  it('requires a plan digest only for apply', () => {
    expect(() => parseCliArguments(['--apply', ...required])).toThrow();
    expect(parseCliArguments([
      '--apply', ...required, '--expected-plan-sha256', 'a'.repeat(64)
    ])).toMatchObject({ mode: 'apply', expectedPlanSha256: 'a'.repeat(64) });
    expect(() => parseCliArguments([
      '--dry-run', ...required, '--expected-plan-sha256', 'a'.repeat(64)
    ])).toThrow();
  });
});

interface MemoryAuditRecord {
  id: string;
  action: string;
  actorIdentityId: string | null;
  scopeId: string | null;
  groupId: string | null;
  targetJson: unknown;
  metadataJson: unknown;
}

interface MemoryDatabase {
  records: {
    links: Array<{
      issuer: string;
      subject: string;
      identityId: string;
      topomareUserId: string;
      verifiedAt: Date;
      revokedAt: Date | null;
    }>;
    audits: MemoryAuditRecord[];
  };
}

function memoryDatabase(): PrismaClient {
  const records: MemoryDatabase['records'] = { links: [], audits: [] };
  const db = {
    records,
    waIdentity: {
      findMany: vi.fn(async () => [{ id: identityOne }, { id: identityTwo }])
    },
    scope: { findMany: vi.fn(async () => [{ id: scopeOne }]) },
    federatedSubjectLink: {
      findMany: vi.fn(async () => [...records.links]),
      create: vi.fn(async ({ data }: { data: MemoryDatabase['records']['links'][number] }) => {
        records.links.push({ ...data });
        return data;
      })
    },
    auditLog: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        records.audits.find((record) => record.id === where.id) ?? null
      ),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        const ids = new Set(where.id.in);
        return records.audits
          .filter((record) => ids.has(record.id))
          .sort((left, right) => left.id.localeCompare(right.id));
      }),
      create: vi.fn(async ({ data }: {
        data: Pick<MemoryAuditRecord, 'id' | 'action' | 'targetJson' | 'metadataJson'>;
      }) => {
        const record: MemoryAuditRecord = {
          ...data,
          actorIdentityId: null,
          scopeId: null,
          groupId: null
        };
        records.audits.push(record);
        return record;
      })
    },
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => operation(db))
  };
  return db as unknown as PrismaClient;
}
