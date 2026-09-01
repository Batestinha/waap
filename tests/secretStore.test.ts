import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretStore } from '../src/platform/security/secretStore';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

describe('SecretStore', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips local async secret references', async () => {
    const store = new SecretStore(config());
    const ref = await store.encryptSecretAsync('secret-value');

    await expect(store.decryptSecretAsync(ref)).resolves.toBe('secret-value');
  });

  it('uses Vault transit for vault secret references', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { ciphertext: 'vault:v1:abc123' } })
    } as Response).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { plaintext: Buffer.from('secret-value', 'utf8').toString('base64') } })
    } as Response);
    const store = new SecretStore(config({
      SECRET_PROVIDER: 'vault',
      VAULT_ADDR: 'https://vault.example.test',
      VAULT_TOKEN: 'token',
      VAULT_TRANSIT_KEY: 'wa-key'
    }));

    const ref = await store.encryptSecretAsync('secret-value');
    await expect(store.decryptSecretAsync(ref)).resolves.toBe('secret-value');

    expect(ref).toBe('vault:v1:wa-key:vault:v1:abc123');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://vault.example.test/v1/transit/encrypt/wa-key',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-vault-token': 'token' })
      })
    );
  });
});

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-account',
    RUNTIME_BINDING_ID: 'test-binding',
    WHATSAPP_ACCOUNT_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    WA_PRIMARY_TRANSPORT_PROVIDER: 'whatsmeow',
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_WHATSMEOW_STORE_DSN: '',
    WA_WHATSMEOW_RESET_AUTH_ON_START: false,
    WA_WEB_FEATURE_IDLE_TIMEOUT_MS: 300000,
    WA_WEB_FEATURE_START_TIMEOUT_MS: 120000,
    WA_TRANSPORT_RAW_ERROR_LOG: 'off',
    WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000,
    WA_REMOTE_AUTH_STORE_MODULE: '',
    WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: 300000,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    PIWIGO_GALLERY_DEFAULT_BASE_URL: '',
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: '',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500,
    topomareWabpGalleryServiceOidcClientSecret: '',
    piwigoCalendarPublicationSecret: '',
    topomareMfaWhatsappBearerToken: '',
    topomareMfaWhatsappFingerprintKey: '',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
    SECRET_PROVIDER: 'local',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    VAULT_ADDR: '',
    VAULT_TOKEN: '',
    VAULT_TRANSIT_KEY: 'wa-bot',
    MEDIA_STORAGE_DIR: '/app/data/media-storage',
    PLUGIN_INSTALL_DIR: '/app/data/plugin-installations',
    PLUGIN_DATABASE_DIR: '/app/data/plugin-databases',
    PLUGIN_OFFICIAL_REGISTRY_URL: '',
    PLUGIN_DISABLE_OFFICIAL_REGISTRY: false,
    PLUGIN_REGISTRY_INDEX_PATHS: [],
    PLUGIN_ALLOW_SIDELOAD: false,
    PLUGIN_ALLOW_LOCAL_DEV: false,
    PLUGIN_ALLOW_UNVERIFIED_LOAD: false,
    PLUGIN_MAX_PACKAGE_BYTES: 52428800,
    PLUGIN_TRUSTED_PUBLIC_KEYS_JSON: '[]',
    CHAT_ARCHIVE_RETENTION_DAYS: 90,
    LOG_LEVEL: 'silent',
    ...overrides
  };
}
