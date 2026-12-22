import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../src/platform/config/runtimeConfig';
import { defaultEventsCalendarResource } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  publishWorkspaceCalendarProjection,
  workspaceCalendarProjectionEvent
} from '../../../../.cache/official-plugin-tests/community-events/src/workspaceCalendarPublication';
import { WORKSPACE_CONNECTOR_PROJECTION_SERVICE_ID } from '../../../../.cache/official-plugin-tests/workspace-connector/src/serviceApi';
import { PluginServiceNotInvokedError } from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/services';
import type { StoredEventRecord } from '../../../../.cache/official-plugin-tests/community-events/src/store';

const configuredApp = {
  WORKSPACE_CONNECTOR_BASE_URL: 'https://workspace.example',
  WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://identity.example/realms/workspace',
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'workspace-api',
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'workspace-connector',
  WORKSPACE_CONNECTOR_INSTALLATION_ID: 'wabp-primary',
  workspaceConnectorOidcClientSecret: 'workspace-connector-secret-value'
} as unknown as AppConfig;

describe('Workspace calendar publication', () => {
  it('publishes an application-neutral, generation-fenced calendar projection when configured', async () => {
    const call = vi.fn().mockResolvedValue({});
    const outcome = await publishWorkspaceCalendarProjection({
      appConfig: configuredApp,
      services: { call },
      scopeId: 'scope-1',
      timezone: 'Europe/Lisbon',
      calendar: defaultEventsCalendarResource,
      icsBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      events: [{
        eventId: 'event-1',
        revisionSha256: 'a'.repeat(64),
        title: 'Bouldering',
        startsAt: '2026-08-26T08:00:00.000Z',
        localDate: '2026-08-26',
        localTime: '09:00',
        timezone: 'Europe/Lisbon',
        place: 'Sintra',
        lifecycleStatus: 'active'
      }],
      generation: 7
    });

    expect(outcome).toMatchObject({ ok: true, feedId: 'events', generation: 7 });
    expect(call).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: WORKSPACE_CONNECTOR_PROJECTION_SERVICE_ID,
      method: 'replace',
      scopeId: 'scope-1',
      input: expect.objectContaining({
        capabilityId: 'calendar.feed.replace.v1',
        resourceKey: 'events',
        generation: 7,
        payload: expect.objectContaining({
          kind: 'workspace-calendar-projection',
          calendarKey: 'events',
          events: [expect.objectContaining({ eventId: 'event-1', lifecycleStatus: 'active' })]
        })
      })
    }));
  });

  it('projects the complete calendar set independently of album eligibility', () => {
    const withoutAlbumPlace = calendarEvent('event-no-place', {
      calendarLocation: undefined,
      place: undefined
    });
    const cancelled = calendarEvent('event-cancelled', {
      eventStatus: 'cancelled',
      calendarStatus: 'cancelled'
    });
    const awaitingLinkRecovery = calendarEvent('event-awaiting-link', {
      eventStatus: 'failed',
      groupLifecycleStatus: 'poll_closed',
      calendarStatus: 'included'
    });

    expect(workspaceCalendarProjectionEvent(withoutAlbumPlace, { eventProfiles: [] }))
      .toMatchObject({
        eventId: 'event-no-place',
        title: 'event-no-place',
        lifecycleStatus: 'active'
      });
    expect(workspaceCalendarProjectionEvent(cancelled, { eventProfiles: [] }))
      .toMatchObject({
        eventId: 'event-cancelled',
        lifecycleStatus: 'cancelled'
      });
    expect(workspaceCalendarProjectionEvent(awaitingLinkRecovery, { eventProfiles: [] }))
      .toMatchObject({
        eventId: 'event-awaiting-link',
        lifecycleStatus: 'planned'
      });
  });

  it('does not touch plugin services when the connector runtime is absent', async () => {
    const call = vi.fn();
    await expect(publishWorkspaceCalendarProjection({
      appConfig: {} as unknown as AppConfig,
      services: { call },
      scopeId: 'scope-1',
      timezone: 'Europe/Lisbon',
      calendar: defaultEventsCalendarResource,
      icsBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      events: [],
      generation: 1
    })).resolves.toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });

  it('preserves a safe pre-handler failure reason for rollout diagnosis', async () => {
    const call = vi.fn().mockRejectedValue(new PluginServiceNotInvokedError(
      'Plugin service provider official.workspace-connector is not enabled for scope scope-1.'
    ));
    await expect(publishWorkspaceCalendarProjection({
      appConfig: configuredApp,
      services: { call },
      scopeId: 'scope-1',
      timezone: 'Europe/Lisbon',
      calendar: defaultEventsCalendarResource,
      icsBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      events: [],
      generation: 1
    })).resolves.toMatchObject({
      attempted: false,
      ok: false,
      error: 'Workspace connector service was not invoked: Plugin service provider official.workspace-connector is not enabled for scope scope-1.'
    });
  });
});

function calendarEvent(
  id: string,
  overrides: Partial<StoredEventRecord> = {}
): StoredEventRecord {
  return {
    id,
    scopeId: 'scope-1',
    profileId: 'climbing',
    profileRevision: `revision-${id}`,
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: `identity-${id}`,
    actorWid: `${id}@c.us`,
    actorLabel: id,
    pollGeneration: 1,
    pollOptions: [],
    responseClasses: [],
    answers: {},
    startsAt: '2026-08-26T08:00:00.000Z',
    startsAtUtc: '2026-08-26T08:00:00.000Z',
    endsAt: '2026-08-26T11:00:00.000Z',
    lifecycleCompleteAt: '2026-08-26T11:00:00.000Z',
    spanKind: 'day_trip',
    timezone: 'Europe/Lisbon',
    localDate: '2026-08-26',
    localTime: '09:00',
    place: 'Sintra',
    calendarLocation: 'Sintra',
    closeAt: '2026-08-25T20:00:00.000Z',
    cleanupAt: '2026-08-27T20:00:00.000Z',
    groupTitle: id,
    calendarDurationMinutes: 180,
    createdAt: '2026-08-20T08:00:00.000Z',
    updatedAt: '2026-08-20T08:00:00.000Z',
    ...overrides
  };
}
