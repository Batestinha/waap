import { describe, expect, it } from 'vitest';
import { contactPhone, contactsForSharing, contactVCard, searchShareableContacts, toggleSharedContact } from '../src/platform/operatorConsole/client/src/pages/whatsapp/contactCards';

describe('composer contact cards', () => {
  const contacts = contactsForSharing([
    { wid: '123@lid', chatId: '123@lid', aliases: ['351910000201@s.whatsapp.net'], displayName: 'João Saavedra' },
    { wid: '351910000201@s.whatsapp.net' },
    { wid: '351910000202@lid', displayName: 'Inês Dias' },
    { wid: '351910000203:1@s.whatsapp.net', displayName: 'Íris Rocha' },
  ]);

  it('searches names without accents or case, and matches formatted numbers', () => {
    expect(contacts).toHaveLength(3);
    expect(searchShareableContacts(contacts, 'JOAO').map(contact => contact.name)).toEqual(['João Saavedra']);
    expect(searchShareableContacts(contacts, '+351 910 000 203').map(contact => contact.name)).toEqual(['Íris Rocha']);
    expect(searchShareableContacts(contacts, '351910000202')).toEqual([]);
  });

  it('uses a persisted phone alias for a LID and prevents sharing a LID-only contact', () => {
    expect(contacts[0]?.phone).toBe('351910000201');
    expect(contacts[1]?.phone).toBeUndefined();
    expect(toggleSharedContact([], contacts[1]!)).toEqual([]);
    expect(contactPhone('351910000202@lid')).toBeUndefined();
    expect(() => contactVCard(contacts[1]!)).toThrow('phone number');
  });

  it('allows at most 20 contacts and can remove a selection at the limit', () => {
    const choices = Array.from({ length: 21 }, (_, index) => {
      const phone = String(351910000201 + index);
      return { id: phone, phone, name: String(index) };
    });
    const selected = choices.reduce(toggleSharedContact, []);
    expect(selected).toEqual(choices.slice(0, 20));
    expect(toggleSharedContact(toggleSharedContact(selected, choices[0]!), choices[20]!)).toEqual(choices.slice(1));
  });

  it('escapes vCard values, keeps the WhatsApp number in waid and prevents additional fields from a name', () => {
    const card = contactVCard({ id: 'm', name: 'Rita, Alves; Jr.\\norte\r\nTEL:123', phone: '+351 (910) 000-201' });
    expect(card.split('\r\n')).toEqual([
      'BEGIN:VCARD', 'VERSION:3.0', 'N:;Rita\\, Alves\\; Jr.\\\\norte\\nTEL:123;;;',
      'FN:Rita\\, Alves\\; Jr.\\\\norte\\nTEL:123', 'TEL;TYPE=CELL;waid=351910000201:+351910000201', 'END:VCARD',
    ]);
  });
});
