import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../src/platform/config/runtimeConfig';
import { defaultEventsCalendarResource } from '../../../../src/plugins/official/community-events/config';
import { publishWorkspaceCalendarProjection } from '../../../../src/plugins/official/community-events/workspaceCalendarPublication';
import { WORKSPACE_CONNECTOR_PROJECTION_SERVICE_ID } from '../../../../src/plugins/official/workspace-connector/serviceApi';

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
        revision: 'a'.repeat(64),
        title: 'Bouldering',
        startsAt: '2026-08-26T08:00:00.000Z',
        localDate: '2026-08-26',
        localTime: '09:00',
        timezone: 'Europe/Lisbon',
        place: 'Sintra',
        eventStatus: 'active'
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
});
