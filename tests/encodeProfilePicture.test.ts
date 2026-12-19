import { describe, expect, it, vi } from 'vitest';
import { encodeProfilePicture, pictureFrame } from '../src/platform/operatorConsole/client/src/components/encodeProfilePicture';

describe('profile picture encoding', () => {
  const prefix = 'data:image/jpeg;base64,';
  const limit = prefix + 'A'.repeat(500_000);

  it('keeps the first JPEG that fits the account bridge, including its exact limit', () => {
    const toDataURL = vi.fn().mockReturnValueOnce(limit + 'AAAA').mockReturnValueOnce(limit);
    expect(encodeProfilePicture({ toDataURL })).toBe(limit);
    expect(toDataURL).toHaveBeenCalledTimes(2);
    expect(toDataURL.mock.calls[1]![1]).toBeLessThan(toDataURL.mock.calls[0]![1]);
  });

  it.each(['data:,', 'data:image/png;base64,AAAA', limit + 'AAAA'])('rejects unusable output %#', url => {
    const toDataURL = vi.fn(() => url);
    expect(() => encodeProfilePicture({ toDataURL })).toThrow();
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
