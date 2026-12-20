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
import type {
  NormalizedMessagePayload,
  ObjectStateUpdate,
  PollVoteUpdate
} from '../src/platform/transport/transportTypes';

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

  it('uses receipt order for same-interaction select and withdrawal revisions', () => {
    const selected = {
      ...voteEvent('vote-z-selected', 'pedro@lid', ['option-a'], '2026-08-27T22:59:58.123Z'),
      receivedAt: new Date('2026-08-27T22:59:58.500Z')
    };
    const withdrawn = {
      ...voteEvent('vote-a-withdrawn', 'pedro@lid', [], '2026-08-27T22:59:58.123Z', true),
      receivedAt: new Date('2026-08-27T22:59:58.700Z')
    };

    expect(pollStateAt(
      [withdrawn, selected],
      new Date('2026-08-27T23:00:00.000Z')
    )).toMatchObject({ totalVoters: 0, votes: [] });
  });

  it('excludes a pre-cutoff interaction first received after the archive cutoff', () => {
    const cutoff = new Date('2026-08-27T23:00:00.000Z');
    const before = {
      ...voteEvent('vote-before', 'pedro@lid', ['option-a'], '2026-08-27T22:59:58.000Z'),
      receivedAt: new Date('2026-08-27T22:59:58.500Z')
    };
    const deliveredLate = {
      ...voteEvent('vote-delivered-late', 'pedro@lid', [], '2026-08-27T22:59:59.000Z', true),
      receivedAt: new Date('2026-08-27T23:00:00.500Z')
    };

    expect(pollStateAt([before, deliveredLate], cutoff)).toMatchObject({
      totalVoters: 1,
      votes: [expect.objectContaining({ sourceWaMsgId: 'vote-before' })]
    });
  });

  it('counts PN and LID observations for one identity as a single current vote', () => {
    const identity = {
      identityId: 'identity-alice',
      displayName: 'Alice',
      wids: ['351900000000@c.us'],
      lids: ['123456789@lid'],
      aliases: ['351900000000@c.us', '123456789@lid']
    };
    const events = [
      { ...voteEvent('vote-pn', '351900000000@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'), actorIdentity: identity },
      { ...voteEvent('vote-lid', '123456789@lid', ['option-b'], '2026-08-01T10:02:00.000Z'), actorIdentity: identity }
    ];

    expect(pollStateAt(events, new Date('2026-08-01T10:03:00.000Z'))).toMatchObject({
      totalVoters: 1,
      votes: [{ actorWid: '123456789@lid', selectedOptions: [{ id: 'option-b' }] }]
    });
  });

  it('matches replayed vote hashes to migrated options by name or ordinal', () => {
    const event = {
      ...voteEvent('vote-replayed', 'alice@c.us', ['sha256-option-id'], '2026-08-01T10:01:00.000Z'),
      payload: {
        version: 1 as const,
        kind: 'poll_vote' as const,
        selectedOptions: [{ id: 'sha256-option-id', name: 'Alpha', ordinal: 1 }]
      }
    };

    expect(pollStateAt([event], new Date('2026-08-01T10:02:00.000Z'), [
      { id: 'legacy:0', name: 'Alpha', ordinal: 1 }
    ])).toMatchObject({
      options: [{ id: 'legacy:0', name: 'Alpha', ordinal: 1, voteCount: 1 }]
    });
  });

  it('renders dynamically added poll options retained only in vote state', () => {
    const event = {
      ...voteEvent('vote-added', 'alice@c.us', ['added-id'], '2026-08-01T10:01:00.000Z'),
      payload: {
        version: 1 as const,
        kind: 'poll_vote' as const,
        selectedOptions: [{ id: 'added-id', name: 'Added by member', ordinal: 2 }]
      }
    };
    const state = pollStateAt([event], new Date('2026-08-01T10:02:00.000Z'), [
      { id: 'option-a', name: 'Alpha', ordinal: 1 }
    ]);

    expect(buildChatArchiveObjectView({
      messageType: 'poll',
      payload: {
        version: 1,
        kind: 'poll',
        poll: {
          question: 'Add one',
          options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
          selectableOptionsCount: 1,
          allowAddOption: true,
          hideParticipantName: false
        }
      },
      pollState: state
    })).toMatchObject({
      options: [
        { id: 'option-a', voteCount: 0 },
        { id: 'added-id', name: 'Added by member', voteCount: 1 }
      ]
    });
  });

  it('uses the chronologically latest live-location update even when its sequence is absent', () => {
    const older = stateEvent(
      'live-older',
      'LIVE_LOCATION',
      'alice@c.us',
      {
        version: 1,
        kind: 'live_location',
        location: { latitude: 38.7, longitude: -9.1, sequenceNumber: 10 }
      },
      '2026-08-01T10:01:00.000Z'
    );
    const final = stateEvent(
      'live-final',
      'LIVE_LOCATION',
      'alice@c.us',
      {
        version: 1,
        kind: 'live_location',
        location: { latitude: 38.8, longitude: -9.2 }
      },
      '2026-08-01T10:02:00.000Z'
    );

    expect(liveLocationStateAt([older, final], new Date('2026-08-01T10:03:00.000Z'))).toMatchObject({
      sourceWaMsgId: 'live-final',
      location: { latitude: 38.8, longitude: -9.2 }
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
      ''
    ]);
    expect(transcript.messages.slice(1).map((message) => message.objectStateEvent?.pollTransition)).toEqual([
      'voted',
      'changed',
      'cleared'
    ]);
  });

  it('coalesces rapid poll switches into the final settled transition', () => {
    const events = [
      voteEvent('vote-first-a', 'alice@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'),
      voteEvent('vote-first-b', 'alice@c.us', ['option-b'], '2026-08-01T10:01:10.000Z'),
      voteEvent('vote-first-final', 'alice@c.us', ['option-a'], '2026-08-01T10:01:20.000Z'),
      voteEvent('vote-return-b', 'alice@c.us', ['option-b'], '2026-08-01T10:02:00.000Z'),
      voteEvent('vote-return-clear', 'alice@c.us', [], '2026-08-01T10:02:10.000Z', true),
      voteEvent('vote-return-a', 'alice@c.us', ['option-a'], '2026-08-01T10:02:20.000Z'),
      voteEvent('vote-change-b', 'alice@c.us', ['option-b'], '2026-08-01T10:03:00.000Z'),
      voteEvent('vote-replace-clear', 'alice@c.us', [], '2026-08-01T10:04:00.000Z', true),
      voteEvent('vote-replace-a', 'alice@c.us', ['option-a'], '2026-08-01T10:04:10.000Z'),
      voteEvent('vote-standalone-clear', 'alice@c.us', [], '2026-08-01T10:05:00.000Z', true)
    ];
    const archived = pollMessage(
      events,
      pollStateAt(events, new Date('2026-08-01T10:05:01.000Z'))
    );

    const transcript = buildChatArchiveTranscript([archived]);
    const renderedEvents = transcript.messages
      .filter((message) => message.kind === 'object-state-event');

    expect(archived.objectStateEvents).toHaveLength(10);
    expect(renderedEvents.map((message) => message.id)).toEqual([
      'vote-first-final',
      'vote-change-b',
      'vote-replace-a',
      'vote-standalone-clear'
    ]);
    expect(renderedEvents.map((message) => ({
      text: message.text,
      transition: message.objectStateEvent?.pollTransition
    }))).toEqual([
      { text: 'option-a', transition: 'voted' },
      { text: 'option-b', transition: 'changed' },
      { text: 'option-a', transition: 'changed' },
      { text: '', transition: 'cleared' }
    ]);
  });

  it('settles poll bursts only from revisions visible at the transcript cutoff', () => {
    const events = [
      voteEvent('vote-visible', 'alice@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'),
      voteEvent('vote-after-cutoff', 'alice@c.us', ['option-b'], '2026-08-01T10:01:20.000Z')
    ];
    const archived = pollMessage(
      events,
      pollStateAt(events, new Date('2026-08-01T10:02:00.000Z'))
    );

    expect(buildChatArchiveTranscript([archived], {
      until: new Date('2026-08-01T10:01:15.000Z')
    }).messages.map((message) => message.id)).toEqual([
      'poll-1',
      'vote-visible'
    ]);
    expect(buildChatArchiveTranscript([archived]).messages.map((message) => message.id)).toEqual([
      'poll-1',
      'vote-after-cutoff'
    ]);
  });

  it('applies transcript windows to reaction-like state events without requiring the original poll in range', () => {
    const events = [
      voteEvent('vote-before', 'alice@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'),
      voteEvent('vote-inside', 'alice@c.us', ['option-b'], '2026-08-01T10:02:00.000Z'),
      voteEvent('vote-after', 'alice@c.us', ['option-a'], '2026-08-01T10:03:00.000Z')
    ];
    const archived = {
      ...pollMessage(events, pollStateAt(events, new Date('2026-08-01T10:02:59.999Z'))),
      reactions: [{
        sourceMessageId: 'reaction-after',
        reactorWid: 'bob@c.us',
        emoji: '👍',
        removed: false,
        timestamp: new Date('2026-08-01T10:03:00.000Z')
      }]
    };

    const transcript = buildChatArchiveTranscript([archived], {
      since: new Date('2026-08-01T10:01:30.000Z'),
      until: new Date('2026-08-01T10:02:30.000Z')
    });

    expect(transcript.messages).toHaveLength(1);
    expect(transcript.messages[0]).toMatchObject({
      id: 'vote-inside',
      kind: 'object-state-event',
      text: 'option-b',
      objectStateEvent: { pollTransition: 'changed' }
    });
  });

  it('keeps the touched bubble and the current reactions when a live delta asks for them', () => {
    const events = [
      voteEvent('vote-before', 'alice@c.us', ['option-a'], '2026-08-01T10:01:00.000Z'),
      voteEvent('vote-inside', 'alice@c.us', ['option-b'], '2026-08-01T10:02:00.000Z')
    ];
    const archived = {
      ...pollMessage(events, pollStateAt(events, new Date('2026-08-01T10:02:30.000Z'))),
      reactions: [
        {
          sourceMessageId: 'stanza-old',
          reactorWid: '351900000001@s.whatsapp.net',
          reactorIdentity: { identityId: 'person-bob', displayName: 'Bob', wids: [], lids: [], aliases: [] },
          emoji: '👍',
          removed: false,
          timestamp: new Date('2026-08-01T09:00:00.000Z')
        },
        {
          sourceMessageId: 'stanza-new',
          reactorWid: '351900000003@s.whatsapp.net',
          reactorIdentity: { identityId: 'person-cara', displayName: 'Cara', wids: [], lids: [], aliases: [] },
          emoji: '🎉',
          removed: false,
          timestamp: new Date('2026-08-01T10:02:00.000Z')
        },
        {
          sourceMessageId: 'stanza-removed',
          reactorWid: '351900000002@s.whatsapp.net',
          emoji: '',
          removed: true,
          timestamp: new Date('2026-08-01T10:02:10.000Z')
        }
      ]
    };
    const since = new Date('2026-08-01T10:01:30.000Z');
    const until = new Date('2026-08-01T10:02:30.000Z');
    const ordinary = buildChatArchiveTranscript([archived], { since, until });
    expect(ordinary.messages.map((message) => message.kind)).toEqual(['reaction-event', 'object-state-event']);
    expect(ordinary.messages.map((message) => message.text)).toEqual(['🎉', 'option-b']);

    const live = buildChatArchiveTranscript([archived], { since, until, liveEventTargets: true });
    expect(live.messages.find((message) => message.kind === 'message')).toMatchObject({
      id: 'poll-1',
      liveRefresh: true,
      contentSync: true,
      reactionSync: true,
      text: 'Choose one'
    });
    expect(live.messages.filter((message) => message.kind === 'object-state-event').map((message) => message.id))
      .toEqual(['vote-inside']);
    const reactions = live.messages.filter((message) => message.kind === 'reaction-event');
    expect(reactions.map((message) => message.text).sort()).toEqual(['🎉', '👍']);
    expect(reactions.every((message) => message.reactionEvent?.personToken && !message.reactionEvent.personToken.includes('@')))
      .toBe(true);
  });

  it('marks a message when its only reaction was removed', () => {
    const archived = { ...pollMessage([], pollStateAt([], new Date('2026-08-01T10:02:30.000Z'))),
      reactions: [], reactionsChangedAt: new Date('2026-08-01T10:02:10.000Z') };
    const window = { since: new Date('2026-08-01T10:01:30.000Z'), until: new Date('2026-08-01T10:02:30.000Z') };
    expect(buildChatArchiveTranscript([archived], window).messages).toEqual([]);
    expect(buildChatArchiveTranscript([archived], { ...window, liveEventTargets: true }).messages).toEqual([
      expect.objectContaining({ kind: 'message', liveRefresh: true, contentSync: true, reactionSync: true, reactions: [] })
    ]);
  });

  it('archives poll changes idempotently by their update-message id', async () => {
    const upsert = vi.fn(async () => ({ id: 'state-event-1' }));
    const tx = {
      waMessage: {
        findUnique: vi.fn(async () => ({
          id: 'poll-row-1',
          chatId: 'group@g.us',
          messageType: 'poll',
          payloadJson: {
            version: 1,
            kind: 'poll',
            poll: {
              question: 'Choose',
              options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
              selectableOptionsCount: 1,
              allowAddOption: false,
              hideParticipantName: false
            }
          },
          searchDocument: { expiresAt: null, redactedAt: null }
        }))
      },
      waObjectStateEvent: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        upsert
      }
    };
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
      chatId: 'group@g.us',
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

  it('preserves provider receipt time during replay and leaves legacy receipt time unknown', async () => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'account-1', { runtimeBindingId: 'binding-1' });
    const archiveObjectStateEvent = vi.spyOn(service, 'archiveObjectStateEvent').mockResolvedValue({
      archived: true,
      eventId: 'state-event-1',
      chatId: 'group@g.us',
      sourceWaMsgId: 'vote-update-1',
      targetWaMsgId: 'poll-1'
    });
    const vote = {
      sourceWaMsgId: 'vote-update-1',
      pollWaMsgId: 'poll-1',
      pollChatId: 'group@g.us',
      voterWid: 'alice@c.us',
      selectedOptions: [],
      selectedOptionIds: [],
      selectedOptionNames: [],
      selectedOptionNumbers: [],
      interactedAt: new Date('2026-08-01T10:01:00.000Z')
    } satisfies PollVoteUpdate & { sourceWaMsgId: string };

    await service.archivePollVote(vote);
    expect(archiveObjectStateEvent).toHaveBeenLastCalledWith(expect.not.objectContaining({
      receivedAt: expect.anything()
    }));

    const firstReceipt = new Date('2026-08-01T10:01:00.250Z');
    await service.archivePollVote(
      { ...vote, receivedAt: firstReceipt },
      new Date('2026-08-01T11:00:00.000Z')
    );
    expect(archiveObjectStateEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      receivedAt: firstReceipt
    }));
  });

  it('flags legacy same-interaction poll revisions when one receipt time is unknown', async () => {
    const upsert = vi.fn(async () => ({ id: 'state-event-new' }));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      waMessage: {
        findUnique: vi.fn(async () => ({
          id: 'poll-row-1',
          chatId: 'group@g.us',
          messageType: 'poll',
          payloadJson: {
            version: 1,
            kind: 'poll',
            poll: {
              question: 'Choose',
              options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
              selectableOptionsCount: 1,
              allowAddOption: false,
              hideParticipantName: false
            }
          },
          searchDocument: { expiresAt: null, redactedAt: null }
        }))
      },
      waObjectStateEvent: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => [{ id: 'state-event-legacy', receivedAt: null }]),
        updateMany,
        upsert
      }
    };
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (operation) => operation(tx))
    } as never, 'account-1', { runtimeBindingId: 'binding-1' });

    await service.archiveObjectStateEvent({
      sourceWaMsgId: 'vote-update-new',
      targetWaMsgId: 'poll-1',
      chatId: 'group@g.us',
      eventKind: 'POLL_VOTE',
      actorWid: 'alice@c.us',
      payload: { version: 1, kind: 'poll_vote', selectedOptions: [] },
      occurredAt: new Date('2026-08-01T10:01:00.000Z'),
      receivedAt: new Date('2026-08-01T10:01:00.500Z'),
      removed: true
    });

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['state-event-legacy'] } },
      data: { receiptOrderingReviewRequired: true }
    });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ receiptOrderingReviewRequired: true })
    }));
  });

  it.each([
    {
      payload: {
        version: 1,
        kind: 'event_response',
        response: 'maybe',
        guestCount: 2
      },
      eventKind: 'EVENT_RESPONSE'
    },
    {
      payload: {
        version: 1,
        kind: 'live_location',
        location: {
          latitude: 38.7223,
          longitude: -9.1393,
          sequenceNumber: 4
        }
      },
      eventKind: 'LIVE_LOCATION'
    }
  ] as const)('maps $eventKind transport updates into canonical archive state', async ({ payload, eventKind }) => {
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },} as never, 'account-1', { runtimeBindingId: 'binding-1' });
    const archiveObjectStateEvent = vi.spyOn(service, 'archiveObjectStateEvent').mockResolvedValue({
      archived: true,
      eventId: 'state-event-1',
      chatId: 'group@g.us',
      sourceWaMsgId: 'update-1',
      targetWaMsgId: 'object-1'
    });
    const update = {
      sourceWaMsgId: 'update-1',
      targetWaMsgId: 'object-1',
      chatId: 'group@g.us',
      actorWid: 'alice@c.us',
      occurredAt: new Date('2026-08-01T10:01:00.000Z'),
      removed: false,
      payload
    } satisfies ObjectStateUpdate;

    await expect(service.archiveTransportObjectStateUpdate(update)).resolves.toMatchObject({ archived: true });
    expect(archiveObjectStateEvent).toHaveBeenCalledWith({
      sourceWaMsgId: 'update-1',
      targetWaMsgId: 'object-1',
      chatId: 'group@g.us',
      eventKind,
      actorWid: 'alice@c.us',
      payload,
      occurredAt: new Date('2026-08-01T10:01:00.000Z'),
      removed: false
    });
  });

  it('rejects cross-chat or wrong-object mutable state before persistence', async () => {
    const upsert = vi.fn();
    const tx = {
      waMessage: {
        findUnique: vi.fn(async () => ({
          id: 'poll-row-1',
          chatId: 'group-a@g.us',
          messageType: 'poll',
          payloadJson: {
            version: 1,
            kind: 'poll',
            poll: {
              question: 'Choose',
              options: [{ id: 'option-a', name: 'Alpha', ordinal: 1 }],
              selectableOptionsCount: 1,
              allowAddOption: false,
              hideParticipantName: false
            }
          },
          searchDocument: { expiresAt: null, redactedAt: null }
        }))
      },
      waObjectStateEvent: {
        findUnique: vi.fn(),
        upsert
      }
    };
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (operation) => operation(tx))
    } as never, 'account-1', { runtimeBindingId: 'binding-1' });

    await expect(service.archiveObjectStateEvent({
      sourceWaMsgId: 'rsvp-1',
      targetWaMsgId: 'poll-1',
      chatId: 'group-b@g.us',
      eventKind: 'EVENT_RESPONSE',
      actorWid: 'alice@c.us',
      payload: { version: 1, kind: 'event_response', response: 'going' },
      occurredAt: new Date('2026-08-01T10:01:00.000Z')
    })).resolves.toMatchObject({ archived: false, reason: 'invalid-event' });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('distinguishes a redacted target from a target that has not been archived yet', async () => {
    const tx = {
      waMessage: {
        findUnique: vi.fn(async () => ({
          id: 'poll-row-1',
          chatId: 'group@g.us',
          messageType: 'poll',
          payloadJson: null,
          searchDocument: {
            expiresAt: null,
            redactedAt: new Date('2026-08-01T10:00:00.000Z')
          }
        }))
      }
    };
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (operation) => operation(tx))
    } as never, 'account-1', { runtimeBindingId: 'binding-1' });

    await expect(service.archiveObjectStateEvent({
      sourceWaMsgId: 'false_group@g.us_vote-update-1_alice@lid',
      targetWaMsgId: 'false_group@g.us_poll-origin-1_owner@lid',
      chatId: 'group@g.us',
      eventKind: 'POLL_VOTE',
      actorWid: 'alice@lid',
      payload: { version: 1, kind: 'poll_vote', selectedOptions: [] },
      occurredAt: new Date('2026-08-01T10:01:00.000Z'),
      removed: true
    })).resolves.toMatchObject({ archived: false, reason: 'target-redacted' });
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
    const service = new ChatArchiveService({ topomareMfaWhatsappReceipt: { findMany: vi.fn(async () => []) }, sensitiveMessageSuppression: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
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
          identityId: 'identity-alice',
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
    const transcript = buildChatArchiveTranscript([archived]);
    expect(transcript.messages[0]).toMatchObject({
      pollState: {
        totalVoters: 1,
        votes: [],
        options: [{ voteCount: 1, voterWids: [] }]
      }
    });
    expect(transcript.messages[1]).toMatchObject({
      author: { name: 'Anonymous voter' },
      objectStateEvent: {
        event: { actorWid: null }
      }
    });
    expect(transcript.messages[1]?.objectStateEvent?.event.actorIdentity).toBeUndefined();
    expect(JSON.stringify(transcript)).not.toContain('alice@c.us');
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
