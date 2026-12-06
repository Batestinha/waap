import { describe, expect, it } from 'vitest';
import { contactCardVcards } from '../src/platform/transport/contactCards';

describe('contact cards as WhatsApp shows them', () => {
  it('writes one vCard per contact, each number linked to its WhatsApp account', () => {
    const [card] = contactCardVcards([{ name: ' Ana, Lima ', phones: ['+351 912 345 678', '(351) 210-000-000'], organization: 'Crag; Club' }]);
    expect(card).toEqual({ displayName: 'Ana, Lima', vcard: [
      'BEGIN:VCARD', 'VERSION:3.0', 'N:;Ana\\, Lima;;;', 'FN:Ana\\, Lima', 'ORG:Crag\\; Club;',
      'TEL;type=CELL;type=VOICE;waid=351912345678:+351 912 345 678',
      'TEL;type=CELL;type=VOICE;waid=351210000000:+(351) 210-000-000',
      'END:VCARD'
    ].join('\n') });
  });

  it('keeps a name on one line, so it cannot add vCard properties', () => {
    const [card] = contactCardVcards([{ name: 'Ana\nTEL:+1 555 0100', phones: ['+351 912 345 678'] }]);
    expect(card!.vcard.split('\n').filter((line) => line.startsWith('TEL'))).toHaveLength(1);
    expect(card!.displayName).toBe('Ana TEL:+1 555 0100');
  });

  it('refuses no cards, too many, a missing name, too many numbers and anything that is not an international number', () => {
    const ok = { name: 'Ana', phones: ['+351 912 345 678'] };
    expect(() => contactCardVcards([])).toThrow('1-20 contact cards');
    expect(() => contactCardVcards(Array.from({ length: 21 }, () => ok))).toThrow('1-20 contact cards');
    expect(() => contactCardVcards([{ ...ok, name: '  ' }])).toThrow('needs a name');
    expect(() => contactCardVcards([{ ...ok, name: 'x'.repeat(101) }])).toThrow('needs a name');
    expect(() => contactCardVcards([{ ...ok, phones: [] }])).toThrow('1-5 phone numbers');
    expect(() => contactCardVcards([{ ...ok, phones: Array.from({ length: 6 }, () => '+351 912 345 678') }])).toThrow('1-5 phone numbers');
    for (const phone of ['call me', '+351', '+1234567890123456', '351-912-345-678 ext']) {
      expect(() => contactCardVcards([{ ...ok, phones: [phone] }])).toThrow('not an international number');
    }
  });
});
