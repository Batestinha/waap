import { chmodSync, chownSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
// The receiver group may never be root's group 0 (TOPOMARE_MFA_WHATSAPP_CONFIG_GID is at least 1). When the suite runs
// as root, as in the test container, the receiver files get group 1 instead of the process's own group 0.
const RUNNING_AS_ROOT = (process.getuid?.() ?? 1_000) === 0;
const CONFIG_GID = RUNNING_AS_ROOT ? 1 : (process.getgid?.() ?? 1_000);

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
      configGroupId: CONFIG_GID,
      secretOwnerUid: process.getuid?.() ?? 1_000,
      bearerTokenFile: file,
      fingerprintKeyFile: fingerprintFile,
      runtimeReceiptFile: '/run/wabp/mfa-runtime-receipt.json',
      accountRuntimeHostPort: 3220
    });
  });

  it('lets a crew sender behind the crew relay keep its own port, and only then', () => {
    const file = secretFile('dedicated-receiver-token-with-entropy-1234', 0o440);
    const fingerprintFile = secretFile('stable_fingerprint_key_abcdefghijklmnopqrstuvwxyz', 0o440);
    const sender = (port: number, viaCrewRelay?: string) => topomareMfaWhatsappConfigFromAppConfig(parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: port,
      ...(viaCrewRelay === undefined ? {} : { TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY: viaCrewRelay }),
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: file,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp/mfa-runtime-receipt.json'
    }));

    expect(sender(3225, 'true')).toMatchObject({ accountRuntimeHostPort: 3225, loopbackRelay: 'crew' });
    expect(sender(3220, 'false')).not.toHaveProperty('loopbackRelay');
    expect(() => sender(3225)).toThrow(/requires ACCOUNT_RUNTIME_HOST_PORT=3220/u);
    expect(() => sender(3225, 'false')).toThrow(/requires ACCOUNT_RUNTIME_HOST_PORT=3220/u);
    expect(() => sender(3220, 'true')).toThrow(/needs its own ACCOUNT_RUNTIME_HOST_PORT/u);
    expect(() => sender(3225, 'yes')).toThrow();
  });

  it('rejects public permissions, non-ASCII bytes, and an account limit below the recipient limit', () => {
    const publicFile = secretFile('dedicated-receiver-token-with-entropy-1234', 0o644);
    expect(() => parseAppConfigInput({
      ...baseConfig(),
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: publicFile
    })).toThrow(/unavailable or unsafe/u);

    writeFileSync(publicFile, 'dedicated-receiver-token-ç-123456789', { mode: 0o440 });
    chmodSync(publicFile, 0o440);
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

  it('rejects non-root-owned receiver secret files in a production release', () => {
    const bearerFile = secretFile('production_receiver_token_abcdefghijklmnopqrstuvwxyz', 0o440);
    const fingerprintFile = secretFile('production_fingerprint_key_abcdefghijklmnopqrstuvwxyz', 0o440);
    const currentUid = process.getuid?.() ?? 1_000;
    const configGid = currentUid === 0 ? 1 : (process.getgid?.() ?? 1_000);
    if (currentUid === 0) {
      chownSync(bearerFile, 1, configGid);
      chownSync(fingerprintFile, 1, configGid);
    }

    expect(() => parseAppConfigInput({
      ...baseConfig(),
      NODE_ENV: 'production',
      WABP_RELEASE_MODE: 'production',
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: configGid,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json'
    })).toThrow(/unavailable or unsafe/u);
  });

  it('uses the producer receipt owner for both secret files in a local rehearsal', () => {
    const bearerFile = secretFile('rehearsal_receiver_token_abcdefghijklmnopqrstuvwxyz', 0o440);
    const fingerprintFile = secretFile('rehearsal_fingerprint_key_abcdefghijklmnopqrstuvwxyz', 0o440);
    const receiptFile = secretFile('{"schemaVersion":1}', 0o440);
    const config = parseAppConfigInput({
      ...baseConfig(),
      WABP_RELEASE_MODE: 'local-rehearsal',
      ACCOUNT_RUNTIME_HOST_PORT: 3220,
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: bearerFile,
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: fingerprintFile,
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: receiptFile
    });

    expect(config.topomareMfaWhatsappSecretOwnerUid).toBe(process.getuid?.() ?? 1_000);
    expect(config.topomareMfaWhatsappBearerToken).toBe(
      'rehearsal_receiver_token_abcdefghijklmnopqrstuvwxyz'
    );
    expect(config.topomareMfaWhatsappFingerprintKey).toBe(
      'rehearsal_fingerprint_key_abcdefghijklmnopqrstuvwxyz'
    );
  });
});

function secretFile(value: string, mode: number): string {
  const directory = mkdtempSync(join(tmpdir(), 'wabp-topomare-mfa-'));
  directories.push(directory);
  const file = join(directory, 'bearer-token');
  writeFileSync(file, value, { mode });
  chmodSync(file, mode);
  if (RUNNING_AS_ROOT) chownSync(file, 0, CONFIG_GID);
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
    TOPOMARE_MFA_WHATSAPP_CONFIG_GID: CONFIG_GID,
    LOG_LEVEL: 'silent'
  };
}
