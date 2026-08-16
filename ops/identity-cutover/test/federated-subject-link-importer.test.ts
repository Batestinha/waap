import type { PrismaClient } from '@prisma/client';
import {
  IdentityMigrationLedgerV1Schema,
  type IdentityMigrationLedgerV1
} from '@topomare/contracts';
import {
  buildFederatedSubjectLinkImportPlan,
  FederatedSubjectLinkImportError,
  runFederatedSubjectLinkImport,
  type FederatedSubjectLinkLocalSnapshot,
  type VerifiedIdentityLedgerArtifact
} from '../src/federated-subject-link-importer.js';
import { parseCliArguments } from '../src/import-federated-subject-links.js';

const issuer = 'https://accounts.topomare.test/realms/topomare';
const generatedAt = '2026-08-16T10:00:00+00:00';
const identityOne = 'cm4waidentity0001abcdefghij';
const identityTwo = 'cm4waidentity0002abcdefghij';
const scopeOne = 'cm4scope0001abcdefghijklmno';

function ledger(overrides: Partial<IdentityMigrationLedgerV1> = {}): IdentityMigrationLedgerV1 {
  return IdentityMigrationLedgerV1Schema.parse({
    version: 1,
    issuer,
    generatedAt,
    rows: [{
      topomareUserId: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a',
      oidcSubject: 'central-subject-1',
      accountState: 'ACTIVE',
      piwigoUserId: 2,
      waIdentityIds: [identityTwo, identityOne],
      waScopeLinks: [{
        waIdentityId: identityOne,
        scopeId: scopeOne,
        piwigoUserId: 2
      }],
      grants: []
    }],
    sourceDigests: {
      piwigo: 'a'.repeat(64),
      wabp: 'b'.repeat(64)
    },
    ...overrides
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

function expectImportCode(operation: () => unknown, code: string): void {
  try {
    operation();
    expect.unreachable('import planning should have failed');
  } catch (error) {
    expect(error).toBeInstanceOf(FederatedSubjectLinkImportError);
    expect((error as FederatedSubjectLinkImportError).code).toBe(code);
  }
}

describe('federated subject-link import planning', () => {
  it('allows one central subject to explicitly own multiple stable identities', () => {
    const plan = buildFederatedSubjectLinkImportPlan(ledger(), snapshot());

    expect(plan.create.map((link) => link.identityId)).toEqual([identityOne, identityTwo]);
    expect(new Set(plan.create.map((link) => link.subject))).toEqual(new Set(['central-subject-1']));
    expect(plan.requiredScopeIds).toEqual([scopeOne]);
    expect(plan.generatedAt).toEqual(new Date(generatedAt));
  });

  it('produces a deterministic plan independent of local query ordering', () => {
    const first = buildFederatedSubjectLinkImportPlan(ledger(), snapshot());
    const second = buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
      identityIds: [identityOne, identityTwo],
      scopeIds: [scopeOne]
    }));

    expect(second).toEqual(first);
  });

  it('fails closed on unknown identity and scope anchors', () => {
    expectImportCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({ identityIds: [identityOne] })),
      'UNKNOWN_IDENTITY'
    );
    expectImportCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({ scopeIds: [] })),
      'UNKNOWN_SCOPE'
    );
  });

  it('fails closed on conflicting, revoked, and undeclared active links', () => {
    const baseLink = {
      issuer,
      identityId: identityOne,
      subject: 'central-subject-1',
      verifiedAt: new Date(generatedAt),
      revokedAt: null
    };
    expectImportCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
        existingLinks: [{ ...baseLink, subject: 'different-central-subject' }]
      })),
      'IDENTITY_LINK_COLLISION'
    );
    expectImportCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
        existingLinks: [{ ...baseLink, revokedAt: new Date('2026-08-16T11:00:00.000Z') }]
      })),
      'REVOKED_LINK'
    );
    expectImportCode(
      () => buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
        existingLinks: [{
          ...baseLink,
          identityId: 'cm4waidentity9999abcdefghij'
        }]
      })),
      'UNDECLARED_ACTIVE_LINK'
    );
  });

  it('treats an exact active binding as an idempotent no-op', () => {
    const plan = buildFederatedSubjectLinkImportPlan(ledger(), snapshot({
      existingLinks: [{
        issuer,
        identityId: identityOne,
        subject: 'central-subject-1',
        verifiedAt: new Date('2026-08-15T10:00:00.000Z'),
        revokedAt: null
      }]
    }));

    expect(plan.create.map((link) => link.identityId)).toEqual([identityTwo]);
    expect(plan.unchanged.map((link) => link.identityId)).toEqual([identityOne]);
  });

  it('defensively rejects a duplicate identity even if a caller bypasses central parsing', () => {
    const valid = ledger();
    const bypassed = {
      ...valid,
      rows: [{
        ...valid.rows[0]!,
        waIdentityIds: [identityOne, identityOne]
      }]
    } as IdentityMigrationLedgerV1;
    expectImportCode(
      () => buildFederatedSubjectLinkImportPlan(bypassed, snapshot()),
      'LEDGER_IDENTITY_CONFLICT'
    );
  });
});

describe('federated subject-link dry run', () => {
  it('performs zero database writes and redacts raw central subjects from its report', async () => {
    const sourceLedger = ledger();
    const create = vi.fn();
    const auditCreate = vi.fn();
    const transaction = vi.fn();
    const db = {
      waIdentity: {
        findMany: vi.fn(async () => [{ id: identityOne }, { id: identityTwo }])
      },
      scope: {
        findMany: vi.fn(async () => [{ id: scopeOne }])
      },
      federatedSubjectLink: {
        findMany: vi.fn(async () => []),
        create
      },
      auditLog: { create: auditCreate },
      $transaction: transaction
    } as unknown as PrismaClient;
    const artifact: VerifiedIdentityLedgerArtifact = {
      ledger: sourceLedger,
      signature: {
        algorithm: 'Ed25519',
        keyId: 'test-key',
        contentSha256: 'd'.repeat(64),
        signatureBase64: `${'A'.repeat(86)}==`
      }
    };

    const report = await runFederatedSubjectLinkImport({ db, artifact, mode: 'dry-run' });

    expect(report.totals).toMatchObject({ create: 2, unchanged: 0 });
    expect(JSON.stringify(report)).not.toContain('central-subject-1');
    expect(create).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('federated subject-link importer CLI validation', () => {
  const requiredArguments = [
    '--ledger', '/secure/ledger.json',
    '--signature', '/secure/ledger.signature.json',
    '--public-key', '/secure/ledger.public.pem',
    '--expected-key-id', 'cutover-key',
    '--expected-issuer', issuer,
    '--expected-wabp-source-digest', 'b'.repeat(64),
    '--report', '/secure/report.json'
  ];

  it('accepts a fully explicit dry-run request', () => {
    expect(parseCliArguments(['--dry-run', ...requiredArguments])).toEqual({
      mode: 'dry-run',
      ledgerPath: '/secure/ledger.json',
      signaturePath: '/secure/ledger.signature.json',
      publicKeyPath: '/secure/ledger.public.pem',
      expectedKeyId: 'cutover-key',
      expectedIssuer: issuer,
      expectedWabpSourceDigest: 'b'.repeat(64),
      reportPath: '/secure/report.json'
    });
  });

  it('rejects ambiguous mode, implicit database flags, and malformed digests', () => {
    expect(() => parseCliArguments([
      '--dry-run', '--apply', ...requiredArguments
    ])).toThrow(/exactly one/u);
    expect(() => parseCliArguments([
      '--dry-run', ...requiredArguments, '--database-url', 'postgresql://example.invalid/db'
    ])).toThrow(/unknown/iu);
    expect(() => parseCliArguments([
      '--dry-run',
      ...requiredArguments.slice(0, -4),
      '--expected-wabp-source-digest', 'not-a-digest',
      '--report', '/secure/report.json'
    ])).toThrow();
  });
});
