import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PiwigoApiError,
  PiwigoGalleryClient
} from '../src/plugins/official/piwigo-gallery/piwigoClient';

describe('PiwigoGalleryClient response validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('rejects a malformed success envelope with request metadata', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'success',
      result: { extensions: ['jpg'] }
    }, 502)));

    const error = await rejectedError(client().acceptedTypes());

    expect(error).toBeInstanceOf(PiwigoApiError);
    expect(error).toMatchObject({
      name: 'PiwigoApiError',
      message: 'Piwigo returned an invalid response envelope for wabp.piwigo.media.acceptedTypes.',
      method: 'wabp.piwigo.media.acceptedTypes',
      httpStatus: 502,
      piwigoCode: undefined,
      cause: expect.any(Error)
    });
  });

  it('rejects a stat:ok envelope whose method result has the wrong shape', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'ok',
      result: {
        extensions: 'jpg',
        max_file_size: -1
      }
    })));

    const error = await rejectedError(client().acceptedTypes());

    expect(error).toBeInstanceOf(PiwigoApiError);
    expect(error).toMatchObject({
      message: 'Piwigo returned an invalid result for wabp.piwigo.media.acceptedTypes.',
      method: 'wabp.piwigo.media.acceptedTypes',
      httpStatus: 200,
      piwigoCode: undefined,
      cause: expect.any(Error)
    });
  });

  it('exposes Piwigo failure code and HTTP status on typed API errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'fail',
      err: 4012,
      message: 'Bot secret rejected.'
    }, 403)));

    const error = await rejectedError(client().acceptedTypes());

    expect(error).toBeInstanceOf(PiwigoApiError);
    expect(error).toMatchObject({
      name: 'PiwigoApiError',
      message: 'Bot secret rejected.',
      method: 'wabp.piwigo.media.acceptedTypes',
      httpStatus: 403,
      piwigoCode: 4012
    });
  });

  it('preserves stat:ok results even when the HTTP response is non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'ok',
      result: {
        extensions: ['jpg', 'png'],
        media_only: true,
        max_file_size: 12_000_000
      }
    }, 401)));

    await expect(client().acceptedTypes()).resolves.toEqual({
      extensions: ['jpg', 'png'],
      media_only: true,
      max_file_size: 12_000_000
    });
  });

  it('classifies a non-JSON HTTP 413 as a confirmed rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      '<html><body>Request Entity Too Large</body></html>',
      { status: 413, headers: { 'content-type': 'text/html' } }
    )));

    const error = await rejectedError(client().acceptedTypes());

    expect(error).toBeInstanceOf(PiwigoApiError);
    expect(error).toMatchObject({
      method: 'wabp.piwigo.media.acceptedTypes',
      httpStatus: 413,
      ambiguousOutcome: false
    });
  });

  it('binds announcement downloads to the expected digest and verifies returned bytes locally', async () => {
    const content = Buffer.from('immutable announcement media');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(new URL(url).searchParams.get('method')).toBe('wabp.piwigo.media.downloadForAnnouncement');
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('image_id')).toBe('42');
      expect(body.get('expected_sha256')).toBe(sha256);
      return jsonResponse({
        stat: 'ok',
        result: {
          filename: 'photo.jpg',
          mime_type: 'image/jpeg',
          content_base64: content.toString('base64'),
          sha256
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().downloadForAnnouncement({
      imageId: 42,
      expectedSha256: sha256
    })).resolves.toEqual({
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: content
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects announcement bytes that do not match the persisted digest', async () => {
    const expectedSha256 = createHash('sha256').update('expected').digest('hex');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      stat: 'ok',
      result: {
        filename: 'photo.jpg',
        mime_type: 'image/jpeg',
        content_base64: Buffer.from('substituted').toString('base64'),
        sha256: expectedSha256
      }
    })));

    await expect(client().downloadForAnnouncement({
      imageId: 42,
      expectedSha256
    })).rejects.toMatchObject({
      name: 'PiwigoApiError',
      method: 'wabp.piwigo.media.downloadForAnnouncement',
      message: expect.stringContaining('SHA-256')
    });
  });

  it('uses the long transfer timeout for uploads instead of the API timeout', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return jsonResponse({
        stat: 'ok',
        result: {
          image_id: 42,
          category_id: 7,
          category_label: 'Sintra'
        }
      });
    }));
    const upload = new PiwigoGalleryClient({
      piwigoBaseUrl: 'https://gallery.example',
      botSecret: 'secret'
    }, 10, 100).uploadForJid({
      idempotencyKey: 'upload-attempt-1234',
      whatsappJid: 'actor@c.us',
      scopeId: 'scope-1',
      onde: 'Sintra',
      quando: '2026-08-04',
      withUserIds: [4],
      albumSource: { kind: 'manual' },
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('image')
    });

    await vi.advanceTimersByTimeAsync(11);
    expect(requestSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(39);
    await expect(upload).resolves.toMatchObject({ image_id: 42 });
  });
});

function client(): PiwigoGalleryClient {
  return new PiwigoGalleryClient({
    piwigoBaseUrl: 'https://gallery.example',
    botSecret: 'secret'
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

async function rejectedError(operation: Promise<unknown>): Promise<Error> {
  try {
    await operation;
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error('Expected the Piwigo client to reject with an Error.', { cause: error });
  }
  throw new Error('Expected the Piwigo client operation to reject.');
}
