import { describe, expect, it } from 'vitest';
import {
  isSerializedWhatsAppMessageId,
  normalizeWhatsAppMessageId,
  serializeWhatsAppMessageKey
} from '../../src/platform/transport/messageIds';

describe('WhatsApp message ids', () => {
  it('serializes private keys without participant suffixes', () => {
    expect(serializeWhatsAppMessageKey({
      fromMe: false,
      remoteChatId: 'user@c.us',
      stanzaId: '3EB0PRIVATE',
      participantWid: 'user@c.us'
    })).toBe('false_user@c.us_3EB0PRIVATE');
  });

  it('serializes group keys with participant suffixes when available', () => {
    expect(serializeWhatsAppMessageKey({
      fromMe: false,
      remoteChatId: 'group@g.us',
      stanzaId: '3EB0GROUP',
      participantWid: 'member@lid'
    })).toBe('false_group@g.us_3EB0GROUP_member@lid');
  });

  it('normalizes WhatsApp key objects to serialized ids', () => {
    expect(normalizeWhatsAppMessageId({
      id: {
        id: '3EB0GROUP',
        fromMe: false,
        remote: { _serialized: 'group@g.us' },
        participant: { _serialized: 'member@lid' }
      }
    })).toBe('false_group@g.us_3EB0GROUP_member@lid');
  });

  it('recognizes serialized ids and rejects short stanza ids', () => {
    expect(isSerializedWhatsAppMessageId('true_user@c.us_3EB0PRIVATE')).toBe(true);
    expect(isSerializedWhatsAppMessageId('3EB0PRIVATE')).toBe(false);
  });
});
