import type { JsonRecord } from '../components/value';

export type OfficialEventStatusFilter = 'scheduled' | 'failed' | 'cleanedUp' | 'cancelled';
export type OfficialEventsSortOrder = 'starts_desc' | 'starts_asc';

export interface OfficialEventStatusVisibility {
  scheduled: boolean;
  failed: boolean;
  cleanedUp: boolean;
  cancelled: boolean;
}

export interface OfficialEventsListOptions {
  query: string;
  statusVisibility: OfficialEventStatusVisibility;
  sortOrder: OfficialEventsSortOrder;
}

export const OFFICIAL_EVENT_STATUS_FILTERS: readonly OfficialEventStatusFilter[] = [
  'scheduled',
  'failed',
  'cleanedUp',
  'cancelled'
];

export const OFFICIAL_EVENT_STATUS_LABELS: Record<OfficialEventStatusFilter, string> = {
  scheduled: 'Scheduled',
  failed: 'Failed',
  cleanedUp: 'Cleaned-up',
  cancelled: 'Cancelled'
};

export const DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY: OfficialEventStatusVisibility = {
  scheduled: true,
  failed: true,
  cleanedUp: false,
  cancelled: false
};

export const DEFAULT_OFFICIAL_EVENTS_SORT_ORDER: OfficialEventsSortOrder = 'starts_desc';

export function officialEventStatusFilter(event: JsonRecord): OfficialEventStatusFilter | undefined {
  const eventStatus = textValue(event.eventStatus);
  const groupLifecycleStatus = textValue(event.groupLifecycleStatus);
  if (eventStatus === 'cancelled') {
    return 'cancelled';
  }
  if (eventStatus === 'failed' || groupLifecycleStatus === 'cleanup_failed') {
    return 'failed';
  }
  if (groupLifecycleStatus === 'cleaned') {
    return 'cleanedUp';
  }
  if (eventStatus === 'active' || eventStatus === 'completed') {
    return 'scheduled';
  }
  return undefined;
}

export function officialEventStatusCounts(events: readonly JsonRecord[]): Record<OfficialEventStatusFilter, number> {
  const counts: Record<OfficialEventStatusFilter, number> = {
    scheduled: 0,
    failed: 0,
    cleanedUp: 0,
    cancelled: 0
  };
  for (const event of events) {
    const status = officialEventStatusFilter(event);
    if (status) {
      counts[status] += 1;
    }
  }
  return counts;
}

export function officialEventsVisibleList<T extends JsonRecord>(
  events: readonly T[],
  options: OfficialEventsListOptions
): T[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  return events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => {
      const status = officialEventStatusFilter(event);
      return Boolean(status && options.statusVisibility[status]) &&
        officialEventMatchesQuery(event, normalizedQuery);
    })
    .sort((left, right) => compareOfficialEvents(left, right, options.sortOrder))
    .map(({ event }) => event);
}

export function officialEventStatusesSelected(visibility: OfficialEventStatusVisibility): boolean {
  return OFFICIAL_EVENT_STATUS_FILTERS.some((status) => visibility[status]);
}

export function officialEventTerminationDeletionWarning(result: JsonRecord): string | undefined {
  const deletion = recordValue(result.announcementMessageDeletion);
  const failedCount = Array.isArray(deletion.failed) ? deletion.failed.length : 0;
  const unconfirmedCount = Array.isArray(deletion.unconfirmed) ? deletion.unconfirmed.length : 0;
  const skippedReason = textValue(deletion.skippedReason).trim();
  if (!failedCount && !unconfirmedCount && !skippedReason) {
    return undefined;
  }

  const details: string[] = [];
  if (failedCount) {
    details.push(`${failedCount} WhatsApp event ${failedCount === 1 ? 'message' : 'messages'} could not be deleted`);
  }
  if (unconfirmedCount) {
    details.push(`cleanup is in progress for ${unconfirmedCount} WhatsApp event ${unconfirmedCount === 1 ? 'message' : 'messages'}`);
  }
  if (skippedReason) {
    details.push(skippedReason === 'message_delete_unavailable'
      ? 'message deletion is unavailable for this runtime'
      : `message deletion was skipped (${skippedReason.replaceAll('_', ' ')})`);
  }
  return `Event terminated, but ${details.join(' and ')}.`;
}

function compareOfficialEvents<T extends JsonRecord>(
  left: { event: T; index: number },
  right: { event: T; index: number },
  sortOrder: OfficialEventsSortOrder
): number {
  const leftStartsAt = eventStartsAt(left.event);
  const rightStartsAt = eventStartsAt(right.event);
  const leftHasDate = Number.isFinite(leftStartsAt);
  const rightHasDate = Number.isFinite(rightStartsAt);
  if (leftHasDate !== rightHasDate) {
    return leftHasDate ? -1 : 1;
  }
  if (leftHasDate && rightHasDate && leftStartsAt !== rightStartsAt) {
    return sortOrder === 'starts_desc'
      ? rightStartsAt - leftStartsAt
      : leftStartsAt - rightStartsAt;
  }
  const idOrder = compareStableIds(textValue(left.event.id), textValue(right.event.id));
  return idOrder || left.index - right.index;
}

function eventStartsAt(event: JsonRecord): number {
  for (const value of [event.startsAtUtc, event.startsAt]) {
    const timestamp = textValue(value).trim();
    if (!timestamp) {
      continue;
    }
    const parsed = Date.parse(timestamp);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Number.NaN;
}

function compareStableIds(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function officialEventMatchesQuery(event: JsonRecord, normalizedQuery: string): boolean {
  if (!normalizedQuery) {
    return true;
  }
  const answers = recordValue(event.answers);
  const status = officialEventStatusFilter(event);
  return [
    event.title,
    event.id,
    event.profileId,
    event.profileLabel,
    event.place,
    ...Object.entries(answers).flatMap(([key, value]) => [key, value]),
    event.actorLabel,
    event.actorWid,
    event.pollQuestion,
    event.pollWaMsgId,
    event.subgroupTitle,
    event.subgroupChatId,
    event.groupTitle,
    event.origin,
    event.eventStatus,
    status ? OFFICIAL_EVENT_STATUS_LABELS[status] : '',
    event.groupLifecycleStatus,
    event.calendarStatus
  ].map((value) => textValue(value).toLowerCase()).join(' ').includes(normalizedQuery);
}

function recordValue(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function textValue(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}
