import { afterEach, describe, expect, it, vi } from 'vitest';
import { publishCalendarBody } from '../../../../src/plugins/official/community-events/calendarPublication';
import { parseEventsConfig } from '../../../../src/plugins/official/community-events/config';

describe('official.community-events scoped calendar publication', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('publishes without changing the receiver default feed and requires the exact scoped identity', async () => {
    const calendar = configuredCalendar();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body as URLSearchParams;
      expect(body.get('scope_id')).toBe('scope-topo');
      expect(body.get('calendar_id')).toBe('events');
      expect(body.get('activate')).toBe('0');
      return new Response(JSON.stringify({
        ok: true,
        result: {
          scope_id: 'scope-topo',
          calendar_id: 'events',
          generation: Number(body.get('generation')),
          body_sha256: body.get('body_sha256'),
          subscription_url: 'https://calendar.example/feed'
        }
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(publishCalendarBody({
      scopeId: 'scope-topo',
      calendar,
      icsBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      generation: 7
    })).resolves.toMatchObject({ ok: true, feedId: 'events' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects a publisher response for a different scope', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      result: {
        scope_id: 'scope-testing',
        calendar_id: 'events'
      }
    }))));

    await expect(publishCalendarBody({
      scopeId: 'scope-topo',
      calendar: configuredCalendar(),
      icsBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      generation: 7
    })).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('did not confirm scoped target scope-topo/events')
    });
  });

  it('rejects duplicate calendar resource ids', () => {
    const calendar = parseEventsConfig({}).calendars[0]!;

    expect(() => parseEventsConfig({
      calendars: [
        calendar,
        { ...calendar, label: 'Duplicate events calendar' }
      ]
    })).toThrow(/calendar ids must be unique/i);
  });

  it('rejects colliding enabled publication targets using effective feed ids', () => {
    const calendar = parseEventsConfig({}).calendars[0]!;

    expect(() => parseEventsConfig({
      calendars: [
        {
          ...calendar,
          publication: {
            ...calendar.publication,
            enabled: true,
            endpointUrl: 'https://calendar.example/publish',
            feedId: ''
          }
        },
        {
          ...calendar,
          id: 'secondary',
          label: 'Secondary',
          publication: {
            ...calendar.publication,
            enabled: true,
            endpointUrl: 'https://calendar.example/publish',
            feedId: calendar.id
          }
        }
      ]
    })).toThrow(/publication targets must be unique per endpoint and feed id/i);
  });

  it('allows matching feed ids when publication endpoints differ or one target is disabled', () => {
    const calendar = parseEventsConfig({}).calendars[0]!;

    expect(() => parseEventsConfig({
      calendars: [
        {
          ...calendar,
          publication: {
            ...calendar.publication,
            enabled: true,
            endpointUrl: 'https://calendar-a.example/publish',
            feedId: 'shared'
          }
        },
        {
          ...calendar,
          id: 'secondary',
          label: 'Secondary',
          publication: {
            ...calendar.publication,
            enabled: true,
            endpointUrl: 'https://calendar-b.example/publish',
            feedId: 'shared'
          }
        },
        {
          ...calendar,
          id: 'disabled',
          label: 'Disabled',
          publication: {
            ...calendar.publication,
            enabled: false,
            endpointUrl: 'https://calendar-a.example/publish',
            feedId: 'shared'
          }
        }
      ]
    })).not.toThrow();
  });
});

function configuredCalendar() {
  const calendar = parseEventsConfig({}).calendars[0]!;
  return {
    ...calendar,
    publication: {
      ...calendar.publication,
      enabled: true,
      endpointUrl: 'https://calendar.example/publish'
    }
  };
}
