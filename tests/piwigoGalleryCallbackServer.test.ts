import { describe, expect, it, vi } from 'vitest';
import { topomareDeploymentIntegration } from '../src/platform/integrations/topomareDeployment/http';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import {
  PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES,
  PIWIGO_GALLERY_CALLBACK_PATH,
  PiwigoGalleryCallbackHttpError,
  type PiwigoGalleryCallbackService
} from '../src/platform/integrations/piwigoGalleryCallback/service';
import { PiwigoGalleryCallbackAuthenticationError } from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';
import { createServer } from '../src/runtime/accountRuntime/httpServer';

describe('account-runtime Piwigo Gallery callback route', () => {
  it('authenticates in onRequest before malformed JSON can be parsed', async () => {
    const callback = callbackStub({ authenticated: false });
    const server = createServer({ config: testConfig(), deploymentIntegrations: [topomareDeploymentIntegration({ piwigoGalleryCallback: callback.service })] });

    const response = await server.inject({
      method: 'POST',
      url: PIWIGO_GALLERY_CALLBACK_PATH,
      headers: { 'content-type': 'application/json' },
      payload: '{broken'
    });
    await server.close();

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'unauthorized' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(callback.process).not.toHaveBeenCalled();
  });

  it('returns a generic no-store parse error after successful authentication', async () => {
    const callback = callbackStub();
    const server = createServer({ config: testConfig(), deploymentIntegrations: [topomareDeploymentIntegration({ piwigoGalleryCallback: callback.service })] });

    const response = await server.inject({
      method: 'POST',
      url: PIWIGO_GALLERY_CALLBACK_PATH,
      headers: {
        authorization: 'Bearer valid',
        'content-type': 'application/json'
      },
      payload: '{broken'
    });
    await server.close();

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_request' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(callback.process).not.toHaveBeenCalled();
  });

  it('enforces the callback body limit after authentication', async () => {
    const callback = callbackStub();
    const server = createServer({ config: testConfig(), deploymentIntegrations: [topomareDeploymentIntegration({ piwigoGalleryCallback: callback.service })] });

    const response = await server.inject({
      method: 'POST',
      url: PIWIGO_GALLERY_CALLBACK_PATH,
      headers: {
        authorization: 'Bearer valid',
        'content-type': 'application/json'
      },
      payload: JSON.stringify({ payload: 'x'.repeat(PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES) })
    });
    await server.close();

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'payload_too_large' });
    expect(callback.process).not.toHaveBeenCalled();
  });

  it('returns the unwrapped contract receipt and generic rate-limit errors', async () => {
    const callback = callbackStub();
    const server = createServer({ config: testConfig(), deploymentIntegrations: [topomareDeploymentIntegration({ piwigoGalleryCallback: callback.service })] });
    const request = {
      method: 'POST' as const,
      url: PIWIGO_GALLERY_CALLBACK_PATH,
      headers: {
        authorization: 'Bearer valid',
        'content-type': 'application/json'
      },
      payload: { schemaVersion: 1 }
    };

    const success = await server.inject(request);
    callback.rateLimit.mockImplementationOnce(() => {
      throw new PiwigoGalleryCallbackHttpError(429, 'rate_limited');
    });
    const limited = await server.inject(request);
    await server.close();

    expect(success.statusCode).toBe(200);
    expect(success.json()).toEqual(callback.receipt);
    expect(success.headers['cache-control']).toBe('no-store');
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
  });

  it('does not expose the Gallery callback action through the admin-token route', async () => {
    const runtimeExecute = vi.fn(async () => ({ legacy: true }));
    const server = createServer({
      config: testConfig({ BOT_INTERNAL_ADMIN_TOKEN: 'admin-token' }),
      runtimeActions: { execute: runtimeExecute },
      deploymentIntegrations: [topomareDeploymentIntegration({})]
    });

    const response = await server.inject({
      method: 'POST',
      url: '/internal/admin/actions/piwigo.albumUploadObserved',
      headers: { 'x-wa-bot-admin-token': 'admin-token' },
      payload: { scopeId: 'scope-rockdev' }
    });
    await server.close();

    expect(response.statusCode).toBe(404);
    expect(runtimeExecute).not.toHaveBeenCalled();
  });
});

function callbackStub(options: { authenticated?: boolean } = {}) {
  const principal = {
    issuer: 'https://id.topomare.de/realms/topomare',
    audience: 'wabp-gallery-callback',
    clientId: 'topomare-piwigo-gallery-callback',
    subject: '018f62d4-a835-7cc1-89b0-84d75c7a2b41'
  };
  const receipt = {
    schemaVersion: 1,
    eventId: `piwigo-image:${'a'.repeat(64)}`,
    payloadSha256: 'b'.repeat(64),
    processed: true
  };
  const authenticate = vi.fn(async () => {
    if (options.authenticated === false) throw new PiwigoGalleryCallbackAuthenticationError();
    return principal;
  });
  const rateLimit = vi.fn();
  const process = vi.fn(async () => receipt);
  return {
    service: { authenticate, rateLimit, process } as unknown as PiwigoGalleryCallbackService,
    authenticate,
    rateLimit,
    process,
    receipt
  };
}

function testConfig(overrides: Record<string, unknown> = {}) {
  return parseAppConfigInput({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-session',
    RUNTIME_BINDING_ID: 'test-runtime',
    WHATSAPP_ACCOUNT_ID: 'test-account',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    LOG_LEVEL: 'silent',
    ...overrides
  });
}
