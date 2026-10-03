import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  CaptureEpochManifestV1Schema,
  IdentityMigrationLedgerV2Schema,
  canonicalJson
} from '@topomare/contracts';
import { verifyLedgerSignature } from '@topomare/migration-tools';
import {
  FederatedSubjectLinkImportError,
  verifyIdentityLedgerArtifact
} from '../src/federated-subject-link-importer.js';

const fixtureBase = new URL('./fixtures/', import.meta.url);
const toolBase = new URL('../', import.meta.url);

async function goldenInputs() {
  const manifestPayload = await readFile(
    new URL('capture-epoch-manifest-v1.json', fixtureBase), 'utf8'
  );
  return {
    ledgerInput: JSON.parse(await readFile(
      new URL('identity-ledger-cuid-v2.json', fixtureBase), 'utf8'
    )) as unknown,
    signatureInput: JSON.parse(await readFile(
      new URL('identity-ledger-cuid-v2.signature.json', fixtureBase), 'utf8'
    )) as unknown,
    publicKey: await readFile(
      new URL('identity-ledger-cuid-v2.public.pem', fixtureBase), 'utf8'
    ),
    expectationsInput: JSON.parse(await readFile(
      new URL('identity-ledger-cuid-v2.expectations.json', fixtureBase), 'utf8'
    )) as unknown,
    captureEpochManifestSha256: sha256(Buffer.from(manifestPayload, 'utf8')),
    manifestPayload
  };
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('pinned Topomare v2 identity-ledger contract', () => {
  it('matches exact c1d3238 package and golden-fixture receipts', async () => {
    const receiptText = await readFile(new URL('CENTRAL-CONTRACT', toolBase), 'utf8');
    const receipt = Object.fromEntries(receiptText.trim().split('\n').map((line) => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    expect(receipt.source_commit).toBe('c1d323890e1b33605328e617aa5f887e2f94657c');
    const checks = [
      ['contracts_sha256', new URL('vendor/topomare-contracts-0.1.0-c1d3238.tgz', toolBase)],
      ['migration_tools_sha256', new URL('vendor/topomare-migration-tools-0.1.0-c1d3238.tgz', toolBase)],
      ['golden_manifest_sha256', new URL('test/fixtures/capture-epoch-manifest-v1.json', toolBase)],
      ['golden_ledger_sha256', new URL('test/fixtures/identity-ledger-cuid-v2.json', toolBase)],
      ['golden_signature_sha256', new URL('test/fixtures/identity-ledger-cuid-v2.signature.json', toolBase)],
      ['golden_public_key_sha256', new URL('test/fixtures/identity-ledger-cuid-v2.public.pem', toolBase)],
      ['golden_expectations_sha256', new URL('test/fixtures/identity-ledger-cuid-v2.expectations.json', toolBase)]
    ] as const;
    for (const [receiptKey, path] of checks) {
      expect(sha256(await readFile(path))).toBe(receipt[receiptKey]);
    }
  });

  it('parses and verifies v2 bytes through only the pinned central packages', async () => {
    const inputs = await goldenInputs();
    const ledger = IdentityMigrationLedgerV2Schema.parse(inputs.ledgerInput);
    const manifest = CaptureEpochManifestV1Schema.parse(JSON.parse(inputs.manifestPayload));
    expect(canonicalJson(manifest)).toBe(inputs.manifestPayload);
    expect(ledger.version).toBe(2);
    expect(ledger.rows[0]?.wabpIdentities[0]?.providerSubject).toBe('identity-linked');
    expect(verifyLedgerSignature(ledger, inputs.signatureInput, inputs.publicKey).keyId)
      .toBe('golden-cuid-v2-c1d3238');
    expect(verifyIdentityLedgerArtifact(inputs).ledger).toEqual(ledger);
  });

  it('rejects signature, expectation, and capture-manifest mismatches', async () => {
    const inputs = await goldenInputs();
    const wrongPublicKey = generateKeyPairSync('ed25519').publicKey.export({
      type: 'spki', format: 'pem'
    });
    expect(() => verifyIdentityLedgerArtifact({
      ...inputs, publicKey: wrongPublicKey
    })).toThrow(/invalid/u);
    const expectations = inputs.expectationsInput as Record<string, unknown>;
    expectErrorCode(() => verifyIdentityLedgerArtifact({
      ...inputs,
      expectationsInput: { ...expectations, expectedKeyId: 'wrong-key' }
    }), 'EXPECTED_KEY_MISMATCH');
    expectErrorCode(() => verifyIdentityLedgerArtifact({
      ...inputs,
      captureEpochManifestSha256: '0'.repeat(64)
    }), 'CAPTURE_EPOCH_MISMATCH');
  });
});

function expectErrorCode(operation: () => unknown, expectedCode: string): void {
  try {
    operation();
    expect.unreachable('expected operation to throw');
  } catch (error) {
    expect(error).toBeInstanceOf(FederatedSubjectLinkImportError);
    expect((error as FederatedSubjectLinkImportError).code).toBe(expectedCode);
  }
}
