import { describe, expect, it } from 'vitest';
import {
  comparePollVoteRevisions,
  mergePollVoteRevision,
  pollVoteOrderingNeedsReview
} from '../src/platform/transport/pollVoteOrdering';
import {
  IncompletePollVoteReadbackError,
  requirePollVotesThroughCutoff
} from '../src/platform/transport/pollVoteReadback';
import type { PollVoteEvent, PollVoteReadback } from '../src/platform/transport/transportTypes';

const INTERACTION = new Date('2026-08-27T22:59:58.123Z');

describe('canonical poll vote ordering', () => {
  it('uses first durable receipt before source id for same-interaction revisions', () => {
    const selected = vote('vote-z-selected', '2026-08-27T22:59:58.500Z', ['going']);
    const withdrawn = vote('vote-a-withdrawn', '2026-08-27T22:59:58.700Z', []);

    expect(comparePollVoteRevisions(withdrawn, selected)).toBeGreaterThan(0);
    expect(comparePollVoteRevisions(selected, withdrawn)).toBeLessThan(0);
  });

  it('identifies an unrecoverable legacy same-time tie without receipt evidence', () => {
    expect(pollVoteOrderingNeedsReview(
      { ...vote('vote-a', '2026-08-27T22:59:58.500Z', []), receivedAt: undefined },
      { ...vote('vote-b', '2026-08-27T22:59:58.700Z', ['going']), receivedAt: undefined }
    )).toBe(true);
  });

  it('accepts richer same-source replay without moving the source ordering position', () => {
    const sparse = vote('vote-same', '2026-08-27T22:59:58.500Z', []);
    const richer = {
      ...vote('vote-same', '2026-08-27T22:59:59.500Z', ['going']),
      interactedAt: new Date('2026-08-27T22:59:59.000Z')
    };

    expect(mergePollVoteRevision(sparse, richer)).toMatchObject({
      selectedOptionIds: ['going'],
      interactedAt: sparse.interactedAt,
      receivedAt: sparse.receivedAt
    });
    expect(mergePollVoteRevision(richer, sparse)).toBe(richer);
  });
});

describe('poll cutoff readback validation', () => {
  const cutoff = new Date('2026-08-27T23:00:00.000Z');

  it('accepts only complete matching coverage through the cutoff', () => {
    const readback = completeReadback([
      vote('vote-before-cutoff', '2026-08-27T22:59:59.000Z', [])
    ]);
    expect(requirePollVotesThroughCutoff({
      readback,
      expectedPollWaMsgId: 'poll-1',
      cutoff
    })).toEqual(readback.votes);
  });

  it.each([
    {
      name: 'lagging watermark',
      mutate: (readback: PollVoteReadback) => ({
        ...readback,
        completeThrough: new Date('2026-08-27T22:59:59.999Z')
      })
    },
    {
      name: 'post-cutoff revision',
      mutate: (readback: PollVoteReadback) => ({
        ...readback,
        votes: [
          { ...readback.votes[0]!, interactedAt: new Date('2026-08-27T23:00:00.001Z') }
        ]
      })
    },
    {
      name: 'post-cutoff first receipt',
      mutate: (readback: PollVoteReadback) => ({
        ...readback,
        votes: [
          { ...readback.votes[0]!, receivedAt: new Date('2026-08-27T23:00:00.001Z') }
        ]
      })
    },
    {
      name: 'different poll',
      mutate: (readback: PollVoteReadback) => ({ ...readback, pollWaMsgId: 'poll-2' })
    }
  ])('rejects $name', ({ mutate }) => {
    expect(() => requirePollVotesThroughCutoff({
      readback: mutate(completeReadback([vote('vote-1', '2026-08-27T22:59:59.000Z', ['going'])])),
      expectedPollWaMsgId: 'poll-1',
      cutoff
    })).toThrow(IncompletePollVoteReadbackError);
  });
});

function vote(sourceWaMsgId: string, receivedAt: string, selectedOptionIds: string[]): PollVoteEvent {
  return {
    sourceWaMsgId,
    pollWaMsgId: 'poll-1',
    pollChatId: 'group@g.us',
    voterWid: 'pedro@lid',
    selectedOptions: selectedOptionIds.map((id) => ({ id })),
    selectedOptionIds,
    selectedOptionNames: [],
    selectedOptionNumbers: [],
    interactedAt: INTERACTION,
    receivedAt: new Date(receivedAt)
  };
}

function completeReadback(votes: PollVoteEvent[]): PollVoteReadback {
  return {
    pollWaMsgId: 'poll-1',
    coverage: 'complete',
    source: 'whatsmeow',
    completeThrough: new Date('2026-08-27T23:00:01.000Z'),
    votes
  };
}
