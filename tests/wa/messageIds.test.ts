import { describe, expect, it } from 'vitest';
import {
  equivalentWhatsAppMessageIds,
  isSerializedWhatsAppMessageId,
  normalizeWhatsAppMessageId,
  resolveWhatsAppGroupMessageActionCandidateIds,
  serializeWhatsAppMessageKey,
  whatsAppGroupMessageActionCandidateIds,
  whatsAppMessageIdAliases,
  whatsAppMessageIdLookup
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

  it('canonicalizes group participant device suffixes', () => {
    expect(serializeWhatsAppMessageKey({
      fromMe: true,
      remoteChatId: 'group@g.us',
      stanzaId: '3EB0GROUP',
      participantWid: 'member:25@lid'
    })).toBe('true_group@g.us_3EB0GROUP_member@lid');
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

  it('returns aliases for group poll ids with device-qualified participants', () => {
    expect(whatsAppMessageIdAliases('true_group@g.us_3EB0GROUP_member:25@lid')).toEqual([
      'true_group@g.us_3EB0GROUP_member:25@lid',
      'true_group@g.us_3EB0GROUP_member@lid',
      'true_group@g.us_3EB0GROUP'
    ]);
  });

  it('expands group message action ids through participant LID and phone aliases', () => {
    expect(whatsAppGroupMessageActionCandidateIds(
      'false_group@g.us_3EB0GROUP_351900000001@c.us',
      ['118000720031768@lid', '351900000001@s.whatsapp.net']
    )).toEqual([
      'false_group@g.us_3EB0GROUP_351900000001@c.us',
      'false_group@g.us_3EB0GROUP_118000720031768@lid',
      'false_group@g.us_3EB0GROUP'
    ]);
  });

  it('normalizes PN aliases to platform c.us ids for group message actions', () => {
    expect(whatsAppGroupMessageActionCandidateIds(
      'false_group@g.us_3EB0GROUP_118000720031768@lid',
      ['351900000001@s.whatsapp.net']
    )).toEqual([
      'false_group@g.us_3EB0GROUP_118000720031768@lid',
      'false_group@g.us_3EB0GROUP_351900000001@c.us',
      'false_group@g.us_3EB0GROUP'
    ]);
  });

  it('resolves group message action aliases with an injected participant alias resolver', async () => {
    await expect(resolveWhatsAppGroupMessageActionCandidateIds(
      'false_group@g.us_3EB0GROUP_351900000001@c.us',
      async (participantWid) => participantWid === '351900000001@c.us'
        ? ['118000720031768@lid', '351900000001@s.whatsapp.net']
        : []
    )).resolves.toEqual([
      'false_group@g.us_3EB0GROUP_351900000001@c.us',
      'false_group@g.us_3EB0GROUP_118000720031768@lid',
      'false_group@g.us_3EB0GROUP'
    ]);
  });

  it('treats device-qualified and bare group participants as equivalent ids', () => {
    expect(equivalentWhatsAppMessageIds(
      'true_group@g.us_3EB0GROUP_member:25@lid',
      'true_group@g.us_3EB0GROUP_member@lid'
    )).toBe(true);
  });

  it('builds a stanza lookup for group ids with changing participant device suffixes', () => {
    expect(whatsAppMessageIdLookup(
      'true_group@g.us_3EB0GROUP_member@lid'
    )).toEqual({
      ids: [
        'true_group@g.us_3EB0GROUP_member@lid',
        'true_group@g.us_3EB0GROUP'
      ],
      groupStanzaPrefix: 'true_group@g.us_3EB0GROUP_'
    });
  });
});
