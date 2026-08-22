import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
  topomareMfaWhatsappFingerprintKeyId,
  type TopomareMfaWhatsappRuntimeConfig
} from '../src/platform/integrations/topomareMfaWhatsapp/config';
import {
  TOPOMARE_MFA_DELIVERY_URL,
  topomareMfaRuntimeConfigurationProjection
} from '../src/platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import {
  runTopomareMfaNoSendPreflight
} from '../src/tools/syncTopomareMfaRuntimeBindingConfig';

const directories: string[] = [];
const SOURCE_COMMIT = 'a'.repeat(40);
const ARTIFACT_SHA256 = 'b'.repeat(64);
const BEARER_TOKEN = 'dedicated_receiver_bearer_abcdefghijklmnopqrstuvwxyz';
const FINGERPRINT_KEY = 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz';
const ADMIN_TOKEN = 'separate_runtime_admin_token_abcdefghijklmnopqrstuvwxyz';

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Topomare MFA runtime no-send preflight', () => {
  it('uses the DB-merged startup path and emits only chained stage/result hashes', async () => {
    const fixture = preflightFixture();
    const db = preflightDb(fixture.identity, fixture.runtimeOverrides);

    const result = await runTopomareMfaNoSendPreflight({
      db: db.client,
      env: fixture.env,
      cwd: fixture.directory
    });

    expect(result).toEqual({
      schemaVersion: 1,
      kind: 'wabp-topomare-mfa-no-send-preflight-result',
      operation: 'preflight',
      stageSha256s: {
        runtimeContract: expect.stringMatching(/^[a-f0-9]{64}$/u),
        dbMergedConfig: expect.stringMatching(/^[a-f0-9]{64}$/u),
        mfaConfig: expect.stringMatching(/^[a-f0-9]{64}$/u),
        releaseBinding: expect.stringMatching(/^[a-f0-9]{64}$/u),
        fingerprintNamespace: expect.stringMatching(/^[a-f0-9]{64}$/u),
        serviceConstructor: expect.stringMatching(/^[a-f0-9]{64}$/u)
      },
      resultSha256: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    expect(new Set(Object.values(result.stageSha256s)).size).toBe(6);
    expect(db.state.transactionOptions).toEqual({
      isolationLevel: 'RepeatableRead',
      maxWait: 2_000,
      timeout: 5_000
    });
    expect(db.state.reads).toEqual([
      'runtimeBindingConfig.findUnique',
      'runtimeSetting.findUnique',
      'runtimeSetting.findFirst',
      'runtimeBinding.findUnique',
      'topomareMfaWhatsappReceipt.findFirst',
      'topomareMfaWhatsappRateWindow.findFirst'
    ]);

    const publicResult = JSON.stringify(result);
    for (const forbidden of [
      ...Object.values(fixture.identity),
      BEARER_TOKEN,
      FINGERPRINT_KEY,
      ADMIN_TOKEN,
      fixture.bearerFile,
      fixture.fingerprintFile,
      fixture.receiptFile
    ]) {
      expect(publicResult).not.toContain(forbidden);
    }
  });

  it('fails closed on stale DB overrides before any durable namespace read', async () => {
    const fixture = preflightFixture();
    const db = preflightDb(fixture.identity, {
      ...fixture.runtimeOverrides,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: ''
    });

    await expect(runTopomareMfaNoSendPreflight({
      db: db.client,
      env: fixture.env,
      cwd: fixture.directory
    })).rejects.toThrow(/DB-merged runtime configuration does not enable/u);
    expect(db.state.reads).not.toContain('topomareMfaWhatsappReceipt.findFirst');
    expect(db.state.reads).not.toContain('topomareMfaWhatsappRateWindow.findFirst');
  });

  it('uses only the reviewed startup/read-only constructor surface', () => {
    const source = readFileSync(
      join(process.cwd(), 'src/tools/syncTopomareMfaRuntimeBindingConfig.ts'),
      'utf8'
    );
    const start = source.indexOf('export async function runTopomareMfaNoSendPreflight');
    const end = source.indexOf('export function writePrivatePlan', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const preflightSource = source.slice(start, end);
    for (const required of [
      'assertContainerRuntime(',
      'assertExplicitAccountRuntimeIdentity(',
      'resolveRuntimeAdminTokenForStartup(',
      'loadConfigWithDbOverrides(',
      'assertExactRuntimeBindingIdentity(',
      'topomareMfaWhatsappConfigFromAppConfig(',
      'loadTopomareMfaReleaseBinding(',
      'releaseBinding.readiness()',
      'receiptStore.assertFingerprintKeyNamespace(',
      'new TopomareMfaWhatsappService('
    ]) {
      expect(preflightSource).toContain(required);
    }
    expect(preflightSource).not.toMatch(
      /ensureRuntimeBinding|createRuntimeTransport|createJobQueue|createServer|new I18nService|\.claim\(|\.complete\(|\.fail\(|\.listen\(/u
    );
    expect(source).toContain('.finally(async () => {\n      await prisma.$disconnect();');
  });
});

function preflightFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'wabp-mfa-no-send-preflight-'));
  directories.push(directory);
  const envFile = join(directory, '.env.bot-preflight');
  const bearerFile = join(directory, 'bearer-token');
  const fingerprintFile = join(directory, 'fingerprint-key');
  const receiptFile = join(directory, 'runtime-release-receipt.json');
  const configGroupId = process.getgid?.() ?? 1_000;
  const secretOwnerUid = process.getuid?.() ?? 1_000;
  const identity = {
    whatsAppAccountId: 'private-account-a',
    whatsAppSessionId: 'private-session-a',
    runtimeBindingId: 'private-binding-a'
  };
  writeFileSync(envFile, '', { mode: 0o600 });
  writeFileSync(bearerFile, BEARER_TOKEN, { mode: 0o440 });
  writeFileSync(fingerprintFile, FINGERPRINT_KEY, { mode: 0o440 });
  chmodSync(bearerFile, 0o440);
  chmodSync(fingerprintFile, 0o440);
  const runtimeOverrides = {
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: configGroupId,
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: receiptFile,
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2_500
  };
  const mfaConfig: TopomareMfaWhatsappRuntimeConfig = {
    bearerToken: BEARER_TOKEN,
    fingerprintKey: FINGERPRINT_KEY,
    fingerprintKeyNamespace: TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
    fingerprintKeyId: topomareMfaWhatsappFingerprintKeyId(FINGERPRINT_KEY),
    recipientLimit: 5,
    accountLimit: 60,
    rateWindowMs: 600_000,
    sendTimeoutMs: 2_500,
    configGroupId,
    secretOwnerUid,
    bearerTokenFile: bearerFile,
    fingerprintKeyFile: fingerprintFile,
    runtimeReceiptFile: receiptFile,
    accountRuntimeHostPort: 3220
  };
  const componentEvidence = {
    deliveryUrl: TOPOMARE_MFA_DELIVERY_URL,
    requestSchemaVersion: 1,
    purpose: 'TOPOMARE_LOGIN_OTP',
    authorization: 'bearer-private-file',
    idempotencyKeyFormat: 'base64url-43',
    recipientFormat: 'e164',
    codeFormat: 'ascii-8-digits',
    expiresInSeconds: 300,
    successStatus: 204,
    imageManifestSha256: ARTIFACT_SHA256
  };
  const receiptBody = {
    schemaVersion: 1,
    kind: 'topomare-external-runtime-release',
    component: 'wabp-mfa-sender',
    releaseId: 'wabp-mfa-no-send-preflight',
    sourceCommit: SOURCE_COMMIT,
    version: '1.0.0',
    loopbackOrigin: 'http://127.0.0.1:3220',
    readinessHost: 'wabp-runtime.loopback.topomare.de',
    readinessPath: '/.well-known/topomare-mfa-runtime-readiness',
    artifactSha256: ARTIFACT_SHA256,
    configurationSha256: canonicalSha256(topomareMfaRuntimeConfigurationProjection({
      config: mfaConfig,
      ...identity
    })),
    componentEvidence,
    generatedAt: '2026-08-22T12:00:00.000Z'
  };
  const receipt = {
    ...receiptBody,
    receiptSha256: canonicalSha256(receiptBody)
  };
  writeFileSync(
    receiptFile,
    `${JSON.stringify(sortValue(receipt), null, 2)}\n`,
    { mode: 0o440 }
  );
  chmodSync(receiptFile, 0o440);

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    WA_BOT_CONTAINER_RUNTIME: '1',
    BOT_ENV_FILE: envFile,
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/preflight',
    REDIS_URL: 'redis://localhost:6379',
    SECRET_ENCRYPTION_KEY: 'preflight-secret-encryption-key',
    BOT_INTERNAL_ADMIN_TOKEN: ADMIN_TOKEN,
    ACCOUNT_RUNTIME_HOST_PORT: '3220',
    WABP_MANAGED_RUNTIME_LAUNCH_MODE: 'release',
    WABP_RELEASE_MODE: 'local-rehearsal',
    WABP_RELEASE_SOURCE_COMMIT: SOURCE_COMMIT,
    WABP_RELEASE_IMAGE_MANIFEST_SHA256: `sha256:${ARTIFACT_SHA256}`,
    WHATSAPP_ACCOUNT_ID: identity.whatsAppAccountId,
    WHATSAPP_SESSION_ID: identity.whatsAppSessionId,
    RUNTIME_BINDING_ID: identity.runtimeBindingId,
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: String(configGroupId),
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: receiptFile,
    LOG_LEVEL: 'silent'
  };
  return {
    directory,
    bearerFile,
    fingerprintFile,
    receiptFile,
    env,
    identity,
    runtimeOverrides
  };
}

function preflightDb(
  identity: { whatsAppAccountId: string; whatsAppSessionId: string; runtimeBindingId: string },
  configJson: Record<string, unknown>
) {
  const state: {
    reads: string[];
    transactionOptions?: Record<string, unknown> | undefined;
  } = { reads: [] };
  const transaction = {
    runtimeBindingConfig: {
      findUnique: async () => {
        state.reads.push('runtimeBindingConfig.findUnique');
        return { configJson };
      }
    },
    runtimeSetting: {
      findUnique: async () => {
        state.reads.push('runtimeSetting.findUnique');
        return null;
      },
      findFirst: async () => {
        state.reads.push('runtimeSetting.findFirst');
        return null;
      }
    },
    runtimeBinding: {
      findUnique: async () => {
        state.reads.push('runtimeBinding.findUnique');
        return {
          whatsAppAccountId: identity.whatsAppAccountId,
          whatsAppSessionId: identity.whatsAppSessionId
        };
      }
    },
    topomareMfaWhatsappReceipt: {
      findFirst: async () => {
        state.reads.push('topomareMfaWhatsappReceipt.findFirst');
        return null;
      }
    },
    topomareMfaWhatsappRateWindow: {
      findFirst: async () => {
        state.reads.push('topomareMfaWhatsappRateWindow.findFirst');
        return null;
      }
    }
  };
  const client = {
    $transaction: async <T>(
      operation: (db: typeof transaction) => Promise<T>,
      options: Record<string, unknown>
    ) => {
      state.transactionOptions = options;
      return operation(transaction);
    }
  } as unknown as PrismaClient;
  return { client, state };
}

function canonicalSha256(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(sortValue(value)), 'utf8')
    .digest('hex');
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
      .map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}

function compareUnicodeCodePoints(left: string, right: string): number {
  const leftCodePoints = Array.from(left, (value) => value.codePointAt(0) as number);
  const rightCodePoints = Array.from(right, (value) => value.codePointAt(0) as number);
  const length = Math.min(leftCodePoints.length, rightCodePoints.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftCodePoints[index] as number) - (rightCodePoints[index] as number);
    if (difference !== 0) return difference;
  }
  return leftCodePoints.length - rightCodePoints.length;
}
