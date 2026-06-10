import { describe, expect, it } from 'vitest';
import {
  buildOwnerDecisionPollQuestion,
  formatOwnerOnboardingRequester
} from '../src/features/ownerManager/commands';
import { MockTransportAdapter, type NormalizedMessage } from '../src/wa/transportTypes';

describe('owner manager commands', () => {
  it('formats owner poll requester labels with the saved contact name first', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [
      { wid: '351912345678@c.us', displayName: 'Saved Contact' }
    ]);

    await expect(formatOwnerOnboardingRequester(messageFor('351912345678@c.us'), transport)).resolves.toBe(
      '"Saved Contact"(+351912345678)'
    );
  });

  it('falls back to the WhatsApp notify name when there is no saved contact name', async () => {
    const transport = new MockTransportAdapter();

    await expect(
      formatOwnerOnboardingRequester(messageFor('351912345678@c.us', { notifyName: 'Public Name' }), transport)
    ).resolves.toBe('"Public Name"(+351912345678)');
  });

  it('falls back to the phone number without a duplicate phone suffix', async () => {
    const transport = new MockTransportAdapter();

    await expect(formatOwnerOnboardingRequester(messageFor('351912345678@c.us'), transport)).resolves.toBe(
      '+351912345678'
    );
  });

  it('includes deterministic owner commands in the decision poll question', () => {
    expect(
      buildOwnerDecisionPollQuestion({
        requesterLabel: '"Saved Contact"(+351912345678)',
        requesterWid: '351912345678@c.us',
        sessionId: 'session-1'
      })
    ).toBe(
      [
        'New subowner authentication session started by "Saved Contact"(+351912345678) (wid=351912345678@c.us; session=session-1)',
        'If the poll choice is not detected, reply /om accept session-1, /om refuse session-1, or /om block session-1.'
      ].join('\n')
    );
  });
});

function messageFor(wid: string, rawData: { notifyName?: string } = {}): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: wid,
    authorWid: wid,
    senderWid: wid,
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/om new-owner',
    hasMedia: false,
    mentionedWids: [],
    context: 'private',
    raw: { _data: rawData }
  };
}
