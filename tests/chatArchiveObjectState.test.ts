import { describe, expect, it, vi } from 'vitest';
import {
  eventResponseStateAt,
  liveLocationStateAt,
  pollStateAt,
  type ChatArchiveObjectStateEvent
} from '../src/platform/chatArchive/chatArchiveObjectState';
import { ChatArchiveService, type ChatArchiveSearchResult } from '../src/platform/chatArchive/chatArchiveService';
import { buildChatArchiveTranscript } from '../src/platform/chatArchive/chatArchiveTranscript';
import { buildChatArchiveObjectView } from '../src/platform/chatArchive/chatArchiveObjectView';
import type { NormalizedMessagePayload, PollVoteUpdate } from '../src/platform/transport/transportTypes';

describe('chat archive object state', () => {
  it('derives poll totals from each actor latest vote at the transcript cutoff', () => {
    const cutoff = new Date('2026-08-01T10:03:00.000Z');
    const events = [
      voteEvent('vote-a-1', 'alice@c.us', ['option-a'], '2026-08-01T10:00:00.000Z'),
      voteEvent('vote-b-1', 'bob@c.us', ['option-b'], '2026-08-01T10:01:00.000Z'),
      voteEvent('vote-a-2', 'alice@c.us', ['option-b'], '2026-08-01T10:02:00.000Z'),
      voteEvent('vote-b-clear', 'bob@c.us', [], '2026-08-01T10:03:00.000Z', true),
      voteEvent('vote-a-future', 'alice@c.us', ['option-a'], '2026-08-01T10:04:00.000Z')
    ];

    expect(pollStateAt(events, cutoff, [
      { id: 'option-a', name: 'Alpha', ordinal: 1 },
      { id: 'option-b', name: 'Beta', ordinal: 2 }
    ])).toMatchObject({
      totalVoters: 1,
      votes: [{ actorWid: 'alice@c.us', selectedOptions: [{ id: 'option-b' }] }],
      options: [
        { id: 'option-a', voteCount: 0, voterWids: [] },
        { id: 'option-b', voteCount: 1, voterWids: ['alice@c.us'] }
      ]
    });
  });

  it('keeps the poll snapshot on the original card and emits every vote change in the timeline', () => {
    const events = [
      voteEvent('vote-a-1', 'alice@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'),
      voteEvent('vote-a-2', 'alice@c.us', ['option-b'], '2026-08-01T10:02:00.000Z'),
      voteEvent('vote-a-clear', 'alice@c.us', [], '2026-08-01T10:03:00.000Z', true)
    ];
    const asOf = new Date('2026-08-01T10:03:00.000Z');
    const archived = pollMessage(events, pollStateAt(events, asOf, [
      { id: 'option-a', name: 'Alpha', ordinal: 1 },
      { id: 'option-b', name: 'Beta', ordinal: 2 }
    ]));

    const transcript = buildChatArchiveTranscript([archived]);

    expect(transcript.messages.map((message) => message.kind)).toEqual([
      'message',
      'object-state-event',
      'object-state-event',
      'object-state-event'
    ]);
    expect(transcript.messages[0]).toMatchObject({
      id: 'poll-1',
      pollState: { totalVoters: 0 }
    });
    expect(transcript.messages.slice(1).map((message) => message.text)).toEqual([
      'option-a',
      'option-b',
      'cleared vote'
    ]);
  });

  it('archives poll changes idempotently by their update-message id', async () => {
    const upsert = vi.fn(async () => ({ id: 'state-event-1' }));
    const tx = {
      waMessage: {
        findUnique: vi.fn(async () => ({
          id: 'poll-row-1',
          searchDocument: { expiresAt: null, redactedAt: null }
        }))
      },
      waObjectStateEvent: {
        findUnique: vi.fn(async () => null),
        upsert
      }
    };
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (operation) => operation(tx))
    } as never, 'account-1', { runtimeBindingId: 'binding-1' });
    const vote = {
      sourceWaMsgId: 'vote-update-1',
      pollWaMsgId: 'poll-1',
      pollChatId: 'group@g.us',
      voterWid: 'alice@c.us',
      selectedOptions: [{ id: 'option-a', name: 'Alpha', number: 1 }],
      selectedOptionIds: ['option-a'],
      selectedOptionNames: ['Alpha'],
      selectedOptionNumbers: [1],
      interactedAt: new Date('2026-08-01T10:01:00.000Z')
    } satisfies PollVoteUpdate & { sourceWaMsgId: string };

    await expect(service.archivePollVote(vote)).resolves.toEqual({
      archived: true,
      eventId: 'state-event-1',
      sourceWaMsgId: 'vote-update-1',
      targetWaMsgId: 'poll-1'
    });
    await expect(service.archivePollVote(vote)).resolves.toMatchObject({ archived: true });

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      where: {
        runtimeBindingId_sourceWaMsgId: {
          runtimeBindingId: 'binding-1',
          sourceWaMsgId: 'vote-update-1'
        }
      },
      create: expect.objectContaining({
        targetWaMsgId: 'poll-1',
        eventKind: 'POLL_VOTE',
        actorWid: 'alice@c.us',
        removed: false,
        payloadJson: {
          version: 1,
          kind: 'poll_vote',
          selectedOptions: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }]
        }
      })
    }));
  });

  it('does not let a partial replay overwrite a richer state observation', async () => {
    const upsert = vi.fn(async () => ({ id: 'state-event-1' }));
    const tx = {
      waMessage: {
        findUnique: vi.fn(async () => ({
          id: 'poll-row-1',
          searchDocument: { expiresAt: null, redactedAt: null }
        }))
      },
      waObjectStateEvent: {
        findUnique: vi.fn(async () => ({
          targetWaMsgId: 'poll-1',
          eventKind: 'POLL_VOTE',
          actorWid: 'alice@c.us',
          payloadJson: {
            version: 1,
            kind: 'poll_vote',
            selectedOptions: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }]
          },
          occurredAt: new Date('2026-08-01T10:01:00.000Z'),
          removed: false
        })),
        upsert
      }
    };
    const service = new ChatArchiveService({
      $transaction: vi.fn(async (operation) => operation(tx))
    } as never, 'account-1', { runtimeBindingId: 'binding-1' });

    await expect(service.archiveObjectStateEvent({
      sourceWaMsgId: 'vote-update-1',
      targetWaMsgId: 'poll-1',
      eventKind: 'POLL_VOTE',
      payload: { version: 1, kind: 'poll_vote', selectedOptions: [] },
      occurredAt: new Date('2026-08-01T10:02:00.000Z'),
      removed: true
    })).resolves.toMatchObject({ archived: true });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({
        actorWid: 'alice@c.us',
        payloadJson: {
          version: 1,
          kind: 'poll_vote',
          selectedOptions: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }]
        },
        occurredAt: new Date('2026-08-01T10:01:00.000Z'),
        removed: false
      })
    }));
  });

  it('keeps anonymous poll voter identities out of the reusable display projection', () => {
    const events = [
      {
        ...voteEvent('vote-a-1', 'alice@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'),
        actorIdentity: {
          displayName: 'Alice',
          wids: ['alice@c.us'],
          lids: [],
          aliases: ['alice@c.us']
        }
      }
    ];
    const state = pollStateAt(events, new Date('2026-08-01T10:02:00.000Z'), [
      { id: 'option-a', name: 'Alpha', ordinal: 1 }
    ]);
    const payload = {
      version: 1,
      kind: 'poll',
      poll: {
        question: 'Choose one',
        options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: true
      }
    } satisfies NormalizedMessagePayload;
    const objectView = buildChatArchiveObjectView({ messageType: 'poll', payload, pollState: state });
    const archived = {
      ...pollMessage(events, state),
      payload,
      objectView
    };

    expect(objectView).toMatchObject({
      kind: 'poll',
      options: [{ voteCount: 1, voters: [] }]
    });
    expect(buildChatArchiveTranscript([archived]).messages[1]).toMatchObject({
      author: { name: 'Anonymous voter' }
    });
  });

  it('derives current RSVP and live-location snapshots while retaining state history', () => {
    const asOf = new Date('2026-08-01T10:05:00.000Z');
    const eventResponses: ChatArchiveObjectStateEvent[] = [
      stateEvent('rsvp-a-1', 'EVENT_RESPONSE', 'alice@c.us', {
        version: 1,
        kind: 'event_response',
        response: 'going',
        guestCount: 2
      }, '2026-08-01T10:01:00.000Z'),
      stateEvent('rsvp-b-1', 'EVENT_RESPONSE', 'bob@c.us', {
        version: 1,
        kind: 'event_response',
        response: 'maybe'
      }, '2026-08-01T10:02:00.000Z'),
      stateEvent('rsvp-a-2', 'EVENT_RESPONSE', 'alice@c.us', {
        version: 1,
        kind: 'event_response',
        response: 'not_going'
      }, '2026-08-01T10:03:00.000Z')
    ];
    const rsvpState = eventResponseStateAt(eventResponses, asOf);
    expect(rsvpState).toMatchObject({
      going: 0,
      maybe: 1,
      notGoing: 1,
      extraGuests: 0,
      responses: [
        { actorWid: 'bob@c.us', response: 'maybe' },
        { actorWid: 'alice@c.us', response: 'not_going' }
      ]
    });
    expect(buildChatArchiveObjectView({
      messageType: 'event',
      payload: {
        version: 1,
        kind: 'event',
        event: {
          title: 'Community walk',
          cancelled: false,
          extraGuestsAllowed: true
        }
      },
      eventResponseState: rsvpState
    })).toMatchObject({
      kind: 'event',
      rsvp: { going: 0, maybe: 1, notGoing: 1, extraGuests: 0 }
    });

    const locations: ChatArchiveObjectStateEvent[] = [
      stateEvent('location-1', 'LIVE_LOCATION', 'alice@c.us', {
        version: 1,
        kind: 'live_location',
        location: { latitude: 38.7, longitude: -9.1, sequenceNumber: 1 }
      }, '2026-08-01T10:01:00.000Z'),
      stateEvent('location-2', 'LIVE_LOCATION', 'alice@c.us', {
        version: 1,
        kind: 'live_location',
        location: { latitude: 38.71, longitude: -9.11, sequenceNumber: 2 }
      }, '2026-08-01T10:02:00.000Z')
    ];
    const liveState = liveLocationStateAt(locations, asOf);
    expect(liveState).toMatchObject({
      sourceWaMsgId: 'location-2',
      location: { latitude: 38.71, longitude: -9.11, sequenceNumber: 2 }
    });
    expect(buildChatArchiveObjectView({
      messageType: 'live_location',
      payload: {
        version: 1,
        kind: 'location',
        location: { latitude: 38.7, longitude: -9.1, live: true, sequenceNumber: 0 }
      },
      ...(liveState ? { liveLocationState: liveState } : {})
    })).toMatchObject({
      kind: 'location',
      sequenceNumber: 2,
      location: { latitude: 38.71, longitude: -9.11 },
      updatedAt: '2026-08-01T10:02:00.000Z'
    });
  });
});

function voteEvent(
  sourceWaMsgId: string,
  actorWid: string,
  optionIds: string[],
  occurredAt: string,
  removed = false
): ChatArchiveObjectStateEvent {
  return {
    id: `row-${sourceWaMsgId}`,
    sourceWaMsgId,
    targetWaMsgId: 'poll-1',
    eventKind: 'POLL_VOTE',
    actorWid,
    payload: {
      version: 1,
      kind: 'poll_vote',
      selectedOptions: optionIds.map((id) => ({ id }))
    },
    occurredAt: new Date(occurredAt),
    removed
  };
}

function pollMessage(
  objectStateEvents: ChatArchiveObjectStateEvent[],
  pollState: NonNullable<ChatArchiveSearchResult['pollState']>
): ChatArchiveSearchResult {
  return {
    searchDocumentId: 'poll-search-1',
    waMessageId: 'poll-row-1',
    waMsgId: 'poll-1',
    chatId: 'group@g.us',
    authorWid: 'creator@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-01T10:00:00.000Z'),
    messageType: 'poll',
    bodyText: 'Choose one',
    payload: {
      version: 1,
      kind: 'poll',
      poll: {
        question: 'Choose one',
        options: [
          { id: 'option-a', name: 'Alpha', ordinal: 1 },
          { id: 'option-b', name: 'Beta', ordinal: 2 }
        ],
        selectableOptionsCount: 1,
        allowAddOption: false,
        hideParticipantName: false
      }
    },
    mentions: [],
    reactions: [],
    objectStateEvents,
    pollState,
    hasMedia: false
  };
}

function stateEvent(
  sourceWaMsgId: string,
  eventKind: ChatArchiveObjectStateEvent['eventKind'],
  actorWid: string,
  payload: ChatArchiveObjectStateEvent['payload'],
  occurredAt: string
): ChatArchiveObjectStateEvent {
  return {
    id: `row-${sourceWaMsgId}`,
    sourceWaMsgId,
    targetWaMsgId: 'target-1',
    eventKind,
    actorWid,
    payload,
    occurredAt: new Date(occurredAt),
    removed: false
  };
}
