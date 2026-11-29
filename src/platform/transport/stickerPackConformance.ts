import { createHash } from 'node:crypto';
import sharp from 'sharp';

/** WhatsApp's rules for stickers inside a sticker pack. */
export const PACK_STICKER_DIMENSION = 512;
export const PACK_MAX_STILL_BYTES = 100 * 1024;
export const PACK_MAX_ANIMATED_BYTES = 500 * 1024;

const STILL_QUALITIES = [85, 70, 55, 40, 25];
const ANIMATED_QUALITIES = [70, 50, 35];
/** Animated stickers keep at least this many frames when thinned. */
const MIN_ANIMATED_FRAMES = 4;
const CACHE_MAX_ENTRIES = 256;

export interface ConformedSticker {
  buffer: Buffer;
  animated: boolean;
  /** True when the sticker had to be resized, recompressed or thinned. */
  converted: boolean;
  /** False only if even the strongest reduction stayed above the size limit. */
  withinLimit: boolean;
}

const cache = new Map<string, Promise<ConformedSticker>>();

/**
 * Makes a WebP sticker meet WhatsApp's pack rules: a 512x512 canvas (scaled to
 * fit on a transparent background) and at most 100 KB still / 500 KB animated.
 * Still stickers are recompressed; animated stickers are recompressed and, if
 * still too large, thinned to every other frame with doubled delays so they
 * play at the same speed. Compliant stickers are returned byte for byte.
 * Results are cached by content hash, so each sticker is converted once.
 */
export function conformStickerForPack(input: Buffer): Promise<ConformedSticker> {
  const key = createHash('sha256').update(input).digest('hex');
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = conform(input).catch((error: unknown) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  return pending;
}

async function conform(input: Buffer): Promise<ConformedSticker> {
  const metadata = await sharp(input, { animated: true }).metadata();
  const pages = metadata.pages ?? 1;
  const animated = pages > 1;
  const width = metadata.width ?? 0;
  const height = metadata.pageHeight ?? metadata.height ?? 0;
  const limit = animated ? PACK_MAX_ANIMATED_BYTES : PACK_MAX_STILL_BYTES;
  if (width === PACK_STICKER_DIMENSION && height === PACK_STICKER_DIMENSION && input.length <= limit) {
    return { buffer: input, animated, converted: false, withinLimit: true };
  }
  const fit = { fit: 'contain' as const, background: { r: 0, g: 0, b: 0, alpha: 0 } };
  let smallest: Buffer | undefined;
  const consider = (output: Buffer) => {
    if (!smallest || output.length < smallest.length) smallest = output;
    return output.length <= limit;
  };

  if (!animated) {
    for (const quality of STILL_QUALITIES) {
      const output = await sharp(input).resize(PACK_STICKER_DIMENSION, PACK_STICKER_DIMENSION, fit)
        .webp({ quality, alphaQuality: Math.max(quality, 50), effort: 4 }).toBuffer();
      if (consider(output)) return { buffer: output, animated, converted: true, withinLimit: true };
    }
    return { buffer: smallest!, animated, converted: true, withinLimit: false };
  }

  // Let libvips decode and resize the entire animation in sequence. Opening
  // each page separately repeatedly decodes earlier WebP frames.
  const delays = metadata.delay?.length === pages ? metadata.delay : Array<number>(pages).fill(100);
  for (const quality of ANIMATED_QUALITIES) {
    const output = await sharp(input, { animated: true }).resize(PACK_STICKER_DIMENSION, PACK_STICKER_DIMENSION, fit)
      .webp({ quality, alphaQuality: Math.max(quality, 50), effort: 4, loop: metadata.loop ?? 0, delay: delays }).toBuffer();
    if (consider(output)) return { buffer: output, animated, converted: true, withinLimit: true };
  }

  // Only stickers still too large need individual frames for thinning.
  if (Math.ceil(pages / 2) < MIN_ANIMATED_FRAMES) {
    return { buffer: smallest!, animated, converted: true, withinLimit: false };
  }
  const frames: Buffer[] = [];
  const frameDelays: number[] = [];
  for (let page = 0; page < pages; page += 2) {
    frames.push(await sharp(input, { page, pages: 1 }).resize(PACK_STICKER_DIMENSION, PACK_STICKER_DIMENSION, fit).png().toBuffer());
    frameDelays.push((delays[page] ?? 100) + (delays[page + 1] ?? 0));
  }
  let keptFrames = frames;
  let keptDelays = frameDelays;
  for (;;) {
    for (const quality of ANIMATED_QUALITIES) {
      const output = await sharp(keptFrames, { join: { animated: true } })
        .webp({ quality, alphaQuality: Math.max(quality, 50), effort: 4, loop: metadata.loop ?? 0, delay: keptDelays })
        .toBuffer();
      if (consider(output)) return { buffer: output, animated, converted: true, withinLimit: true };
    }
    if (Math.ceil(keptFrames.length / 2) < MIN_ANIMATED_FRAMES) break;
    // Keep every other frame; each kept frame also covers the dropped one's time.
    const nextFrames: Buffer[] = [];
    const nextDelays: number[] = [];
    for (let index = 0; index < keptFrames.length; index += 2) {
      nextFrames.push(keptFrames[index]!);
      nextDelays.push((keptDelays[index] ?? 100) + (keptDelays[index + 1] ?? 0));
    }
    keptFrames = nextFrames;
    keptDelays = nextDelays;
  }
  return { buffer: smallest!, animated, converted: true, withinLimit: false };
}

/** Test hook. */
export function clearStickerConformanceCache(): void {
  cache.clear();
}
