import { describe, expect, it } from 'vitest';
import type { ChatArchiveObjectView } from '../src/platform/chatArchive/chatArchiveObjectView';
import {
  ASSISTANT_MESSAGE_CONTENT_MAX_CHARACTERS,
  assistantMessageContent,
  liveMessageContent
} from '../src/platform/nlAssistant/messageContent';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';
import { MemoryAssistantAmbientContextStore } from '../src/platform/nlAssistant/ambientContext';

function poll(hideParticipantName: boolean, options = 2): ChatArchiveObjectView {
  return {
    kind: 'poll',
    question: 'Saturday climb?',
    selectableOptionsCount: 1,
    allowAddOption: false,
    hideParticipantName,
    totalVoters: 3,
    asOf: '2026-12-06T10:00:00.000Z',
    options: Array.from({ length: options }, (_, index) => ({
      id: 'option-' + index,
      name: index === 0 ? 'Sintra' : 'Option ' + index,
      ordinal: index + 1,
      voteCount: index === 0 ? 2 : 1,
      voters: index === 0
        ? [{ wid: '351900000001@c.us', displayName: 'Ana' }, { wid: '351900000002@c.us', displayName: 'Rui' }]
        : [{ wid: '351900000003@c.us' }]
    }))
  };
}

function message(overrides: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    id: 'm1', chatId: '120363000000000001@g.us', authorWid: 'a@c.us', senderWid: 'a@c.us', fromMe: false,
    timestamp: new Date('2026-12-06T10:00:00Z'), type: 'chat', body: '', hasMedia: false, links: [], mentions: [],
    context: 'group', ...overrides
  } as NormalizedMessage;
}

describe('what a message shows, for the assistant', () => {
  it('gives a poll its options, votes and voters by name, without WhatsApp addresses', () => {
    const content = assistantMessageContent({ type: 'poll_creation', hasMedia: false, objectView: poll(false) });
    expect(content?.object).toEqual({
      kind: 'poll', question: 'Saturday climb?', multipleAnswers: false, totalVoters: 3,
      options: [{ option: 'Sintra', votes: 2, voters: ['Ana', 'Rui'] }, { option: 'Option 1', votes: 1, voters: ['someone'] }]
    });
    expect(JSON.stringify(content)).not.toMatch(/@c\.us/);
  });

  it('shows only counts for a poll that hides who voted', () => {
    const content = assistantMessageContent({ type: 'poll_creation', hasMedia: false, objectView: poll(true) });
    expect(content?.object).toMatchObject({ votersHidden: true });
    expect(JSON.stringify(content)).not.toContain('Ana');
  });

  it('describes an event card with its answers, and contacts without their raw vCard', () => {
    const event = assistantMessageContent({
      type: 'event', hasMedia: false,
      payload: { version: 1, kind: 'event', event: {
        title: 'Sintra climb', startsAt: '2026-12-12T09:00:00.000Z', cancelled: false, extraGuestsAllowed: true
      } },
      eventResponseState: { going: 4, notGoing: 1, maybe: 2, extraGuests: 1, asOf: new Date('2026-12-06T03:00:00.000Z'), responses: [] } as never
    });
    expect(event?.object).toMatchObject({ kind: 'event', title: 'Sintra climb', extraGuestsAllowed: true, rsvp: { going: 4, maybe: 2 } });
    const contacts = assistantMessageContent({
      type: 'vcard', hasMedia: false,
      payload: { version: 1, kind: 'contacts', contacts: [{ displayName: 'Gym desk', phones: ['+351 210 000 000'], vcard: 'BEGIN:VCARD…', selfContact: false }] }
    });
    expect(contacts?.object).toEqual({ kind: 'contacts', contacts: [{ displayName: 'Gym desk', phones: ['+351 210 000 000'], selfContact: false }] });
  });

  it('gives a form its questions, and a submitted form its answers under their questions, typed ones included', () => {
    const prompt = {
      kind: 'inline-form' as const, title: 'Form check C', body: 'Pick a tree', fields: [
        { id: 'tree', label: 'Favourite tree', multiple: false, customAnswer: true, choices: [{ id: 'oak', title: 'Oak' }, { id: 'pine', title: 'Pine' }] }
      ]
    };
    expect(assistantMessageContent({ type: 'form-offer', hasMedia: false, nativeContent: { kind: 'form-offer', prompt } as never })?.form).toEqual({
      kind: 'form', title: 'Form check C', body: 'Pick a tree',
      fields: [{ label: 'Favourite tree', multiple: false, ownAnswer: true, choices: ['Oak', 'Pine'] }]
    });
    const answered = (tree: string) => assistantMessageContent({
      type: 'form-response', hasMedia: false,
      nativeContent: { kind: 'form-response', form: 'form_message', prompt, answers: { tree } } as never
    })?.form;
    expect(answered('pine')).toEqual({ kind: 'form_answer', formTitle: 'Form check C', answers: [{ question: 'Favourite tree', answer: 'Pine' }] });
    expect(answered('Cork oak')).toMatchObject({ answers: [{ question: 'Favourite tree', answer: 'Cork oak' }] });
  });

  it('describes media it cannot see: kind, name, size and length, and whether the archive still holds it', () => {
    expect(liveMessageContent(message({
      type: 'ptt', hasMedia: true, media: { mimeType: 'audio/ogg; codecs=opus', durationSeconds: 12 }
    }))?.media).toEqual({ kind: 'voice_note', mimeType: 'audio/ogg; codecs=opus', durationSeconds: 12 });
    expect(assistantMessageContent({
      type: 'document', hasMedia: true,
      archivedMedia: [{ id: 'x', filename: 'topo.pdf', mimeType: 'application/pdf', sizeBytes: 2048, retentionClass: 'standard',
        storedAt: new Date(), hasBinary: false, availability: 'expired' }]
    })?.media).toEqual({ kind: 'document', mimeType: 'application/pdf', fileName: 'topo.pdf', sizeBytes: 2048, available: false });
    expect(liveMessageContent(message({ type: 'chat', body: 'hello' }))).toBeUndefined();
  });

  it('stays within its budget for a very large poll', () => {
    const content = assistantMessageContent({ type: 'poll_creation', hasMedia: false, objectView: poll(false, 12) }, 600);
    expect(JSON.stringify(content).length).toBeLessThanOrEqual(600);
    expect(JSON.stringify(assistantMessageContent({ type: 'poll_creation', hasMedia: false, objectView: poll(false, 12) })).length)
      .toBeLessThanOrEqual(ASSISTANT_MESSAGE_CONTENT_MAX_CHARACTERS);
  });

  it('keeps a poll posted in the group as an ambient line with its options, though it has no text', () => {
    const store = new MemoryAssistantAmbientContextStore();
    store.remember(message({ id: 'poll-1', type: 'poll_creation', payload: { version: 1, kind: 'poll', poll: {
      question: 'Saturday climb?', options: [{ id: 'a', name: 'Sintra', ordinal: 1 }, { id: 'b', name: 'Cascais', ordinal: 2 }],
      selectableOptionsCount: 1, allowAddOption: false, hideParticipantName: false } } }));
    const ambient = store.resolve({ scopeId: 's', message: message({ id: 'ask', body: '@bot which won?' }), maxMessages: 5, maxMessageCharacters: 300 });
    expect(ambient?.messages[0]).toMatchObject({ waMsgId: 'poll-1', content: { object: { kind: 'poll', question: 'Saturday climb?',
      options: [{ option: 'Sintra' }, { option: 'Cascais' }] } } });
    expect(ambient?.messages[0]?.content?.object).not.toHaveProperty('totalVoters');
  });
});
