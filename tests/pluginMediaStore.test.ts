import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalPluginMediaStore } from '../src/platform/pluginRuntime/runtime/pluginMediaStore';
import { MockTransportAdapter } from './support/mockTransport';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('LocalPluginMediaStore file staging', () => {
  it('stages host-held bytes with the same size limit, naming and hashing rules', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-media-store-'));
    roots.push(root);
    const store = new LocalPluginMediaStore({ rootDir: root, transport: new MockTransportAdapter() }).forPlugin('official.sticker-thief');
    const buffer = Buffer.from('RIFF....WEBP');
    await expect(store.stageBuffer!({ messageId: 'archived-1', mimeType: 'image/webp', buffer }, { maxBytes: 4 }))
      .resolves.toMatchObject({ ok: false, reason: 'too-large', sizeBytes: buffer.length });
    const staged = await store.stageBuffer!({ messageId: 'archived-1', mimeType: 'image/webp', buffer }, { fallbackFilename: 'sticker.webp' });
    expect(staged).toMatchObject({ ok: true, media: { messageId: 'archived-1', filename: 'sticker.webp', extension: 'webp', mimeType: 'image/webp', sizeBytes: buffer.length,
      sha256: (await import('node:crypto')).createHash('sha256').update(buffer).digest('hex') } });
    if (!staged.ok) throw new Error('expected staged media');
    await expect(store.read(staged.media.id)).resolves.toMatchObject({ buffer });
  });

  it('uses the bounded transport file path and exposes a file-backed staged object', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-media-store-'));
    roots.push(root);
    const transport = new MockTransportAdapter();
    transport.downloadMediaToFile = vi.fn(async (_messageId, destinationPath) => {
      await writeFile(destinationPath, Buffer.from('original-media'));
      return {
        ok: true as const,
        filename: 'original.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 14
      };
    });
    const store = new LocalPluginMediaStore({ rootDir: root, transport }).forPlugin('official.test');

    const staged = await store.stageMessage('message-1', {
      maxBytes: 100,
      allowedExtensions: ['mp4']
    });

    expect(staged).toMatchObject({
      ok: true,
      media: { filename: 'original.mp4', mimeType: 'video/mp4', sizeBytes: 14 }
    });
    if (!staged.ok) throw new Error('Expected media to be staged.');
    const file = await store.openFile?.(staged.media.id);
    expect(file?.media.sha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(readFile(file!.path, 'utf8')).resolves.toBe('original-media');
    expect(transport.downloadMediaToFile).toHaveBeenCalledWith(
      'message-1',
      expect.stringMatching(/\.partial$/),
      { maxBytes: 100 }
    );
  });

  it('does not leave a partial file when the transport rejects the declared size', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-media-store-limit-'));
    roots.push(root);
    const transport = new MockTransportAdapter();
    transport.downloadMediaToFile = vi.fn(async () => ({
      ok: false as const,
      reason: 'too-large' as const,
      sizeBytes: 500
    }));
    const store = new LocalPluginMediaStore({ rootDir: root, transport }).forPlugin('official.test');

    await expect(store.stageMessage('message-2', { maxBytes: 100 })).resolves.toMatchObject({
      ok: false,
      reason: 'too-large',
      sizeBytes: 500
    });
  });
});
