import { createEvents, type EventAttributes } from 'ics';
import type { EventRecord } from '@prisma/client';

export function buildIcsFeed(events: EventRecord[], calName: string): string {
  const attributes: EventAttributes[] = events.map((event) => {
    const attribute: EventAttributes = {
      uid: `event-${event.id}@wa-group-management-bot`,
      title: event.title,
      start: toUtcArray(event.startsAt),
      end: toUtcArray(event.endsAt ?? new Date(event.startsAt.getTime() + 60 * 60_000)),
      startInputType: 'utc',
      startOutputType: 'utc',
      endInputType: 'utc',
      endOutputType: 'utc',
      status: event.status === 'CANCELLED' ? 'CANCELLED' : event.status === 'DRAFT' ? 'TENTATIVE' : 'CONFIRMED',
      created: toUtcArray(event.createdAt),
      calName,
      ...(event.description ? { description: event.description } : {}),
      ...(event.location ? { location: event.location } : {})
    };
    return attribute;
  });

  const result = createEvents(attributes, {
    calName,
    productId: 'wa-group-management-bot'
  });

  if (result.error || !result.value) {
    throw result.error ?? new Error('ICS generation failed');
  }
  return result.value;
}

function toUtcArray(date: Date): [number, number, number, number, number] {
  return [
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes()
  ];
}
