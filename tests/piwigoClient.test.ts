import { describe, expect, it } from 'vitest';
import { PiwigoClient } from '../src/integrations/piwigo/piwigoClient';

describe('Piwigo client', () => {
  it('fetches categories with API key headers', async () => {
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit | undefined }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      requests.push({ input, init });
      return new Response(
        JSON.stringify({
          stat: 'ok',
          result: { categories: [{ id: 12, name: 'Events' }] }
        }),
        { status: 200 }
      );
    };

    const client = new PiwigoClient({
      baseUrl: 'https://piwigo.example',
      authMode: 'api_key',
      apiKey: 'secret',
      fetchImpl: fetchMock
    });

    await expect(client.getCategories()).resolves.toEqual([{ id: '12', name: 'Events' }]);
    expect((requests[0]?.init?.headers as Record<string, string>).Authorization).toBe('Bearer secret');
  });

  it('uploads an image through multipart form data', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ stat: 'ok', result: { image_id: 99 } }), { status: 200 });

    const client = new PiwigoClient({
      baseUrl: 'https://piwigo.example',
      authMode: 'api_key',
      apiKey: 'secret',
      fetchImpl: fetchMock
    });

    await expect(
      client.uploadImageSimple({
        buffer: Buffer.from('image-bytes'),
        filename: 'image.jpg',
        mimeType: 'image/jpeg',
        albumId: '12'
      })
    ).resolves.toEqual({ imageId: '99' });
  });
});
