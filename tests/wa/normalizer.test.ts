import { describe, expect, it } from 'vitest';
import { normalizeWhatsappWebMessage } from '../../src/platform/transport/whatsappWebNormalizer';

describe('normalizeWhatsappWebMessage', () => {
  it('preserves existing core message fields', () => {
    const message = normalizeWhatsappWebMessage({
      id: { _serialized: 'msg-1' },
      from: 'group@g.us',
      author: 'user@c.us',
      timestamp: 1_700_000_000,
      type: 'chat',
      body: 'hello',
      hasMedia: false,
      mentionedIds: ['other@c.us']
    });

    expect(message).toMatchObject({
      id: 'false_group@g.us_msg-1_user@c.us',
      chatId: 'group@g.us',
      authorWid: 'user@c.us',
      senderWid: 'user@c.us',
      body: 'hello',
      context: 'group',
      hasMedia: false,
      mentions: [{ wid: 'other@c.us', token: '@other' }],
      links: []
    });
  });

  it('synthesizes serialized group message ids from WhatsApp key parts', () => {
    const message = normalizeWhatsappWebMessage({
      id: {
        id: 'ACD8DD3DC36FEBC7D5D989D260083F40',
        fromMe: false,
        remote: { _serialized: '120363425587996803@g.us' },
        participant: { _serialized: '118000720031768@lid' }
      },
      from: '120363425587996803@g.us',
      author: '118000720031768@lid',
      body: '@219606660714619 tudo ok?',
      _data: {
        quotedStanzaID: '3EB0CA2AFE00A035A3411F',
        quotedParticipant: { _serialized: '219606660714619@lid' }
      }
    });

    expect(message.id).toBe('false_120363425587996803@g.us_ACD8DD3DC36FEBC7D5D989D260083F40_118000720031768@lid');
    expect(message.replyTo?.messageId).toBe('false_120363425587996803@g.us_3EB0CA2AFE00A035A3411F_219606660714619@lid');
  });

  it('normalizes object-shaped from and to WIDs from fetched Web models', () => {
    const message = normalizeWhatsappWebMessage({
      id: {
        id: 'RECENT',
        fromMe: false,
        remote: { _serialized: '93467279667268@lid' }
      },
      from: { user: '93467279667268', server: 'lid' },
      to: { _serialized: '351920121402@c.us' },
      body: 'hello'
    }, {
      currentBotWid: '351920121402@c.us'
    });

    expect(message).toMatchObject({
      id: 'false_93467279667268@lid_RECENT',
      chatId: '93467279667268@lid',
      authorWid: '93467279667268@lid',
      senderWid: '93467279667268@lid',
      context: 'private',
      body: 'hello'
    });
  });

  it('normalizes object-shaped mentioned IDs from fetched history', () => {
    const message = normalizeWhatsappWebMessage({
      id: { _serialized: 'msg-with-mentions' },
      from: 'group@g.us',
      author: 'user@c.us',
      body: '@alice @bob',
      mentionedIds: [
        { _serialized: 'alice@c.us' },
        { user: 'bob', server: 'lid' },
        { id: 'carol@c.us' },
        { user: 'bob', server: 'lid' },
        { malformed: true }
      ]
    });

    expect(message.mentions.map((mention) => mention.wid)).toEqual(['alice@c.us', 'bob@lid', 'carol@c.us']);
  });

  it('extracts links and lowercases hostnames', () => {
    const message = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      body: 'Read https://Example.COM/path?a=1 and www.OpenAI.com/docs.'
    });

    expect(message.links).toEqual([
      {
        raw: 'https://Example.COM/path?a=1',
        url: 'https://example.com/path?a=1',
        hostname: 'example.com'
      },
      {
        raw: 'www.OpenAI.com/docs',
        url: 'https://www.openai.com/docs',
        hostname: 'www.openai.com'
      }
    ]);
  });

  it('sets forwarded and media metadata when available', () => {
    const message = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      body: '',
      hasMedia: true,
      forwardingScore: 2,
      _data: {
        mimetype: 'image/png'
      }
    });

    expect(message.isForwarded).toBe(true);
    expect(message.mediaMimeType).toBe('image/png');
  });

  it('keeps structured non-text data in the payload without flattening it into text', () => {
    const location = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'location',
      location: {
        latitude: 38.7223,
        longitude: -9.1393,
        name: 'Cafe Central'
      }
    });

    expect(location.body).toBe('');
    expect(location.payload).toMatchObject({
      version: 1,
      kind: 'location',
      location: {
        latitude: 38.7223,
        longitude: -9.1393,
        name: 'Cafe Central',
        live: false
      }
    });
  });

  it('does not invent a canonical payload for an empty Web location shell', () => {
    const message = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'location'
    });

    expect(message.payload).toBeUndefined();
  });

  it('normalizes polls into the canonical versioned payload', () => {
    const message = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'poll_creation',
      pollName: 'Dinner?',
      pollOptions: [{ name: '1) Yes' }, { name: '2) No' }],
      pollSelectableOptionsCount: 1,
      pollEndTime: 1_775_150_000,
      pollType: 'QUIZ',
      pollAllowAddOption: true,
      pollHideParticipantName: true
    });

    expect(message.payload).toEqual({
      version: 1,
      kind: 'poll',
      poll: {
        question: 'Dinner?',
        options: [
          expect.objectContaining({ name: '1) Yes', ordinal: 1, id: expect.stringMatching(/^[a-f0-9]{64}$/) }),
          expect.objectContaining({ name: '2) No', ordinal: 2, id: expect.stringMatching(/^[a-f0-9]{64}$/) })
        ],
        selectableOptionsCount: 1,
        endsAt: new Date(1_775_150_000_000).toISOString(),
        pollType: 'quiz',
        allowAddOption: true,
        hideParticipantName: true
      }
    });
  });

  it('normalizes events, contacts, and interactive responses into the same canonical contract', () => {
    const event = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'scheduled_event_creation',
      eventName: 'Morning walk',
      eventDescription: 'Meet by the river',
      eventStartTime: 1_775_150_000,
      eventLocation: { degreesLatitude: 38.7223, degreesLongitude: -9.1393, name: 'Riverside' },
      eventJoinLink: 'https://example.test/join',
      isEventCanceled: false,
      eventExtraGuestsAllowed: true,
      eventReminderOffsetSeconds: 900
    });
    expect(event.payload).toEqual({
      version: 1,
      kind: 'event',
      event: {
        title: 'Morning walk',
        description: 'Meet by the river',
        startsAt: new Date(1_775_150_000_000).toISOString(),
        location: { latitude: 38.7223, longitude: -9.1393, name: 'Riverside' },
        joinLink: 'https://example.test/join',
        cancelled: false,
        extraGuestsAllowed: true,
        reminderOffsetSeconds: 900
      }
    });

    const vcard = 'BEGIN:VCARD\nFN:Alice Example\nTEL:+351900000001\nEND:VCARD';
    const contacts = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'vcard',
      body: vcard,
      vCards: [vcard],
      _data: { isSelfContact: true }
    });
    expect(contacts.payload).toEqual({
      version: 1,
      kind: 'contacts',
      contacts: [{
        displayName: 'Alice Example',
        phones: ['+351900000001'],
        vcard,
        selfContact: true
      }]
    });
    expect(contacts.body).toBe('Alice Example');

    const unnamedContact = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'vcard',
      body: vcard,
      vCards: ['BEGIN:VCARD\nTEL:+351900000001\nEND:VCARD']
    });
    expect(unnamedContact.body).toBe('');
    expect(unnamedContact.payload).toMatchObject({ kind: 'contacts' });

    const response = normalizeWhatsappWebMessage({
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'template_button_reply',
      body: 'Confirm',
      selectedId: 'confirm',
      selectedIndex: 2
    });
    expect(response.payload).toEqual({
      version: 1,
      kind: 'interactive_response',
      response: {
        controlType: 'template',
        selectedId: 'confirm',
        selectedLabel: 'Confirm',
        selectedIndex: 2
      }
    });
  });

  it('preserves native history provenance on imported messages', () => {
    const message = normalizeWhatsappWebMessage({
      id: { _serialized: 'history-msg-1' },
      from: 'group@g.us',
      author: 'user@c.us',
      type: 'chat',
      body: 'imported history',
      isMdHistoryMsg: true,
      groupHistoryIndividualMessageInfo: {
        bundleMessageKey: { _serialized: 'bundle-msg-1' },
        bundleSender: { _serialized: 'sender@c.us' },
        isEditedAfterReceivedAsHistory: false
      }
    });

    expect(message).toMatchObject({
      isHistoryMessage: true,
      historyBundleMessageId: 'bundle-msg-1',
      historyBundleSenderWid: 'sender@c.us',
      isEditedAfterReceivedAsHistory: false
    });
    expect(message.payload).toBeUndefined();
  });
});
