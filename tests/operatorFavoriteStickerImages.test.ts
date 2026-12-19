import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { storeOperatorAttachment } from '../src/platform/operatorConsole/operatorAttachmentStore';

vi.mock('../src/platform/operatorConsole/operatorAttachmentStore', async importOriginal => ({
  ...await importOriginal<object>(),
  storeOperatorAttachment: vi.fn(),
}));

const bytes = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const stickerId = createHash('sha256').update(bytes).digest('hex');
const image = { filename: 'sticker.webp', mimeType: 'image/webp', sha256: stickerId, bodyBase64: bytes.toString('base64') };
const input = { runtimeBindingId: 'bot-a', stickerId };

function fixture(archived?: { rootDir: string; storageKeys: string[] }) {
  const findMedia = vi.fn(async (_query: { where: Record<string, unknown> }) => (archived?.storageKeys ?? []).map(storageKey => ({ storageKey })));
  const db = { waMessageMedia: { findMany: findMedia }, runtimeBinding: {
    findUnique: async ({ where: { id } }: { where: { id: string } }) =>
      ({ id, whatsAppAccountId: id + '-account', whatsAppSessionId: id + '-session' })
  } };
  const service = new OperatorConsoleOperationsService(db as never, { MEDIA_STORAGE_DIR: archived?.rootDir } as never);
  const download = vi.fn<() => Promise<unknown>>().mockResolvedValue(image);
  let items = [{ id: stickerId }];
  Object.assign(service, {
    executeRuntimeBridgeActionForBinding: async (action: string, _body: unknown, binding: string) => {
      if (action === 'operator.favoriteStickers') return { items: binding === 'bot-a' ? items : [] };
      if (action === 'operator.favoriteStickerImage' && binding === 'bot-a' && items.length) return download();
      throw Object.assign(new Error('Favourite sticker unavailable'), { statusCode: 404 });
    }
  });
  return { service, download, findMedia, unfavorite: () => { items = []; } };
}

it('reuses the verified download on a second picker open and when choosing the sticker', async () => {
  const { service, download } = fixture();
  await service.operatorFavoriteStickers(input);
  const first = await service.operatorFavoriteStickerImage(input);
  expect(first.buffer).toEqual(bytes);
  expect(first.cacheHit).toBeUndefined();
  await service.operatorFavoriteStickers(input);
  await expect(service.operatorFavoriteStickerImage(input)).resolves.toMatchObject({ buffer: bytes, cacheHit: true });

  const store = vi.mocked(storeOperatorAttachment);
  store.mockImplementationOnce(async (_db, _binding, stream: Readable) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks)).toEqual(bytes);
    return { id: 'attachment', filename: image.filename, mimeType: image.mimeType, sizeBytes: bytes.length, expiresAt: new Date() };
  });
  await expect(service.operatorFavoriteStickerAttachment(input)).resolves.toMatchObject({ id: 'attachment' });
  expect(store).toHaveBeenCalledOnce();
  expect(download).toHaveBeenCalledOnce();
});

it('shares a single pending download between simultaneous requests', async () => {
  const { service, download } = fixture();
  let finish!: (value: unknown) => void;
  download.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = service.operatorFavoriteStickerImage(input);
  const second = service.operatorFavoriteStickerImage(input);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(download).toHaveBeenCalledOnce();
  finish(image);
  const responses = await Promise.all([first, second]);
  expect(responses).toEqual([
    expect.objectContaining({ buffer: bytes }), expect.objectContaining({ buffer: bytes })
  ]);
  expect(responses.every(response => response.cacheHit === undefined)).toBe(true);
});

it('refuses incorrect bytes and leaves the next request free to download again', async () => {
  const { service, download } = fixture();
  download.mockResolvedValueOnce({ ...image, bodyBase64: Buffer.from('wrong image').toString('base64') });
  await expect(service.operatorFavoriteStickerImage(input)).rejects.toMatchObject({ statusCode: 502 });
  await expect(service.operatorFavoriteStickerImage(input)).resolves.toMatchObject({ buffer: bytes });
  expect(download).toHaveBeenCalledTimes(2);
});

it('refuses an image above the sticker size limit', async () => {
  const { service, download } = fixture();
  download.mockResolvedValueOnce({ ...image, bodyBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') });
  await expect(service.operatorFavoriteStickerImage(input)).rejects.toMatchObject({ statusCode: 413 });
});

it('keeps favourites scoped to their account and respects removal on a new listing', async () => {
  const { service, download, unfavorite } = fixture();
  await service.operatorFavoriteStickerImage(input);
  const other = { ...input, runtimeBindingId: 'bot-b' };
  await service.operatorFavoriteStickers(other);
  await expect(service.operatorFavoriteStickerImage(other)).rejects.toMatchObject({ statusCode: 404 });
  unfavorite();
  await service.operatorFavoriteStickers(input);
  await expect(service.operatorFavoriteStickerImage(input)).rejects.toMatchObject({ statusCode: 404 });
  expect(download).toHaveBeenCalledOnce();
});

async function withArchive(run: (rootDir: string) => Promise<void>) {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'favourite-stickers-'));
  try {
    await mkdir(path.join(rootDir, 'account'));
    await writeFile(path.join(rootDir, 'account', 'good.bin'), bytes);
    await writeFile(path.join(rootDir, 'account', 'damaged.bin'), 'damaged');
    await run(rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

it('serves a listed favourite from the archive without asking WhatsApp', () => withArchive(async rootDir => {
  const { service, download, findMedia } = fixture({ rootDir, storageKeys: ['account/missing.bin', 'account/damaged.bin', 'account/good.bin'] });
  await service.operatorFavoriteStickers(input);
  await expect(service.operatorFavoriteStickerImage(input)).resolves.toMatchObject({ buffer: bytes, mimeType: 'image/webp', cacheHit: true });
  expect(download).not.toHaveBeenCalled();
  expect(findMedia.mock.calls[0]?.[0].where).toMatchObject({ sha256: stickerId, redactedAt: null, storageKey: { not: null } });
}));

it('downloads from WhatsApp when no archived copy has the right content', () => withArchive(async rootDir => {
  const { service, download } = fixture({ rootDir, storageKeys: ['account/missing.bin', 'account/damaged.bin'] });
  await service.operatorFavoriteStickers(input);
  await expect(service.operatorFavoriteStickerImage(input)).resolves.toMatchObject({ buffer: bytes });
  expect(download).toHaveBeenCalledOnce();
}));

it('never serves an archived sticker that the account does not list as a favourite', () => withArchive(async rootDir => {
  const { service, findMedia, unfavorite } = fixture({ rootDir, storageKeys: ['account/good.bin'] });
  const other = { ...input, runtimeBindingId: 'bot-b' };
  await service.operatorFavoriteStickers(other);
  await expect(service.operatorFavoriteStickerImage(other)).rejects.toMatchObject({ statusCode: 404 });
  await service.operatorFavoriteStickers(input);
  unfavorite();
  await service.operatorFavoriteStickers(input);
  await expect(service.operatorFavoriteStickerImage(input)).rejects.toMatchObject({ statusCode: 404 });
  expect(findMedia).not.toHaveBeenCalled();
}));
