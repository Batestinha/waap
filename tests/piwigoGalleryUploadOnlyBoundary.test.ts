import { afterEach, describe, expect, it, vi } from 'vitest';
import { topomareDeploymentIntegration } from '../src/platform/integrations/topomareDeployment/http';
import type { GalleryConnection } from '../.cache/official-plugin-tests/piwigo-gallery/src/config';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import { PiwigoGalleryClient } from '../.cache/official-plugin-tests/piwigo-gallery/src/piwigoClient';
import {
  PIWIGO_GALLERY_UPLOAD_ONLY_BOUNDARY_SHA256,
  PiwigoGalleryBoundaryError,
  assertPiwigoGalleryCommandRoute,
  assertPiwigoGalleryExternalAction,
  assertPiwigoGalleryOutboundMethod,
  assertPiwigoGalleryPluginManifestBoundary,
  piwigoGalleryUploadOnlyBoundary
} from '../.cache/official-plugin-tests/piwigo-gallery/src/uploadOnlyBoundary';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import type { PiwigoGalleryCallbackService } from '../src/platform/integrations/piwigoGalleryCallback/service';
import { createServer } from '../src/runtime/accountRuntime/httpServer';

const TOPOMARE_USER_ID = '0198b63a-c716-7ced-a969-7e11f03a9085';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('official Piwigo Gallery upload-only boundary', () => {
  it('publishes the exact upload surface and an explicit exhaustive end-user-auth denial', () => {
    expect(piwigoGalleryUploadOnlyBoundary).toMatchObject({
      schemaVersion: 1,
      contractId: 'topomare.wabp-piwigo-gallery-upload-only.v1',
      pluginId: 'official.piwigo-gallery',
      boundaryPurpose: 'authorized-gallery-upload-workflow-only',
      credentialAuthority: 'topomare-central-identity',
      commands: ['/gallery status', '/gallery configure', '/gallery upload'],
      permissions: ['piwigo-gallery.configure', 'piwigo-gallery.upload'],
      forbiddenEndUserCapabilities: [
        'account-linking',
        'authentication',
        'credential-migration',
        'credential-validation',
        'login',
        'one-time-password',
        'password',
        'password-reset',
        'registration'
      ]
    });
    expect(piwigoGalleryUploadOnlyBoundary.outboundPiwigoApi.methods).toEqual([
      'topomare.gallery.integrationStatus',
      'topomare.gallery.acceptedMediaTypes',
      'topomare.gallery.peopleForSubject',
      'topomare.gallery.resolveUploadForSubject',
      'topomare.gallery.uploadForSubject',
      'topomare.gallery.downloadAnnouncementMedia'
    ]);
    expect(piwigoGalleryUploadOnlyBoundary.inboundPiwigoCallback).toEqual({
      action: 'piwigo.albumUploadObserved',
      authorization: 'topomare-oidc-service-bearer',
      httpMethod: 'POST',
      path: '/integrations/piwigo/album-upload-observed'
    });
    expect(PIWIGO_GALLERY_UPLOAD_ONLY_BOUNDARY_SHA256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('fails every unlisted Piwigo method and Gallery command closed', () => {
    for (const method of piwigoGalleryUploadOnlyBoundary.outboundPiwigoApi.methods) {
      expect(() => assertPiwigoGalleryOutboundMethod(method)).not.toThrow();
    }
    for (const forbiddenMethod of [
      'pwg.session.login',
      'pwg.users.add',
      'topomare.gallery.authenticate',
      'topomare.gallery.linkAccount',
      'topomare.gallery.register',
      'topomare.gallery.resetPassword',
      'topomare.gallery.sendOtp'
    ]) {
      expect(() => assertPiwigoGalleryOutboundMethod(forbiddenMethod))
        .toThrow(PiwigoGalleryBoundaryError);
    }
    for (const route of [
      ['gallery', 'login'],
      ['gallery', 'link'],
      ['gallery', 'otp'],
      ['gallery', 'register'],
      ['gallery', 'reset-password']
    ] as const) {
      expect(() => assertPiwigoGalleryCommandRoute(route[0], route[1]))
        .toThrow(PiwigoGalleryBoundaryError);
    }
    expect(() => assertPiwigoGalleryExternalAction('piwigo.albumUploadObserved'))
      .not.toThrow();
    for (const forbiddenAction of [
      'piwigo.authenticate',
      'piwigo.linkAccount',
      'piwigo.register',
      'piwigo.resetPassword',
      'piwigo.sendOtp'
    ]) {
      expect(() => assertPiwigoGalleryExternalAction(forbiddenAction))
        .toThrow(PiwigoGalleryBoundaryError);
    }
  });

  it('keeps plugin commands, permissions, capabilities, and actions within the exact boundary', () => {
    expect(() => assertPiwigoGalleryPluginManifestBoundary(piwigoGalleryPlugin.manifest))
      .not.toThrow();
    expect(piwigoGalleryPlugin.manifest.commands).toEqual(
      piwigoGalleryUploadOnlyBoundary.commands
    );
    expect(piwigoGalleryPlugin.manifest.requiredPermissions).toEqual(
      piwigoGalleryUploadOnlyBoundary.permissions
    );
    expect(piwigoGalleryPlugin.manifest.requiredBotCapabilities).toEqual([]);
    expect(piwigoGalleryPlugin.manifest.dangerousActions).toEqual([]);
    expect(piwigoGalleryPlugin.manifest.externalActions).toEqual([{
      actionId: 'piwigo.albumUploadObserved',
      access: 'mutation',
      scope: 'scope',
      timeoutMs: 30_000,
      description: 'Observe a scoped Piwigo album upload and schedule its WhatsApp announcement.'
    }]);
  });

  it('performs a subject-bound media upload through the one allowed upload method', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(
        'https://gallery.example/ws.php?format=json&method=topomare.gallery.uploadForSubject'
      );
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer service-token');
      const body = init?.body;
      expect(body).toBeInstanceOf(FormData);
      const form = body as FormData;
      expect(form.get('topomare_user_id')).toBe(TOPOMARE_USER_ID);
      expect(form.get('wabp_identity_id')).toBe('identity-1');
      expect(form.get('scope_id')).toBe('scope-1');
      expect(form.get('idempotency_key')).toBe('v4:upload-boundary-proof-0001');
      expect(form.get('image')).toBeInstanceOf(Blob);
      return jsonResponse({
        stat: 'ok',
        result: uploadResult()
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const tokenProvider = {
      accessToken: vi.fn(async () => 'service-token'),
      invalidate: vi.fn()
    };
    const client = new PiwigoGalleryClient(connection(), tokenProvider);

    await expect(client.uploadForSubject({
      idempotencyKey: 'v4:upload-boundary-proof-0001',
      principal: {
        topomareUserId: TOPOMARE_USER_ID,
        wabpProviderNamespace: 'wabp-production',
        wabpIdentityId: 'identity-1'
      },
      piwigoUserId: 17,
      scopeId: 'scope-1',
      onde: 'Sintra',
      quando: '21-08-2026',
      withUserIds: [4],
      albumSource: { kind: 'manual' },
      filename: 'proof.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('non-production-upload-proof')
    })).resolves.toMatchObject({
      imageId: 42,
      piwigoUserId: 17,
      idempotencyKey: 'v4:upload-boundary-proof-0001'
    });
    expect(tokenProvider.accessToken).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    '/integrations/piwigo/login',
    '/integrations/piwigo/register',
    '/integrations/piwigo/password-reset',
    '/integrations/piwigo/otp',
    '/integrations/piwigo/account-link'
  ])('does not expose forbidden end-user identity route %s', async (path) => {
    const authenticate = vi.fn(async () => ({
      issuer: 'https://auth.example/realms/topomare',
      audience: 'wabp-gallery-callback',
      clientId: 'topomare-piwigo-gallery-callback',
      subject: TOPOMARE_USER_ID
    }));
    const process = vi.fn();
    const callback = {
      authenticate,
      rateLimit: vi.fn(),
      process
    } as unknown as PiwigoGalleryCallbackService;
    const server = createServer({ config: testConfig(), deploymentIntegrations: [topomareDeploymentIntegration({ piwigoGalleryCallback: callback })] });

    const response = await server.inject({
      method: 'POST',
      url: path,
      headers: { 'content-type': 'application/json' },
      payload: {}
    });
    await server.close();

    expect(response.statusCode).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });
});

function connection(): GalleryConnection {
  return {
    piwigoBaseUrl: 'https://gallery.example',
    topomareOidcIssuer: 'https://auth.example/realms/topomare',
    topomareWabpProviderNamespace: 'wabp-production',
    topomarePiwigoProviderNamespace: 'piwigo-production',
    serviceOidcClientId: 'topomare-wabp-gallery-service',
    serviceOidcClientSecret: '0123456789abcdef'
  };
}

function uploadResult() {
  return {
    schema_version: 1,
    topomare_user_id: TOPOMARE_USER_ID,
    wabp_provider_namespace: 'wabp-production',
    wabp_identity_id: 'identity-1',
    piwigo_provider_namespace: 'piwigo-production',
    piwigo_user_id: 17,
    scope_id: 'scope-1',
    category_id: 7,
    category_label: 'Sintra',
    category_url: 'https://gallery.example/index.php?/category/7',
    created_category: false,
    onde: 'Sintra',
    quando: '21-08-2026',
    with_user_ids: [4],
    album_source: null,
    image_id: 42,
    url: 'https://gallery.example/picture.php?/42',
    idempotency_key: 'v4:upload-boundary-proof-0001'
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function testConfig() {
  return parseAppConfigInput({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-session',
    RUNTIME_BINDING_ID: 'test-runtime',
    WHATSAPP_ACCOUNT_ID: 'test-account',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    LOG_LEVEL: 'silent'
  });
}
