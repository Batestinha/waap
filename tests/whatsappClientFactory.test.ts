import { describe, expect, it } from 'vitest';
import { normalizePairingPhoneNumber } from '../src/platform/transport/clientFactory';

describe('WhatsApp client factory', () => {
  it('accepts formatted international pairing phone numbers', () => {
    expect(normalizePairingPhoneNumber('+351 912 345 678')).toBe('351912345678');
    expect(normalizePairingPhoneNumber('+1 (202) 555-0108')).toBe('12025550108');
  });
});
