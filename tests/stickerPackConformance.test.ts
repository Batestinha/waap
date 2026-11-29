import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearStickerConformanceCache,
  conformStickerForPack,
  PACK_MAX_ANIMATED_BYTES,
  PACK_MAX_STILL_BYTES
} from '../src/platform/transport/stickerPackConformance';

function noise(width: number, height: number, seed: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  let x = seed;
  for (let i = 0; i < data.length; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    data[i] = i % 4 === 3 ? 255 : x & 0xff;
  }
  return data;
}

async function stillWebp(width: number, height: number, quality: number): Promise<Buffer> {
  return sharp(noise(width, height, 7), { raw: { width, height, channels: 4 } }).webp({ quality }).toBuffer();
}

async function animatedWebp(size: number, frames: number, quality: number): Promise<Buffer> {
  const images = await Promise.all(Array.from({ length: frames }, (_, index) =>
    sharp(noise(size, size, index + 1), { raw: { width: size, height: size, channels: 4 } }).png().toBuffer()));
  return sharp(images, { join: { animated: true } }).webp({ quality, delay: Array(frames).fill(80), loop: 0 }).toBuffer();
}

describe('sticker pack conformance', () => {
  beforeEach(() => clearStickerConformanceCache());

  it('passes compliant stickers through byte for byte', async () => {
    const input = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).webp().toBuffer();
    const result = await conformStickerForPack(input);
    expect(result).toMatchObject({ converted: false, withinLimit: true, animated: false });
    expect(result.buffer).toBe(input);
  });

  it('scales small stickers onto a transparent 512x512 canvas', async () => {
    const result = await conformStickerForPack(await stillWebp(240, 120, 80));
    const metadata = await sharp(result.buffer).metadata();
    expect([metadata.width, metadata.height, metadata.hasAlpha]).toEqual([512, 512, true]);
    expect(result).toMatchObject({ converted: true, withinLimit: true });
  });

  it('recompresses oversized still stickers under 100 KB', async () => {
    const input = await stillWebp(512, 512, 100);
    expect(input.length).toBeGreaterThan(PACK_MAX_STILL_BYTES);
    const result = await conformStickerForPack(input);
    expect(result.withinLimit).toBe(true);
    expect(result.buffer.length).toBeLessThanOrEqual(PACK_MAX_STILL_BYTES);
  }, 30_000);

  it('thins oversized animated stickers but keeps their duration', async () => {
    const input = await animatedWebp(512, 24, 95);
    expect(input.length).toBeGreaterThan(PACK_MAX_ANIMATED_BYTES);
    const result = await conformStickerForPack(input);
    expect(result).toMatchObject({ animated: true, converted: true, withinLimit: true });
    expect(result.buffer.length).toBeLessThanOrEqual(PACK_MAX_ANIMATED_BYTES);
    const before = await sharp(input, { animated: true }).metadata();
    const after = await sharp(result.buffer, { animated: true }).metadata();
    expect([after.width, after.pageHeight]).toEqual([512, 512]);
    expect(after.pages).toBeLessThanOrEqual(before.pages!);
    const total = (delays: number[] | undefined) => (delays ?? []).reduce((sum, delay) => sum + delay, 0);
    expect(total(after.delay)).toBe(total(before.delay));
  }, 120_000);

  it('converts each sticker once', async () => {
    const input = await stillWebp(240, 240, 80);
    const first = conformStickerForPack(input);
    expect(conformStickerForPack(input)).toBe(first);
    await first;
  });

  it('fits a landscape animation to a square and preserves its timing and loop count', async () => {
    const frames = await Promise.all(['red', 'green', 'blue'].map(background =>
      sharp({ create: { width: 160, height: 96, channels: 4, background } }).png().toBuffer()));
    const input = await sharp(frames, { join: { animated: true } }).webp({ delay: [60, 100, 140], loop: 3 }).toBuffer();
    const { buffer, withinLimit } = await conformStickerForPack(input);
    expect(withinLimit).toBe(true);
    expect(await sharp(buffer, { animated: true }).metadata()).toMatchObject({
      width: 512, pageHeight: 512, pages: 3, delay: [60, 100, 140], loop: 3
    });
  });
});
