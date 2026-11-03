import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { readPluginStoredMedia } from '../../../src/platform/pluginRuntime/runtime/pluginMediaStore';
import { parsePluginInlineImage, stagedPluginInlineImage } from '../../../src/platform/operatorConsole/pluginInlineImage';
import { createPluginConsoleContext } from '../../../src/platform/operatorConsole/pluginConsoleContext';

const roots: string[] = [];
const MEDIA_ONE = '11111111-1111-4111-8111-111111111111';
const MEDIA_TWO = '22222222-2222-4222-8222-222222222222';
const MEDIA_TEXT = '33333333-3333-4333-8333-333333333333';
afterAll(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function stagedRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-media-'));
  roots.push(root);
  const dir = path.join(root, 'plugin-staging', 'official.sticker-thief');
  await mkdir(dir, { recursive: true });
  const meta = { id: MEDIA_ONE, pluginId: 'official.sticker-thief', messageId: 'm1', filename: 'sticker.webp', mimeType: 'image/webp', sizeBytes: 4, sha256: 'a'.repeat(64), createdAt: '2026-11-03T00:00:00.000Z' };
  await writeFile(path.join(dir, `${MEDIA_ONE}.json`), JSON.stringify(meta));
  await writeFile(path.join(dir, `${MEDIA_ONE}.bin`), Buffer.from('RIFF'));
  await writeFile(path.join(dir, `${MEDIA_TWO}.json`), JSON.stringify({ ...meta, id: MEDIA_TWO, pluginId: 'vendor.other' }));
  await writeFile(path.join(dir, `${MEDIA_TWO}.bin`), Buffer.from('RIFF'));
  await writeFile(path.join(dir, `${MEDIA_TEXT}.json`), JSON.stringify({ ...meta, id: MEDIA_TEXT, filename: 'notes.txt', mimeType: 'text/plain' }));
  await writeFile(path.join(dir, `${MEDIA_TEXT}.bin`), Buffer.from('hello'));
  return root;
}

describe('plugin media for the operator console', () => {
  it('reads staged media without a transport and refuses other owners or unsafe ids', async () => {
    const rootDir = await stagedRoot();
    const stored = await readPluginStoredMedia({ rootDir, pluginId: 'official.sticker-thief', mediaId: MEDIA_ONE });
    expect(stored?.media.mimeType).toBe('image/webp');
    expect(stored?.buffer.toString()).toBe('RIFF');
    expect(await readPluginStoredMedia({ rootDir, pluginId: 'official.sticker-thief', mediaId: MEDIA_TWO })).toBeUndefined();
    expect(await readPluginStoredMedia({ rootDir, pluginId: 'official.sticker-thief', mediaId: '00000000-0000-4000-8000-000000000000' })).toBeUndefined();
    await expect(readPluginStoredMedia({ rootDir, pluginId: 'official.sticker-thief', mediaId: '../' + MEDIA_ONE.slice(3) })).rejects.toThrow();
  });

  it('serves a staged image by id without plugin code, refusing other owners, non-images and bad ids', async () => {
    const rootDir = await stagedRoot();
    const image = await stagedPluginInlineImage({ rootDir, pluginId: 'official.sticker-thief', mediaId: MEDIA_ONE });
    expect(image).toMatchObject({ filename: 'sticker.webp', mimeType: 'image/webp', sha256: 'a'.repeat(64) });
    expect(image.buffer.toString()).toBe('RIFF');
    await expect(stagedPluginInlineImage({ rootDir, pluginId: 'official.sticker-thief', mediaId: MEDIA_TWO })).rejects.toMatchObject({ statusCode: 404 });
    await expect(stagedPluginInlineImage({ rootDir, pluginId: 'vendor.other', mediaId: MEDIA_ONE })).rejects.toMatchObject({ statusCode: 404 });
    await expect(stagedPluginInlineImage({ rootDir, pluginId: 'official.sticker-thief', mediaId: MEDIA_TEXT })).rejects.toMatchObject({ statusCode: 415 });
    await expect(stagedPluginInlineImage({ rootDir, pluginId: 'official.sticker-thief', mediaId: '../' + MEDIA_ONE })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('hands console operations a read-only media store when the host provides one', () => {
    const read = vi.fn(async () => undefined);
    const base = {
      db: {} as never, manifest: { pluginId: 'official.sticker-thief', databases: [] } as never,
      declaration: { operationId: 'official.sticker-thief.stickerGallery', access: 'read', authorization: 'operator', description: 'x' } as const,
      runtime: { runtimeBindingId: 'runtime-a', whatsAppAccountId: 'account-a' }, databaseRoot: '/tmp/none', publicOrigin: 'https://console.example',
      manager: { resolveConfig: vi.fn(), configure: vi.fn(), isEnabled: vi.fn() } as never,
      localeFor: async () => 'en', executeRuntimeAction: vi.fn(), actorWid: () => 'op@system', actorIdentityId: async () => 'id', audit: vi.fn()
    };
    expect(createPluginConsoleContext({ ...base, mediaStore: { read } }).context.mediaStore?.read).toBe(read);
    expect(createPluginConsoleContext(base).context.mediaStore).toBeUndefined();
  });

  it('accepts only inline-safe images of a sane size from plugin console operations', () => {
    const body = Buffer.from('RIFF').toString('base64');
    const image = parsePluginInlineImage({ filename: 'my sticker.webp', mimeType: 'image/webp', sha256: 'b'.repeat(64), bodyBase64: body });
    expect(image).toMatchObject({ filename: 'my_sticker.webp', mimeType: 'image/webp', sha256: 'b'.repeat(64) });
    expect(image.buffer.toString()).toBe('RIFF');
    expect(() => parsePluginInlineImage({ filename: 'x.svg', mimeType: 'image/svg+xml', sha256: 'b'.repeat(64), bodyBase64: body })).toThrow(expect.objectContaining({ statusCode: 415 }));
    expect(() => parsePluginInlineImage({ filename: 'x.html', mimeType: 'text/html', sha256: 'b'.repeat(64), bodyBase64: body })).toThrow(expect.objectContaining({ statusCode: 415 }));
    expect(() => parsePluginInlineImage({ filename: 'x.webp', mimeType: 'image/webp', sha256: 'b'.repeat(64), bodyBase64: body }, 2)).toThrow(expect.objectContaining({ statusCode: 413 }));
    expect(() => parsePluginInlineImage({ filename: 'x.webp', mimeType: 'image/webp', sha256: 'nope', bodyBase64: body })).toThrow();
  });
});
