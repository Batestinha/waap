import { describe, expect, it, vi } from 'vitest';
import { fetchPublishedWebBuild, webBuildFromServiceWorker } from '../src/platform/webCompatibility/publishedWebBuild';

describe('published WhatsApp Web build', () => {
  it.each([
    ['self.__swData={"client_revision":1031234567,"x":1}', '2.3000.1031234567'],
    ['{\\"client_revision\\":1031234568}', '2.3000.1031234568'],
    ["client_revision: '1031234569'", '2.3000.1031234569'],
    ['client_revision:1031234570,', '2.3000.1031234570']
  ])('reads the client revision the way the former Baileys reader did: %s', (text, build) => {
    expect(webBuildFromServiceWorker(text)).toBe(build);
  });

  it('reports no build when the service worker has no revision', () => {
    expect(webBuildFromServiceWorker('self.x = 1')).toBeUndefined();
  });

  it('requests the service worker with the same headers and fails closed', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{"client_revision":1031234571}'));
    await expect(fetchPublishedWebBuild({ fetchImpl })).resolves.toBe('2.3000.1031234571');
    expect(fetchImpl).toHaveBeenCalledWith('https://web.whatsapp.com/sw.js', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ 'sec-fetch-site': 'none', 'user-agent': expect.stringContaining('Chrome/131') })
    }));
    for (const failing of [
      async () => new Response('blocked', { status: 403 }),
      async () => new Response('no revision here'),
      async () => { throw new TypeError('network down'); }
    ]) {
      await expect(fetchPublishedWebBuild({ fetchImpl: vi.fn<typeof fetch>(failing) })).rejects.toThrow('Published build unavailable');
    }
  });
});
