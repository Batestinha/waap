import { describe, expect, it } from 'vitest';
import type { JsonRecord } from '../components/value';
import {
  DEFAULT_OFFICIAL_EVENTS_SORT_ORDER,
  DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY,
  officialEventStatusCounts,
  officialEventStatusFilter,
  officialEventStatusesSelected,
  officialEventTerminationDeletionWarning,
  officialEventsVisibleList
} from './officialEventsListState';

const EVENTS: JsonRecord[] = [
  event('scheduled-later', 'active', '2026-09-20T09:00:00.000Z', {
    title: 'Climbing in Sintra',
    groupLifecycleStatus: 'poll_open'
  }),
  event('failed-middle', 'failed', '2026-09-15T09:00:00.000Z', {
    actorLabel: 'Morgan',
    groupLifecycleStatus: 'none'
  }),
  event('completed-sooner', 'completed', '2026-09-10T09:00:00.000Z', {
    groupLifecycleStatus: 'cleaned'
  }),
  event('cancelled-earlier', 'cancelled', '2026-09-05T09:00:00.000Z', {
    groupLifecycleStatus: 'poll_closed'
  })
];

describe('operator-console official Events list state', () => {
  it('maps each canonical event status to exactly one user-facing filter and counts it', () => {
    expect(EVENTS.map(officialEventStatusFilter)).toEqual([
      'scheduled',
      'failed',
      'cleanedUp',
      'cancelled'
    ]);
    expect(officialEventStatusFilter(event('unknown', 'unknown', '2026-09-01T09:00:00.000Z'))).toBeUndefined();
    expect(officialEventStatusCounts(EVENTS)).toEqual({
      scheduled: 1,
      failed: 1,
      cleanedUp: 1,
      cancelled: 1
    });
  });

  it('defaults to Scheduled and Failed and sorts farthest-future event first', () => {
    expect(DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY).toEqual({
      scheduled: true,
      failed: true,
      cleanedUp: false,
      cancelled: false
    });
    expect(DEFAULT_OFFICIAL_EVENTS_SORT_ORDER).toBe('starts_desc');
    expect(officialEventsVisibleList(EVENTS, {
      query: '',
      statusVisibility: DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY,
      sortOrder: DEFAULT_OFFICIAL_EVENTS_SORT_ORDER
    }).map((candidate) => candidate.id)).toEqual(['scheduled-later', 'failed-middle']);
  });

  it('classifies cleanup lifecycle states instead of treating every completed event as cleaned', () => {
    expect(officialEventStatusFilter(event('awaiting-cleanup', 'completed', '2026-09-01T09:00:00.000Z', {
      groupLifecycleStatus: 'poll_closed'
    }))).toBe('scheduled');
    expect(officialEventStatusFilter(event('active-cleanup-failure', 'active', '2026-09-01T09:00:00.000Z', {
      groupLifecycleStatus: 'cleanup_failed'
    }))).toBe('failed');
    expect(officialEventStatusFilter(event('completed-cleanup-failure', 'completed', '2026-09-01T09:00:00.000Z', {
      groupLifecycleStatus: 'cleanup_failed'
    }))).toBe('failed');
    expect(officialEventStatusFilter(event('actually-cleaned', 'completed', '2026-09-01T09:00:00.000Z', {
      groupLifecycleStatus: 'cleaned'
    }))).toBe('cleanedUp');
  });

  it('composes status filters with search across readable labels and stable IDs', () => {
    const allVisible = {
      scheduled: true,
      failed: true,
      cleanedUp: true,
      cancelled: true
    };
    expect(officialEventsVisibleList(EVENTS, {
      query: 'sintra',
      statusVisibility: allVisible,
      sortOrder: 'starts_desc'
    }).map((candidate) => candidate.id)).toEqual(['scheduled-later']);
    expect(officialEventsVisibleList(EVENTS, {
      query: 'failed-middle',
      statusVisibility: allVisible,
      sortOrder: 'starts_desc'
    }).map((candidate) => candidate.id)).toEqual(['failed-middle']);
    expect(officialEventsVisibleList(EVENTS, {
      query: 'cleaned-up',
      statusVisibility: allVisible,
      sortOrder: 'starts_desc'
    }).map((candidate) => candidate.id)).toEqual(['completed-sooner']);
    expect(officialEventsVisibleList(EVENTS, {
      query: 'Morgan',
      statusVisibility: { ...allVisible, failed: false },
      sortOrder: 'starts_desc'
    })).toEqual([]);
  });

  it('supports ascending start order while keeping missing dates last and ties stable by ID', () => {
    const input = [
      event('missing-b', 'active', ''),
      event('same-b', 'active', '2026-09-10T09:00:00.000Z'),
      event('later', 'active', '2026-09-20T09:00:00.000Z'),
      event('same-a', 'active', '2026-09-10T09:00:00.000Z'),
      event('missing-a', 'active', 'not-a-date')
    ];
    const originalOrder = input.map((candidate) => candidate.id);

    expect(officialEventsVisibleList(input, {
      query: '',
      statusVisibility: DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY,
      sortOrder: 'starts_asc'
    }).map((candidate) => candidate.id)).toEqual([
      'same-a',
      'same-b',
      'later',
      'missing-a',
      'missing-b'
    ]);
    expect(officialEventsVisibleList(input, {
      query: '',
      statusVisibility: DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY,
      sortOrder: 'starts_desc'
    }).map((candidate) => candidate.id)).toEqual([
      'later',
      'same-a',
      'same-b',
      'missing-a',
      'missing-b'
    ]);
    expect(input.map((candidate) => candidate.id)).toEqual(originalOrder);
  });

  it('sorts by startsAtUtc when available and falls back to startsAt', () => {
    const input = [
      event('utc-wins', 'active', '2026-09-01T09:00:00.000Z', {
        startsAtUtc: '2026-10-01T09:00:00.000Z'
      }),
      event('local-fallback', 'active', '2026-09-20T09:00:00.000Z'),
      event('invalid-utc-fallback', 'active', '2026-09-15T09:00:00.000Z', {
        startsAtUtc: 'not-a-date'
      }),
      event('missing-both', 'active', '')
    ];

    expect(officialEventsVisibleList(input, {
      query: '',
      statusVisibility: DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY,
      sortOrder: 'starts_desc'
    }).map((candidate) => candidate.id)).toEqual([
      'utc-wins',
      'local-fallback',
      'invalid-utc-fallback',
      'missing-both'
    ]);
  });

  it('shows no events when every status is switched off', () => {
    const noneVisible = {
      scheduled: false,
      failed: false,
      cleanedUp: false,
      cancelled: false
    };
    expect(officialEventStatusesSelected(noneVisible)).toBe(false);
    expect(officialEventsVisibleList(EVENTS, {
      query: '',
      statusVisibility: noneVisible,
      sortOrder: 'starts_desc'
    })).toEqual([]);
  });

  it('warns when termination could not remove every WhatsApp event artifact', () => {
    expect(officialEventTerminationDeletionWarning({
      announcementMessageDeletion: {
        failed: [{ messageId: 'poll-1' }, { messageId: 'announcement-1' }]
      }
    })).toBe('Event terminated, but 2 WhatsApp event messages could not be deleted.');
    expect(officialEventTerminationDeletionWarning({
      announcementMessageDeletion: {
        failed: [],
        skippedReason: 'message_delete_unavailable'
      }
    })).toBe('Event terminated, but message deletion is unavailable for this runtime.');
    expect(officialEventTerminationDeletionWarning({
      announcementMessageDeletion: {
        failed: [],
        unconfirmed: [{ messageId: 'poll-1' }]
      }
    })).toBe('Event terminated, but cleanup is in progress for 1 WhatsApp event message.');
    expect(officialEventTerminationDeletionWarning({
      announcementMessageDeletion: {
        failed: [],
        deleted: [{ messageId: 'poll-1' }]
      }
    })).toBeUndefined();
  });
});

function event(
  id: string,
  eventStatus: string,
  startsAt: string,
  extra: JsonRecord = {}
): JsonRecord {
  return { id, eventStatus, startsAt, ...extra };
}
