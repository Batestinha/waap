import { describe, expect, it, vi } from 'vitest';
import { accountPictureLimit, compactPictureLimit, encodeProfilePicture, pictureFrame, preparePicture } from '../src/platform/operatorConsole/client/src/components/encodeProfilePicture';

describe('profile picture encoding', () => {
  const prefix = 'data:image/jpeg;base64,';
  it.each([accountPictureLimit, compactPictureLimit])('keeps the first JPEG within %i characters', max => {
    const limit = prefix + 'A'.repeat(max);
    const toDataURL = vi.fn().mockReturnValueOnce(limit + 'AAAA').mockReturnValueOnce(limit);
    expect(encodeProfilePicture({ toDataURL }, max)).toBe(limit);
    expect(toDataURL).toHaveBeenCalledTimes(2);
    expect(toDataURL.mock.calls[1]![1]).toBeLessThan(toDataURL.mock.calls[0]![1]);
  });

  it('resizes detailed group pictures and keeps the preview and payload in sync', () => {
    const source = { width: 640, toDataURL: () => prefix + 'A'.repeat(60_004) } as HTMLCanvasElement;
    const drawImage = vi.fn();
    const smaller = { getContext: () => ({ drawImage }), toDataURL: () => prefix + 'A'.repeat(60_000) };
    vi.stubGlobal('document', { createElement: () => smaller });
    try {
      const result = preparePicture(source, compactPictureLimit);
      expect(drawImage).toHaveBeenCalledWith(source, 0, 0, 480, 480);
      expect(result.url).toBe(prefix + result.base64);
      expect(JSON.stringify({ photo: result.base64 }).length).toBeLessThan(64 * 1024);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['data:,', 'data:image/png;base64,AAAA', prefix])('rejects unusable output %#', url => {
    const toDataURL = vi.fn(() => url);
    expect(() => encodeProfilePicture({ toDataURL }, accountPictureLimit)).toThrow();
  });
});

describe('circular profile picture framing', () => {
  it.each([[1000, 1500], [1000, 1000], [1800, 800]])('fits every corner of a %i by %i image', (width, height) => {
    const frame = pictureFrame({ width, height }, 640, 0, 50, 50);
    for (const x of [frame.left, frame.left + frame.width]) {
      for (const y of [frame.top, frame.top + frame.height]) {
        expect(Math.hypot(x - 320, y - 320)).toBeLessThan(320);
      }
    }
    expect(frame.width / frame.height).toBeCloseTo(width / height);
  });

  it('can fill the circle or move a padded image horizontally', () => {
    const portrait = { width: 640, height: 960 };
    expect(pictureFrame(portrait, 640, 50, 50, 50)).toEqual({ left: 0, top: -160, width: 640, height: 960 });
    expect(pictureFrame(portrait, 640, 0, 0, 50).left).toBe(0);
  });
});
