import { describe, expect, it, vi } from 'vitest';
import { encodeProfilePicture } from '../src/platform/operatorConsole/client/src/components/encodeProfilePicture';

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
