import { describe, expect, it } from 'vitest';
import { normalizePollVote, normalizePollVoteEvent } from '../src/platform/transport/pollVoteNormalizer';

describe('poll vote normalizer', () => {
  it('keeps runtime localId and option names from whatsapp-web.js votes', () => {
    const pollWaMsgId = 'false_group@g.us_poll-msg-1_owner@c.us';
    const vote = normalizePollVote({
      parentMessage: { id: { _serialized: pollWaMsgId } },
      voter: { _serialized: 'owner@c.us' },
      selectedOptions: [{ localId: 2, name: '1) Accept' }],
      interractedAtTs: 1_717_000_000_000,
      receivedAt: 1_717_000_000_250
    });

    expect(vote).toMatchObject({
      pollWaMsgId,
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: '2', name: '1) Accept', number: 1 }],
      selectedOptionIds: ['2'],
      selectedOptionNames: ['1) Accept'],
      selectedOptionNumbers: [1]
    });
    expect(vote?.interactedAt?.toISOString()).toBe('2024-05-29T16:26:40.000Z');
    expect(vote?.receivedAt?.toISOString()).toBe('2024-05-29T16:26:40.250Z');
  });

  it('supports d.ts-style id fields and parent message keys', () => {
    const pollWaMsgId = 'false_group@g.us_poll-msg-2_admin@c.us';
    const vote = normalizePollVote({
      parentMsgKey: { _serialized: pollWaMsgId },
      senderUserJid: 'admin@c.us',
      selectedOptions: [{ id: 0, name: '3) Block' }],
      timestamp: 1_717_000_000
    });

    expect(vote).toMatchObject({
      pollWaMsgId,
      voterWid: 'admin@c.us',
      selectedOptionIds: ['0'],
      selectedOptionNames: ['3) Block'],
      selectedOptionNumbers: [3]
    });
  });

  it('uses zero-based local option IDs as option numbers when names are absent', () => {
    const pollWaMsgId = 'false_group@g.us_poll-msg-3_owner@c.us';
    const vote = normalizePollVote({
      parentMsgKey: { _serialized: pollWaMsgId },
      voter: { _serialized: 'owner@c.us' },
      selectedOptions: [{ localId: 0 }],
      timestamp: 1_717_000_000
    });

    expect(vote).toMatchObject({
      pollWaMsgId,
      voterWid: 'owner@c.us',
      selectedOptionIds: ['0'],
      selectedOptionNumbers: [1]
    });
  });

  it('marks explicit self votes without using parent message fromMe as voter identity', () => {
    const selfVote = normalizePollVote({
      parentMessage: { id: { _serialized: 'true_owner@c.us_poll-msg-4' }, fromMe: true },
      voter: { _serialized: 'owner@c.us', isMe: true },
      selectedOptions: [{ localId: 0 }]
    });
    const otherVote = normalizePollVote({
      parentMessage: { id: { _serialized: 'true_owner@c.us_poll-msg-5' }, fromMe: true },
      voter: { _serialized: 'member@c.us' },
      selectedOptions: [{ localId: 0 }]
    });

    expect(selfVote).toMatchObject({ fromMe: true });
    expect(otherVote?.fromMe).toBeUndefined();
  });

  it('uses an exposed WhatsApp poll update key as the chronological event source', () => {
    const vote = normalizePollVoteEvent({
      msgKey: {
        fromMe: false,
        remote: 'group@g.us',
        id: 'vote-update-1',
        participant: 'member@c.us'
      },
      parentMsgKey: { _serialized: 'true_group@g.us_poll-msg-6_owner@c.us' },
      senderUserJid: 'member@c.us',
      selectedOptions: [{ id: 0, name: '1) Accept' }],
      timestamp: 1_717_000_000
    });

    expect(vote).toMatchObject({
      sourceWaMsgId: 'false_group@g.us_vote-update-1_member@c.us',
      pollWaMsgId: 'true_group@g.us_poll-msg-6_owner@c.us',
      voterWid: 'member@c.us'
    });
  });

  it('keeps source-less current vote snapshots but does not manufacture a historical event', () => {
    const rawVote = {
      parentMsgKey: { _serialized: 'true_group@g.us_poll-msg-7_owner@c.us' },
      senderUserJid: 'member@c.us',
      selectedOptions: [{ id: 0, name: '1) Accept' }],
      timestamp: 1_717_000_000
    };

    expect(normalizePollVote(rawVote)).toMatchObject({
      pollWaMsgId: 'true_group@g.us_poll-msg-7_owner@c.us',
      voterWid: 'member@c.us'
    });
    expect(normalizePollVote(rawVote)?.sourceWaMsgId).toBeUndefined();
    expect(normalizePollVoteEvent(rawVote)).toBeNull();
  });
});
