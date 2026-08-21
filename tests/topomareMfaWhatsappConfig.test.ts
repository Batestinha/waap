import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import {
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
  topomareMfaWhatsappConfigFromAppConfig,
  topomareMfaWhatsappFingerprintKeyId
} from '../src/platform/integrations/topomareMfaWhatsapp/config';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Topomare MFA WhatsApp configuration', () => {
  it('keeps the receiver disabled when no dedicated bearer file is configured', () => {
    const config = parseAppConfigInput(baseConfig());
    expect(config.topomareMfaWhatsappBearerToken).toBe('');
    expect(topomareMfaWhatsappConfigFromAppConfig(config)).toBeUndefined();
  });

  it('loads a visible-ASCII bearer only from an exact private regular file', () => {
    const file = secretFile('dedicated-receiver-token-with-entropy-1234', 0o440);
    const fingerprintFile = secretFile('stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz', 0o440);
    const config = parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: file,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp/mfa-runtime-receipt.json'
    });

    expect(topomareMfaWhatsappConfigFromAppConfig(config)).toEqual({
      bearerToken: 'dedicated-receiver-token-with-entropy-1234',
      fingerprintKey: 'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz',
      fingerprintKeyNamespace: TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
      fingerprintKeyId: topomareMfaWhatsappFingerprintKeyId(
        'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz'
      ),
      recipientLimit: 5,
      accountLimit: 60,
      rateWindowMs: 600_000,
      sendTimeoutMs: 2_500,
      configGroupId: process.getgid?.() ?? 1_000,
      bearerTokenFile: file,
      fingerprintKeyFile: fingerprintFile,
      runtimeReceiptFile: '/run/wabp/mfa-runtime-receipt.json',
      accountRuntimeHostPort: 3220
    });
  });

  it('rejects public permissions, non-ASCII bytes, and an account limit below the recipient limit', () => {
    const publicFile = secretFile('dedicated-receiver-token-with-entropy-1234', 0o644);
    expect(() => parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: publicFile
    })).toThrow(/unavailable or unsafe/u);

    chmodSync(publicFile, 0o440);
    writeFileSync(publicFile, 'dedicated-receiver-token-ç-123456789', { mode: 0o440 });
    expect(() => parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: publicFile
    })).toThrow(/invalid bearer-token bytes/u);

    const validFile = secretFile('another-dedicated-receiver-token-123456', 0o440);
    const fingerprintFile = secretFile('another_fingerprint_key_abcdefghijklmnopqrstuvwxyz', 0o440);
    const config = parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: validFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp/mfa-runtime-receipt.json',
      TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 6,
      TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 5
    });
    expect(() => topomareMfaWhatsappConfigFromAppConfig(config)).toThrow(
      /account rate limit must not be lower/u
    );
  });

  it('rejects fingerprint coupling and reuse of the broad admin secret', () => {
    const sharedValue = 'shared_receiver_secret_abcdefghijklmnopqrstuvwxyz';
    const bearerFile = secretFile(sharedValue, 0o440);
    const fingerprintFile = secretFile(sharedValue, 0o440);
    const coupled = parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp/mfa-runtime-receipt.json'
    });
    expect(() => topomareMfaWhatsappConfigFromAppConfig(coupled)).toThrow(
      /dedicated to one receiver purpose/u
    );

    const dedicatedFingerprint = secretFile(
      'stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz',
      0o440
    );
    const broadReuse = parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      BOT_INTERNAL_ADMIN_TOKEN: sharedValue,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: dedicatedFingerprint,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp/mfa-runtime-receipt.json'
    });
    expect(() => topomareMfaWhatsappConfigFromAppConfig(broadReuse)).toThrow(
      /dedicated to one receiver purpose/u
    );
  });
});

function secretFile(value: string, mode: number): string {
  const directory = mkdtempSync(join(tmpdir(), 'wabp-topomare-mfa-'));
  directories.push(directory);
  const file = join(directory, 'bearer-token');
  writeFileSync(file, value, { mode });
  chmodSync(file, mode);
  return file;
}

function baseConfig() {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-session',
    RUNTIME_BINDING_ID: 'test-runtime',
    WHATSAPP_ACCOUNT_ID: 'test-account',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: process.getgid?.() ?? 1_000,
    LOG_LEVEL: 'silent'
  };
}
