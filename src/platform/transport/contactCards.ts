import type { ContactCardInput } from './transportTypes';

export const MAX_CONTACT_CARDS = 20;
export const MAX_CONTACT_PHONES = 5;
const MAX_NAME_CHARACTERS = 100;

/** One card as the daemon sends it: its display name and a vCard 3.0 that WhatsApp links to each number's account. */
export interface ContactCardVcard {
  displayName: string;
  vcard: string;
}

/**
 * Writes the vCards WhatsApp shows as contact cards. Each number becomes a TEL line whose `waid` is its digits, so
 * WhatsApp offers "Message" for it. Names are single-line and vCard-escaped; a malformed card is refused.
 */
export function contactCardVcards(contacts: readonly ContactCardInput[]): ContactCardVcard[] {
  if (!contacts.length || contacts.length > MAX_CONTACT_CARDS) {
    throw new Error(`Send 1-${MAX_CONTACT_CARDS} contact cards.`);
  }
  return contacts.map((contact, index) => {
    const name = singleLine(contact.name);
    if (!name || [...name].length > MAX_NAME_CHARACTERS) throw new Error(`Contact card ${index + 1} needs a name of 1-${MAX_NAME_CHARACTERS} characters.`);
    if (!contact.phones.length || contact.phones.length > MAX_CONTACT_PHONES) {
      throw new Error(`Contact card ${index + 1} needs 1-${MAX_CONTACT_PHONES} phone numbers.`);
    }
    const phones = contact.phones.map((phone) => {
      const shown = singleLine(phone);
      const digits = shown.replace(/\D/g, '');
      if (!/^\+?[\d\s().-]+$/.test(shown) || digits.length < 7 || digits.length > 15) {
        throw new Error(`Contact card ${index + 1} has a phone number that is not an international number.`);
      }
      return `TEL;type=CELL;type=VOICE;waid=${digits}:${shown.startsWith('+') ? shown : `+${shown}`}`;
    });
    const organization = contact.organization ? singleLine(contact.organization) : '';
    const vcard = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `N:;${escapeVcard(name)};;;`,
      `FN:${escapeVcard(name)}`,
      ...(organization ? [`ORG:${escapeVcard(organization)};`] : []),
      ...phones,
      'END:VCARD'
    ].join('\n');
    return { displayName: name, vcard };
  });
}

function singleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function escapeVcard(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,');
}
