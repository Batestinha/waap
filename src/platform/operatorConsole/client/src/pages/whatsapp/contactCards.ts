export const maxSharedContacts = 20;

export interface AddressBookContact {
  wid: string;
  chatId?: string;
  aliases?: string[];
  displayName?: string | null;
}

export interface ShareableContact {
  id: string;
  name: string;
  phone?: string;
}

export function contactPhone(value: string) {
  if (!/^\+?[\d ().-]+$/.test(value.trim())) return undefined;
  const digits = value.replace(/\D/g, '');
  return /^[1-9]\d{0,14}$/.test(digits) ? digits : undefined;
}

export function contactsForSharing(rows: AddressBookContact[]): ShareableContact[] {
  const contacts = new Map<string, ShareableContact>();
  for (const row of rows) {
    const phone = [row.wid, row.chatId, ...(row.aliases ?? [])]
      .map(address => address?.match(/^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/)?.[1])
      .find(digits => digits && contactPhone(digits));
    const id = phone ?? row.wid;
    const name = row.displayName?.trim();
    if (!contacts.has(id) || name && contacts.get(id)?.name === '+' + phone) {
      contacts.set(id, { id, name: name || (phone ? '+' + phone : id), ...(phone ? { phone } : {}) });
    }
  }
  return [...contacts.values()];
}

const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

export function searchShareableContacts(contacts: ShareableContact[], query: string) {
  const search = normalize(query);
  const number = /^[+\d ().-]+$/.test(search) ? search.replace(/\D/g, '') : '';
  return contacts.filter(contact => normalize(contact.name).includes(search) ||
    contact.id === search || Boolean(number && contact.phone?.includes(number)));
}

export function toggleSharedContact(selected: ShareableContact[], contact: ShareableContact) {
  if (selected.some(item => item.id === contact.id)) return selected.filter(item => item.id !== contact.id);
  if (!contact.phone || selected.length >= maxSharedContacts) return selected;
  return [...selected, contact];
}

export function contactVCard(contact: ShareableContact) {
  const phone = contact.phone && contactPhone(contact.phone);
  if (!phone) throw new Error('A contact card requires a phone number.');
  const name = contact.name.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[;,]/g, '\\$&');
  return ['BEGIN:VCARD', 'VERSION:3.0', 'N:;' + name + ';;;', 'FN:' + name,
    'TEL;TYPE=CELL;waid=' + phone + ':+' + phone, 'END:VCARD'].join('\r\n');
}
