import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { ChatArchiveMediaStore } from '../chatArchive/chatArchiveMediaStore';
import { parsePluginInlineImage, type PluginInlineImage } from './pluginInlineImage';

const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_CACHE_BYTES = 32 * MAX_IMAGE_BYTES;
const MAX_IMAGES = 256;
const MEMBERSHIP_MS = 5 * 60 * 1000;

export const favoriteStickerId = z.string().regex(/^[a-f0-9]{64}$/);
const favoriteStickerPage = z.object({ items: z.array(z.object({ id: favoriteStickerId })) });
type StickerAccount = { runtimeBindingId: string; whatsAppAccountId: string; whatsAppSessionId: string };
type Membership = { scope: string; id: string; confirmedUntil: number };
type CachedImage = { membership: Membership; image: PluginInlineImage };
type FavoriteStickerImage = PluginInlineImage & { cacheHit?: true };
type Download = { membership: Membership; result: Promise<PluginInlineImage> };

function scopeOf(account: StickerAccount) {
  return JSON.stringify([account.whatsAppAccountId, account.whatsAppSessionId, account.runtimeBindingId]);
}

export class FavoriteStickerImages {
  private readonly images = new Map<string, CachedImage>();
  private readonly downloads = new Map<string, Download>();
  private readonly favourites = new Map<string, Map<string, number>>();
  private bytes = 0;

  observePage(account: StickerAccount, offset: number, page: unknown) {
    const ids = new Set(favoriteStickerPage.parse(page).items.map(item => item.id));
    const scope = scopeOf(account);
    const confirmedUntil = Date.now() + MEMBERSHIP_MS;
    const listed = offset === 0 ? new Map<string, number>() : this.favourites.get(scope) ?? new Map<string, number>();
    for (const id of ids) listed.set(id, confirmedUntil);
    this.favourites.set(scope, listed);
    for (const { membership } of [...this.images.values(), ...this.downloads.values()]) {
      if (membership.scope !== scope) continue;
      if (ids.has(membership.id)) membership.confirmedUntil = confirmedUntil;
      else if (offset === 0) membership.confirmedUntil = 0;
    }
  }

  /** `stored` reads WAAP's own copy by content hash, or null. WhatsApp is asked only when there is none. */
  async get(account: StickerAccount, id: string, stored: () => Promise<Buffer | null>, download: () => Promise<unknown>): Promise<FavoriteStickerImage> {
    const scope = scopeOf(account);
    const key = JSON.stringify([scope, id]);
    const cached = this.images.get(key);
    if (cached && cached.membership.confirmedUntil > Date.now()) {
      this.images.delete(key);
      this.images.set(key, cached);
      return { ...cached.image, cacheHit: true };
    }
    const pending = this.downloads.get(key);
    if (pending) return pending.result;

    // A stored copy is served only while the account's own list names the sticker as a favourite.
    if ((this.favourites.get(scope)?.get(id) ?? 0) > Date.now()) {
      const buffer = await stored().catch(() => null);
      if (buffer) return { buffer, mimeType: 'image/webp', sha256: id, filename: `${id}.webp`, cacheHit: true };
      const started = this.downloads.get(key);
      if (started) return started.result;
    }

    // The existing download action checks the account's live favourites before serving bytes.
    const membership = { scope, id, confirmedUntil: Date.now() + MEMBERSHIP_MS };
    const result = download().then(value => {
      const image = parsePluginInlineImage(value, MAX_IMAGE_BYTES);
      if (image.sha256 !== id || createHash('sha256').update(image.buffer).digest('hex') !== id) {
        throw Object.assign(new Error('Favourite sticker did not match its content hash.'), { statusCode: 502 });
      }
      this.keep(key, { membership, image });
      return image;
    }).finally(() => this.downloads.delete(key));
    this.downloads.set(key, { membership, result });
    return result;
  }

  private keep(key: string, entry: CachedImage) {
    const previous = this.images.get(key);
    if (previous) this.bytes -= previous.image.buffer.length;
    this.images.delete(key);
    this.images.set(key, entry);
    this.bytes += entry.image.buffer.length;
    for (const [oldest, { image }] of this.images) {
      if (this.images.size <= MAX_IMAGES && this.bytes <= MAX_CACHE_BYTES) break;
      this.images.delete(oldest);
      this.bytes -= image.buffer.length;
    }
  }
}

/** Finds the archive's copy of a sticker by its content hash. Any account's copy has the same bytes. */
export async function readArchivedSticker(db: Pick<PrismaClient, 'waMessageMedia'>, store: Pick<ChatArchiveMediaStore, 'read'>, id: string) {
  const rows = await db.waMessageMedia.findMany({
    where: {
      sha256: id, mimeType: 'image/webp', storageKey: { not: null }, redactedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
    },
    orderBy: { storedAt: 'desc' }, take: 3, select: { storageKey: true }
  });
  for (const { storageKey } of rows) {
    const buffer = storageKey ? await store.read(storageKey).catch(() => null) : null;
    if (buffer && buffer.length <= MAX_IMAGE_BYTES && createHash('sha256').update(buffer).digest('hex') === id) return buffer;
  }
  return null;
}
