import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PiwigoApiError,
  PiwigoGalleryClient
} from '../.cache/official-plugin-tests/piwigo-gallery/src/piwigoClient';
import type { GalleryConnection } from '../.cache/official-plugin-tests/piwigo-gallery/src/config';

const TOPOMARE_USER_ID = '0198b63a-c716-7ced-a969-7e11f03a9085';

describe('PiwigoGalleryClient subject-contract validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('rejects malformed success envelopes with the exact method metadata', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'success',
      result: { extensions: ['jpg'] }
    })));

    await expect(client().acceptedTypes()).rejects.toMatchObject({
      name: 'PiwigoApiError',
      message: 'Piwigo returned an invalid response envelope for topomare.gallery.acceptedMediaTypes.',
      method: 'topomare.gallery.acceptedMediaTypes',
      httpStatus: 200,
      ambiguousOutcome: true
    });
  });

  it('rejects every non-2xx response even if its JSON body claims success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'ok',
      result: acceptedTypesResult()
    }, 401)));

    await expect(client().acceptedTypes()).rejects.toMatchObject({
      name: 'PiwigoApiError',
      method: 'topomare.gallery.acceptedMediaTypes',
      httpStatus: 401,
      ambiguousOutcome: false
    });
  });

  it('uses an OIDC bearer token and rejects redirects at the fetch boundary', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer service-token');
      return jsonResponse({ stat: 'ok', result: acceptedTypesResult() });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().acceptedTypes()).resolves.toEqual({
      extensions: ['jpg', 'png'],
      mediaOnly: true,
      maxFileSize: 12_000_000
    });
  });

  it('requires the exact callback-v3 payload field tuple in integration status', async () => {
    const result = statusResult();
    result.capabilities.album_upload_observed_callback.payload_fields = [
      'scopeId', 'eventId', 'albumId', 'albumName', 'siteLabel',
      'userDisplayName', 'observedAt', 'files'
    ];
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ stat: 'ok', result })));

    await expect(client().status()).rejects.toMatchObject({
      name: 'PiwigoApiError',
      method: 'topomare.gallery.integrationStatus'
    });
  });

  it('binds announcement downloads to image ID, byte count, and SHA-256', async () => {
    const content = Buffer.from('immutable announcement media');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(new URL(url).searchParams.get('method')).toBe('topomare.gallery.downloadAnnouncementMedia');
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('image_id')).toBe('42');
      expect(body.get('expected_sha256')).toBe(sha256);
      return jsonResponse({
        stat: 'ok',
        result: {
          schema_version: 1,
          image_id: 42,
          filename: 'photo.jpg',
          mime_type: 'image/jpeg',
          size_bytes: content.length,
          content_base64: content.toString('base64'),
          sha256
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().downloadForAnnouncement({ imageId: 42, expectedSha256: sha256 }))
      .resolves.toEqual({ filename: 'photo.jpg', mimeType: 'image/jpeg', buffer: content });
  });

  it('treats all post-upload response validation failures as ambiguous', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'ok',
      result: uploadResult({ url: 'https://attacker.example/image/42' })
    })));

    await expect(client().uploadForSubject(uploadInput())).rejects.toMatchObject({
      name: 'PiwigoApiError',
      method: 'topomare.gallery.uploadForSubject',
      ambiguousOutcome: true,
      message: 'Piwigo upload result failed immutable post-upload validation.'
    });
  });

  it('requires the server to echo the exact durable v4 upload key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'ok',
      result: uploadResult({ idempotency_key: 'v4:different-upload-attempt' })
    })));

    await expect(client().uploadForSubject(uploadInput())).rejects.toMatchObject({
      ambiguousOutcome: true,
      message: 'Piwigo upload result failed immutable post-upload validation.'
    });
  });

  it('uses the long transfer timeout for subject uploads', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return jsonResponse({ stat: 'ok', result: uploadResult() });
    }));
    const upload = client(10, 100).uploadForSubject(uploadInput());

    await vi.advanceTimersByTimeAsync(11);
    expect(requestSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(39);
    await expect(upload).resolves.toMatchObject({
      imageId: 42,
      idempotencyKey: 'v4:upload-attempt-1234',
      piwigoUserId: 17
    });
  });
});

function client(timeoutMs = 15_000, uploadTimeoutMs = 30 * 60_000): PiwigoGalleryClient {
  return new PiwigoGalleryClient(connection(), {
    accessToken: vi.fn(async () => 'service-token'),
    invalidate: vi.fn()
  }, timeoutMs, uploadTimeoutMs);
}

function connection(): GalleryConnection {
  return {
    piwigoBaseUrl: 'https://gallery.example',
    topomareOidcIssuer: 'https://id.example/realms/topomare',
    topomareWabpProviderNamespace: 'wabp-production',
    topomarePiwigoProviderNamespace: 'piwigo-production',
    serviceOidcClientId: 'topomare-wabp-gallery-service',
    serviceOidcClientSecret: '0123456789abcdef'
  };
}

function identityEcho() {
  return {
    schema_version: 1 as const,
    topomare_user_id: TOPOMARE_USER_ID,
    wabp_provider_namespace: 'wabp-production',
    wabp_identity_id: 'identity-1',
    piwigo_provider_namespace: 'piwigo-production',
    piwigo_user_id: 17,
    scope_id: 'scope-1'
  };
}

function uploadInput() {
  return {
    idempotencyKey: 'v4:upload-attempt-1234',
    principal: {
      topomareUserId: TOPOMARE_USER_ID,
      wabpProviderNamespace: 'wabp-production',
      wabpIdentityId: 'identity-1'
    },
    piwigoUserId: 17,
    scopeId: 'scope-1',
    onde: 'Sintra',
    quando: '04-08-2026',
    withUserIds: [4],
    albumSource: { kind: 'manual' as const },
    filename: 'photo.jpg',
    mimeType: 'image/jpeg',
    buffer: Buffer.from('image')
  };
}

function uploadResult(overrides: Record<string, unknown> = {}) {
  return {
    ...identityEcho(),
    category_id: 7,
    category_label: 'Sintra',
    category_url: 'https://gallery.example/index.php?/category/7',
    created_category: false,
    onde: 'Sintra',
    quando: '04-08-2026',
    with_user_ids: [4],
    album_source: null,
    image_id: 42,
    url: 'https://gallery.example/picture.php?/42',
    idempotency_key: 'v4:upload-attempt-1234',
    ...overrides
  };
}

function acceptedTypesResult() {
  return {
    schema_version: 1,
    extensions: ['jpg', 'png'],
    media_only: true,
    upload_form_all_types: false,
    max_file_size: 12_000_000
  };
}

function statusResult() {
  return {
    schema_version: 1,
    plugin: 'topomare_wabp_gallery',
    version: '0.4.0',
    release_ready: true,
    blocking_gaps: [],
    capabilities: {
      active_people_contract: { version: 1, subject_bound: true, lifecycle_authority: 'topomare' },
      upload_resolution_contract: {
        version: 1,
        subject_bound: true,
        scope_authority: 'wabp',
        category_url: 'absolute_same_origin_https'
      },
      subject_upload_contract: {
        version: 1,
        subject_authorization_version: 1,
        image_url: 'absolute_same_origin_https',
        category_url: 'absolute_same_origin_https',
        identity_binding: {
          topomare_user_id: true,
          wabp_provider_namespace: true,
          wabp_identity_id: true,
          piwigo_provider_namespace: true,
          piwigo_user_id: true
        },
        idempotency: {
          version: 4,
          required: true,
          key_pattern: '^v4:[A-Za-z0-9][A-Za-z0-9._:-]{12,123}$',
          stable_image_id: true,
          stable_wabp_identity_binding: true,
          album_source_binding: true
        }
      },
      event_community_album_source: {
        version: 1,
        source_kind: 'community-event',
        scope_authority: 'wabp',
        stable_source_mapping: true,
        revision_required: true
      },
      accepted_media_types: { version: 1, media_only: true },
      announcement_media_download: {
        version: 1,
        expected_sha256_required: true,
        encoding: 'base64',
        max_bytes: 32 * 1024 * 1024
      },
      album_upload_observed_callback: {
        version: 3,
        action: 'piwigo.albumUploadObserved',
        stable_event_id: true,
        delivery_mode: 'durable_per_file_outbox',
        file_sha256_required: true,
        payload_fields: [
          'eventId', 'scopeId', 'albumId', 'albumName', 'siteLabel',
          'userDisplayName', 'observedAt', 'files'
        ]
      },
      consumer_preflight: {
        version: 1,
        release_ready_required: true,
        required_capability_versions: {
          active_people_contract: 1,
          upload_resolution_contract: 1,
          subject_upload_contract: 1,
          subject_upload_idempotency: 4,
          event_community_album_source: 1,
          accepted_media_types: 1,
          announcement_media_download: 1,
          album_upload_observed_callback: 3
        }
      }
    }
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}
