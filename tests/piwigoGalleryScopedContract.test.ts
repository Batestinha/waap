import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiwigoGalleryClient } from '../src/plugins/official/piwigo-gallery/piwigoClient';
import { resolveGalleryConnection } from '../src/plugins/official/piwigo-gallery/store';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('Piwigo gallery scoped contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not fall back to a global gallery connection record', async () => {
    const store = new MemoryPluginDataStore();
    await store.set('gallery.connection', {
      piwigoBaseUrl: 'https://legacy.example',
      botSecret: 'legacy-secret'
    });

    await expect(resolveGalleryConnection(store)).resolves.toBeUndefined();
  });

  it('uses the WABP Piwigo webservice namespace', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: {
        extensions: ['jpg']
      }
    })));
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'https://gallery.example',
      botSecret: 'secret'
    });
    await expect(client.acceptedTypes()).resolves.toEqual({ extensions: ['jpg'] });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gallery.example/ws.php?format=json&method=wabp.piwigo.media.acceptedTypes',
      expect.objectContaining({ method: 'POST' })
    );
  });
});
