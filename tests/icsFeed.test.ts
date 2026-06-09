import { describe, expect, it } from 'vitest';
import type { EventRecord } from '@prisma/client';
import { buildIcsFeed } from '../src/calendar/icsFeed';

describe('ICS feed generation', () => {
  it('generates calendar output without exposing phone numbers', () => {
    const event = {
      id: 'event1',
      scopeId: 'scope1',
      groupId: null,
      title: 'Dinner',
      description: 'Bring dessert',
      location: 'Community Hall',
      startsAt: new Date('2026-06-09T18:00:00Z'),
      endsAt: new Date('2026-06-09T19:00:00Z'),
      timezone: 'UTC',
      sourcePollId: null,
      status: 'ACTIVE',
      createdByIdentityId: 'identity1',
      createdAt: new Date('2026-06-01T12:00:00Z')
    } as EventRecord;

    const ics = buildIcsFeed([event], 'Scope Calendar');
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('SUMMARY:Dinner');
    expect(ics).not.toContain('@c.us');
  });
});
