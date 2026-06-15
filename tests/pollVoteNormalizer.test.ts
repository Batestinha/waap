import { describe, expect, it } from 'vitest';
import { normalizePollVote } from '../src/platform/transport/pollVoteNormalizer';

describe('poll vote normalizer', () => {
  it('keeps runtime localId and option names from whatsapp-web.js votes', () => {
    const vote = normalizePollVote({
      parentMessage: { id: { _serialized: 'poll-msg@g.us_1' } },
      voter: { _serialized: 'owner@c.us' },
      selectedOptions: [{ localId: 2, name: '1) Accept' }],
      interractedAtTs: 1_717_000_000_000
    });

    expect(vote).toMatchObject({
      pollWaMsgId: 'poll-msg@g.us_1',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: '2', name: '1) Accept', number: 1 }],
      selectedOptionIds: ['2'],
      selectedOptionNames: ['1) Accept'],
      selectedOptionNumbers: [1]
    });
    expect(vote?.interactedAt?.toISOString()).toBe('2024-05-29T16:26:40.000Z');
  });

  it('supports d.ts-style id fields and parent message keys', () => {
    const vote = normalizePollVote({
      parentMsgKey: { _serialized: 'poll-msg@g.us_2' },
      senderUserJid: 'admin@c.us',
      selectedOptions: [{ id: 0, name: '3) Block' }],
      timestamp: 1_717_000_000
    });

    expect(vote).toMatchObject({
      pollWaMsgId: 'poll-msg@g.us_2',
      voterWid: 'admin@c.us',
      selectedOptionIds: ['0'],
      selectedOptionNames: ['3) Block'],
      selectedOptionNumbers: [3]
    });
  });

  it('uses zero-based local option IDs as option numbers when names are absent', () => {
    const vote = normalizePollVote({
      parentMsgKey: { _serialized: 'poll-msg@g.us_3' },
      voter: { _serialized: 'owner@c.us' },
      selectedOptions: [{ localId: 0 }],
      timestamp: 1_717_000_000
    });

    expect(vote).toMatchObject({
      pollWaMsgId: 'poll-msg@g.us_3',
      voterWid: 'owner@c.us',
      selectedOptionIds: ['0'],
      selectedOptionNumbers: [1]
    });
  });

  it('marks explicit self votes without using parent message fromMe as voter identity', () => {
    const selfVote = normalizePollVote({
      parentMessage: { id: { _serialized: 'poll-msg@g.us_4' }, fromMe: true },
      voter: { _serialized: 'owner@c.us', isMe: true },
      selectedOptions: [{ localId: 0 }]
    });
    const otherVote = normalizePollVote({
      parentMessage: { id: { _serialized: 'poll-msg@g.us_5' }, fromMe: true },
      voter: { _serialized: 'member@c.us' },
      selectedOptions: [{ localId: 0 }]
    });

    expect(selfVote).toMatchObject({ fromMe: true });
    expect(otherVote?.fromMe).toBeUndefined();
  });
});
