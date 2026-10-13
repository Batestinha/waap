import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { createServer, defaultRuntimeStatus } from '../src/runtime/accountRuntime/httpServer';

describe('app server runtime admin actions', () => {
  it('dispatches runtime admin actions when the configured token matches', async () => {
    const execute = vi.fn(async (actionId: string, body: unknown) => ({ actionId, body }));
    const server = createServer({
      config: config({ BOT_INTERNAL_ADMIN_TOKEN: 'secret-token' }),
      runtimeActions: { execute }
    });

    const response = await server.inject({
      method: 'POST',
      url: '/internal/admin/actions/group.discover',
      headers: { 'x-wa-bot-admin-token': 'secret-token' },
      payload: { ok: true }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      actionId: 'group.discover',
      result: {
        actionId: 'group.discover',
        body: { ok: true }
      }
    });
    expect(execute).toHaveBeenCalledWith('group.discover', { ok: true });
  });

  it('streams runtime action progress and the final result as NDJSON', async () => {
    const execute = vi.fn(async (
      actionId: string,
      body: unknown,
      onProgress?: ((progress: { phase: string; [key: string]: unknown }) => void) | undefined
    ) => {
      onProgress?.({ phase: 'targets', chatCount: 2 });
      onProgress?.({ phase: 'chat-complete', chatId: 'one@g.us', index: 1, total: 2, archived: 4 });
      return { actionId, body, archived: 4 };
    });
    const server = createServer({
      config: config({ BOT_INTERNAL_ADMIN_TOKEN: 'secret-token' }),
      runtimeActions: { execute }
    });

    const response = await server.inject({
      method: 'POST',
      url: '/internal/admin/actions/chatArchive.replayNow',
      headers: {
        accept: 'application/x-ndjson',
        'x-wa-bot-admin-token': 'secret-token'
      },
      payload: { mode: 'allKnownNonEmptyChats' }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/x-ndjson');
    const events = response.body.trim().split('\n').map((line) => JSON.parse(line));
    expect(events).toEqual([
      { type: 'accepted', actionId: 'chatArchive.replayNow' },
      { type: 'progress', actionId: 'chatArchive.replayNow', phase: 'targets', chatCount: 2 },
      {
        type: 'progress',
        actionId: 'chatArchive.replayNow',
        phase: 'chat-complete',
        chatId: 'one@g.us',
        index: 1,
        total: 2,
        archived: 4
      },
      {
        type: 'complete',
        actionId: 'chatArchive.replayNow',
        result: {
          actionId: 'chatArchive.replayNow',
          body: { mode: 'allKnownNonEmptyChats' },
          archived: 4
        }
      }
    ]);
  });

  it('rejects runtime admin actions when a configured token is missing', async () => {
    const execute = vi.fn();
    const server = createServer({
      config: config({ BOT_INTERNAL_ADMIN_TOKEN: 'secret-token' }),
      runtimeActions: { execute }
    });

    const response = await server.inject({
      method: 'POST',
      url: '/internal/admin/actions/group.discover',
      payload: {}
    });
    await server.close();

    expect(response.statusCode).toBe(401);
    expect(execute).not.toHaveBeenCalled();
  });

  it('allows loopback runtime admin actions without a configured token', async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const server = createServer({
      config: config({ BOT_INTERNAL_ADMIN_TOKEN: '' }),
      runtimeActions: { execute }
    });

    const response = await server.inject({
      method: 'POST',
      url: '/internal/admin/actions/account.refreshContacts',
      payload: {}
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(execute).toHaveBeenCalledWith('account.refreshContacts', {});
  });

  it('reports readiness without exposing the pairing code', async () => {
    const server = createServer({
      config: config(),
      runtimeStatus: () => ({
        runtime: 'hybrid',
        transport: whatsmeowTransportStatus(false),
        whatsAppSessionId: 'test-account',
        runtimeBindingId: 'test-binding',
        whatsAppAccountId: 'test-bot',
        whatsappEnabled: true,
        whatsappReady: false,
        state: 'starting',
        pairingCode: {
          code: 'ABCD1234',
          receivedAt: '2026-06-23T10:00:00.000Z'
        },
        qrCode: {
          value: 'qr-session-value',
          receivedAt: '2026-06-23T10:00:00.000Z',
          matrix: ['101', '010', '101']
        }
      })
    });

    const response = await server.inject({ method: 'GET', url: '/ready' });
    await server.close();

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      ok: false,
      runtime: 'hybrid',
      state: 'starting'
    });
    expect(response.json()).not.toHaveProperty('pairingCode');
    expect(response.json()).not.toHaveProperty('qrCode');
    expect(response.body).not.toContain('ABCD1234');
    expect(response.body).not.toContain('qr-session-value');
  });

  it('exposes pairing code status only on the internal runtime status endpoint', async () => {
    const server = createServer({
      config: config({ BOT_INTERNAL_ADMIN_TOKEN: 'secret-token' }),
      runtimeStatus: () => ({
        runtime: 'hybrid',
        transport: whatsmeowTransportStatus(false),
        whatsAppSessionId: 'test-account',
        runtimeBindingId: 'test-binding',
        whatsAppAccountId: 'test-bot',
        whatsappEnabled: true,
        whatsappReady: false,
        state: 'starting',
        pairingCode: {
          code: 'ABCD1234',
          receivedAt: '2026-06-23T10:00:00.000Z',
          expiresAt: '2026-06-23T10:03:00.000Z'
        },
        qrCode: {
          value: 'qr-session-value',
          receivedAt: '2026-06-23T10:00:00.000Z',
          matrix: ['101', '010', '101']
        }
      })
    });

    const missingToken = await server.inject({ method: 'GET', url: '/internal/runtime/status' });
    const ok = await server.inject({
      method: 'GET',
      url: '/internal/runtime/status',
      headers: { 'x-wa-bot-admin-token': 'secret-token' }
    });
    const retiredAlias = await server.inject({
      method: 'GET',
      url: '/internal/whatsapp/connection',
      headers: { 'x-wa-bot-admin-token': 'secret-token' }
    });
    await server.close();

    expect(missingToken.statusCode).toBe(401);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      ok: true,
      whatsAppAccountId: 'test-bot',
      pairingCode: {
        code: 'ABCD1234'
      },
      qrCode: {
        value: 'qr-session-value',
        matrix: ['101', '010', '101']
      }
    });
    expect(retiredAlias.statusCode).toBe(404);
  });

  it('describes the hybrid default status as whatsmeow primary plus Baileys and Web feature coverage', () => {
    const status = defaultRuntimeStatus(config());

    expect(status.transport.activeProviderId).toBeUndefined();
    expect(status).toMatchObject({
      runtime: 'hybrid',
      whatsappReady: false,
      transport: {
        mode: 'hybrid',
        fallbackActive: false,
        components: [
          {
            providerId: 'whatsmeow',
            role: 'primary',
            ready: false,
            connected: false,
            state: 'starting'
          },
          {
            providerId: 'baileys',
            role: 'feature',
            ready: false,
            connected: false,
            state: 'idle',
            message: 'Baileys secondary provider is idle and starts on demand.'
          },
          {
            providerId: 'web',
            role: 'feature',
            ready: false,
            connected: false,
            state: 'idle',
            message: 'whatsapp-web.js secondary provider is idle and starts on demand.'
          }
        ]
      }
    });
    const baileys = status.transport.components.find((component) => component.providerId === 'baileys');
    const web = status.transport.components.find((component) => component.providerId === 'web');
    expect(baileys?.features).toContain('sendText');
    expect(baileys?.effectiveFeatures).toContain('setGroupMemberTag');
    expect(baileys?.effectiveFeatures).not.toContain('sendText');
    expect(web?.effectiveFeatures).toContain('canSendGroupHistoryBundle');
    expect(web?.effectiveFeatures).toContain('getPrivateProbeStatuses');
    expect(web?.effectiveFeatures).not.toContain('setGroupMemberTag');
    expect(web?.effectiveFeatures).not.toContain('pinMessage');
    expect(web?.effectiveFeatures).not.toContain('getPollVotes');
  });

  it('describes Baileys as primary when configured as the socket owner', () => {
    const status = defaultRuntimeStatus(config({
      WA_PRIMARY_TRANSPORT_PROVIDER: 'baileys'
    }));

    expect(status).toMatchObject({
      runtime: 'hybrid',
      transport: {
        mode: 'hybrid',
        components: [
          {
            providerId: 'baileys',
            role: 'primary',
            state: 'starting'
          },
          {
            providerId: 'whatsmeow',
            role: 'feature',
            state: 'idle'
          },
          {
            providerId: 'web',
            role: 'feature',
            state: 'idle'
          }
        ]
      }
    });
    const whatsmeow = status.transport.components.find((component) => component.providerId === 'whatsmeow');
    const web = status.transport.components.find((component) => component.providerId === 'web');
    expect(whatsmeow?.effectiveFeatures).toContain('syncChatHistory');
    expect(whatsmeow?.effectiveFeatures).not.toContain('sendText');
    expect(web?.effectiveFeatures).toContain('getPrivateProbeStatuses');
  });

  it('describes a custom provider id as primary when configured as the socket owner', () => {
    const status = defaultRuntimeStatus(config({
      WA_PRIMARY_TRANSPORT_PROVIDER: 'wppconnect'
    }));

    expect(status).toMatchObject({
      runtime: 'hybrid',
      transport: {
        mode: 'hybrid',
        components: [
          {
            providerId: 'wppconnect',
            role: 'primary',
            state: 'starting'
          },
          {
            providerId: 'whatsmeow',
            role: 'feature',
            state: 'idle'
          },
          {
            providerId: 'baileys',
            role: 'feature',
            state: 'idle'
          },
          {
            providerId: 'web',
            role: 'feature',
            state: 'idle'
          }
        ]
      }
    });
  });
});

function whatsmeowTransportStatus(ready: boolean) {
  return {
    mode: 'hybrid' as const,
    ...(ready ? { activeProviderId: 'whatsmeow' as const } : {}),
    fallbackActive: false,
    components: [
      {
        providerId: 'whatsmeow' as const,
        role: 'primary' as const,
        ready,
        connected: ready,
        state: ready ? 'ready' as const : 'starting' as const
      }
    ]
  };
}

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
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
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
    CHAT_ARCHIVE_RETENTION_DAYS: 90,
    LOG_LEVEL: 'silent',
    ...overrides
  };
}
