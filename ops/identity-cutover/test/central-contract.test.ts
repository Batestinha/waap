import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { IdentityMigrationLedgerV1Schema } from '@topomare/contracts';
import { verifyLedgerSignature } from '@topomare/migration-tools';
import {
  FederatedSubjectLinkImportError,
  verifyIdentityLedgerArtifact
} from '../src/federated-subject-link-importer.js';

const fixtureBase = new URL('./fixtures/', import.meta.url);
const toolBase = new URL('../', import.meta.url);

async function goldenInputs(): Promise<{
  ledgerInput: unknown;
  signatureInput: unknown;
  publicKey: string;
}> {
  return {
    ledgerInput: JSON.parse(await readFile(
      new URL('identity-ledger-cuid-v1.json', fixtureBase),
      'utf8'
    )) as unknown,
    signatureInput: JSON.parse(await readFile(
      new URL('identity-ledger-cuid-v1.signature.json', fixtureBase),
      'utf8'
    )) as unknown,
    publicKey: await readFile(
      new URL('identity-ledger-cuid-v1.public.pem', fixtureBase),
      'utf8'
    )
  };
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('pinned Topomare identity-ledger contract', () => {
  it('matches the exact 28a05dc package and golden-fixture receipts', async () => {
    const receiptText = await readFile(new URL('CENTRAL-CONTRACT', toolBase), 'utf8');
    const receipt = Object.fromEntries(receiptText.trim().split('\n').map((line) => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));

    expect(receipt.source_commit).toBe('28a05dc8f968882ed0d4bb514dc0a6f5b99cac5d');
    const checks = [
      ['contracts_sha256', new URL('vendor/topomare-contracts-0.1.0-28a05dc.tgz', toolBase)],
      ['migration_tools_sha256', new URL('vendor/topomare-migration-tools-0.1.0-28a05dc.tgz', toolBase)],
      ['golden_ledger_sha256', new URL('test/fixtures/identity-ledger-cuid-v1.json', toolBase)],
      ['golden_signature_sha256', new URL('test/fixtures/identity-ledger-cuid-v1.signature.json', toolBase)],
      ['golden_public_key_sha256', new URL('test/fixtures/identity-ledger-cuid-v1.public.pem', toolBase)]
    ] as const;
    for (const [receiptKey, path] of checks) {
      expect(sha256(await readFile(path))).toBe(receipt[receiptKey]);
    }
  });

  it('parses and verifies the cross-repository CUID fixture through central packages', async () => {
    const inputs = await goldenInputs();
    const ledger = IdentityMigrationLedgerV1Schema.parse(inputs.ledgerInput);
    expect(ledger.rows[0]?.waIdentityIds).toEqual(['cm4waidentity0001abcdefghij']);
    expect(ledger.rows[0]?.waScopeLinks[0]?.scopeId).toBe('cm4scope0001abcdefghijklmno');
    expect(verifyLedgerSignature(ledger, inputs.signatureInput, inputs.publicKey).keyId)
      .toBe('golden-cuid-v1');

    const artifact = verifyIdentityLedgerArtifact({
      ...inputs,
      expectations: {
        expectedIssuer: ledger.issuer,
        expectedKeyId: 'golden-cuid-v1',
        expectedWabpSourceDigest: ledger.sourceDigests.wabp
      }
    });
    expect(artifact.ledger).toEqual(ledger);
  });

  it('rejects tampering and every explicit operator expectation mismatch', async () => {
    const inputs = await goldenInputs();
    const ledger = IdentityMigrationLedgerV1Schema.parse(inputs.ledgerInput);
    const expectations = {
      expectedIssuer: ledger.issuer,
      expectedKeyId: 'golden-cuid-v1',
      expectedWabpSourceDigest: ledger.sourceDigests.wabp
    };

    expect(() => verifyIdentityLedgerArtifact({
      ...inputs,
      ledgerInput: { ...ledger, generatedAt: '2026-08-16T10:00:01+00:00' },
      expectations
    })).toThrow(/digest/u);
    const wrongPublicKey = generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki',
      format: 'pem'
    });
    expect(() => verifyIdentityLedgerArtifact({
      ...inputs,
      publicKey: wrongPublicKey,
      expectations
    })).toThrow(/invalid/u);

    for (const [field, value, code] of [
      ['expectedKeyId', 'unexpected-key', 'EXPECTED_KEY_MISMATCH'],
      ['expectedIssuer', 'https://unexpected.topomare.test/realms/topomare', 'EXPECTED_ISSUER_MISMATCH'],
      ['expectedWabpSourceDigest', 'c'.repeat(64), 'EXPECTED_WABP_DIGEST_MISMATCH']
    ] as const) {
      try {
        verifyIdentityLedgerArtifact({
          ...inputs,
          expectations: { ...expectations, [field]: value }
        });
        expect.unreachable('verification should have failed');
      } catch (error) {
        expect(error).toBeInstanceOf(FederatedSubjectLinkImportError);
        expect((error as FederatedSubjectLinkImportError).code).toBe(code);
      }
    }
  });
});
