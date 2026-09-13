import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
  topomareMfaWhatsappFingerprintKeyId,
  type TopomareMfaWhatsappRuntimeConfig
} from '../src/platform/integrations/topomareMfaWhatsapp/config';
import {
  TOPOMARE_LEGACY_MFA_DELIVERY_URL,
  TOPOMARE_LEGACY_PASSWORD_RECOVERY_DELIVERY_URL,
  TOPOMARE_MFA_DELIVERY_URL,
  TOPOMARE_PASSWORD_RECOVERY_DELIVERY_URL,
  loadTopomareMfaReleaseBinding,
  topomareMfaRuntimeConfigurationProjection
} from '../src/platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import {
  PIWIGO_GALLERY_UPLOAD_ONLY_BOUNDARY_SHA256,
  piwigoGalleryUploadOnlyBoundary
} from '../.cache/official-plugin-tests/piwigo-gallery/src/uploadOnlyBoundary';

const directories: string[] = [];
const SOURCE_COMMIT = 'a'.repeat(40);
const ARTIFACT_SHA256 = 'b'.repeat(64);
const FINGERPRINT_KEY = 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz';

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Topomare MFA WhatsApp artifact-derived release binding', () => {
  it('accepts the exact producer projection and returns release-bound readiness', () => {
    const fixture = receiptFixture();
    const binding = loadTopomareMfaReleaseBinding(fixture.input);

    expect(binding.readiness()).toEqual({
      schemaVersion: 1,
      kind: 'topomare-external-runtime-readiness',
      component: 'wabp-mfa-sender',
      releaseReceiptSha256: fixture.receipt.receiptSha256,
      artifactSha256: ARTIFACT_SHA256,
      configurationSha256: fixture.receipt.configurationSha256,
      componentEvidenceSha256: canonicalSha256(fixture.receipt.componentEvidence)
    });
    expect(fixture.receipt.componentEvidence.deliveryRoutes).toEqual([
      expect.objectContaining({
        deliveryUrl:
          'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp',
        purpose: 'TOPOMARE_LOGIN_OTP'
      }),
      expect.objectContaining({
        deliveryUrl:
          'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-password-recovery-otp',
        purpose: 'TOPOMARE_PASSWORD_RECOVERY_OTP'
      })
    ]);
    expect(fixture.receipt.componentEvidence.acceptedLocales).toEqual(['pt-PT', 'en']);
  });

  it('retains the exact legacy listener only for a consistent rollback receipt', () => {
    const fixture = receiptFixture({ deliveryUrl: TOPOMARE_LEGACY_MFA_DELIVERY_URL });

    expect(() => loadTopomareMfaReleaseBinding(fixture.input)).not.toThrow();
    expect(fixture.receipt.componentEvidence.deliveryRoutes[1]?.deliveryUrl)
      .toContain(':8443/');
  });

  it('re-reads the mounted receipt and rejects removal or another host or port', () => {
    const fixture = receiptFixture();
    const binding = loadTopomareMfaReleaseBinding(fixture.input);
    rmSync(fixture.receiptFile);
    expect(() => binding.readiness()).toThrow(/unavailable, malformed, or unsafe/u);

    const alternate = receiptFixture({
      deliveryUrl: 'https://mfa-delivery.internal.topomare.de:444/v1/whatsapp/topomare-login-otp'
    });
    expect(() => loadTopomareMfaReleaseBinding(alternate.input)).toThrow();
  });

  it('rejects a self-consistent receipt for any other Piwigo integration boundary', () => {
    const alternate = receiptFixture({ boundarySha256: 'c'.repeat(64) });

    expect(() => loadTopomareMfaReleaseBinding(alternate.input))
      .toThrow();
  });

  it('rejects a same-path fingerprint-key replacement even with otherwise valid evidence', () => {
    const fixture = receiptFixture();
    const replacementKey = 'replacement_fingerprint_key_abcdefghijklmnopqrstuvwxyz';
    const replacedConfig: TopomareMfaWhatsappRuntimeConfig = {
      ...fixture.input.config,
      fingerprintKey: replacementKey,
      fingerprintKeyId: topomareMfaWhatsappFingerprintKeyId(replacementKey)
    };

    expect(() => loadTopomareMfaReleaseBinding({
      ...fixture.input,
      config: replacedConfig
    })).toThrow(/does not bind the running receiver configuration/u);
  });

  it('rejects a receipt whose owner differs from both receiver secret files', () => {
    const fixture = receiptFixture();

    expect(() => loadTopomareMfaReleaseBinding({
      ...fixture.input,
      config: {
        ...fixture.input.config,
        secretOwnerUid: fixture.input.config.secretOwnerUid + 1
      }
    })).toThrow(/receipt and secret-file owners differ/u);
  });
});

function receiptFixture(options: {
  deliveryUrl?: string | undefined;
  boundarySha256?: string | undefined;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wabp-mfa-release-receipt-'));
  directories.push(directory);
  const receiptFile = join(directory, 'runtime-release-receipt.json');
  const config: TopomareMfaWhatsappRuntimeConfig = {
    bearerToken: 'dedicated_receiver_bearer_abcdefghijklmnopqrstuvwxyz',
    fingerprintKey: FINGERPRINT_KEY,
    fingerprintKeyNamespace: TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
    fingerprintKeyId: topomareMfaWhatsappFingerprintKeyId(FINGERPRINT_KEY),
    recipientLimit: 5,
    accountLimit: 60,
    rateWindowMs: 600_000,
    sendTimeoutMs: 2_500,
    configGroupId: process.getgid?.() ?? 1_000,
    secretOwnerUid: process.getuid?.() ?? 1_000,
    bearerTokenFile: '/run/wabp-topomare-mfa/bearer-token',
    fingerprintKeyFile: '/run/wabp-topomare-mfa/fingerprint-key',
    runtimeReceiptFile: receiptFile,
    accountRuntimeHostPort: 3220
  };
  const identity = {
    whatsAppSessionId: 'session-a',
    runtimeBindingId: 'binding-a',
    whatsAppAccountId: 'account-a'
  };
  const componentEvidence = {
    deliveryRoutes: [
      {
        deliveryUrl: options.deliveryUrl ?? TOPOMARE_MFA_DELIVERY_URL,
        purpose: 'TOPOMARE_LOGIN_OTP',
        idempotencyKeyFormat: 'base64url-43'
      },
      {
        deliveryUrl: (options.deliveryUrl ?? TOPOMARE_MFA_DELIVERY_URL) ===
          TOPOMARE_LEGACY_MFA_DELIVERY_URL
          ? TOPOMARE_LEGACY_PASSWORD_RECOVERY_DELIVERY_URL
          : TOPOMARE_PASSWORD_RECOVERY_DELIVERY_URL,
        purpose: 'TOPOMARE_PASSWORD_RECOVERY_OTP',
        idempotencyKeyFormat: 'password-recovery-plus-base64url-43'
      }
    ],
    requestSchemaVersion: 2,
    acceptedLocales: ['pt-PT', 'en'],
    authorization: 'bearer-private-file',
    recipientFormat: 'e164',
    codeFormat: 'ascii-8-digits',
    expiresInSeconds: 300,
    successStatus: 204,
    imageManifestSha256: ARTIFACT_SHA256,
    piwigoGalleryBoundaryContractId: piwigoGalleryUploadOnlyBoundary.contractId,
    piwigoGalleryBoundarySha256:
      options.boundarySha256 ?? PIWIGO_GALLERY_UPLOAD_ONLY_BOUNDARY_SHA256
  };
  const body = {
    schemaVersion: 1,
    kind: 'topomare-external-runtime-release',
    component: 'wabp-mfa-sender',
    releaseId: 'wabp-mfa-2026-08-21',
    sourceCommit: SOURCE_COMMIT,
    version: '7.4.2',
    loopbackOrigin: 'http://127.0.0.1:3220',
    readinessHost: 'wabp-runtime.loopback.topomare.de',
    readinessPath: '/.well-known/topomare-mfa-runtime-readiness',
    artifactSha256: ARTIFACT_SHA256,
    configurationSha256: canonicalSha256(topomareMfaRuntimeConfigurationProjection({
      config,
      ...identity
    })),
    componentEvidence,
    generatedAt: '2026-08-21T12:00:00.000Z'
  };
  const receipt = { ...body, receiptSha256: canonicalSha256(body) };
  writeFileSync(receiptFile, `${JSON.stringify(sortValue(receipt), null, 2)}\n`, { mode: 0o440 });
  chmodSync(receiptFile, 0o440);
  return {
    receiptFile,
    receipt,
    input: {
      config,
      ...identity,
      releaseEnvironment: {
        WABP_MANAGED_RUNTIME_LAUNCH_MODE: 'release',
        WABP_RELEASE_MODE: 'local-rehearsal',
        WABP_RELEASE_SOURCE_COMMIT: SOURCE_COMMIT,
        WABP_RELEASE_IMAGE_MANIFEST_SHA256: `sha256:${ARTIFACT_SHA256}`
      }
    }
  };
}

function canonicalSha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortValue(value)), 'utf8').digest('hex');
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}
