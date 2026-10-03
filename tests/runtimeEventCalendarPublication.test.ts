import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginRuntimeContext } from '../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import { parseEventsConfig } from '../.cache/official-plugin-tests/community-events/src/config';
import { EVENTS_PLUGIN_ID, eventsDatabases } from '../.cache/official-plugin-tests/community-events/src/manifest';
import { eventsDatabase, getCalendarPublicationStatus, insertEvent } from '../.cache/official-plugin-tests/community-events/src/store';
import { publishEventCalendarFromOperator } from '../.cache/official-plugin-tests/community-events/src/eventCalendarPublication';

const resources: Array<{ rootDir: string; registry: PluginDatabaseRegistry }> = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const { rootDir, registry } of resources.splice(0)) {
    registry.closeAll();
    await rm(rootDir, { recursive: true, force: true });
  }
});

async function fixture() {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'runtime-calendar-publication-'));
  const options = {
    rootDir, whatsAppAccountId: 'account-1', pluginId: EVENTS_PLUGIN_ID,
    declarations: eventsDatabases, packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
  };
  await migratePluginDatabases(options);
  const registry = createPluginDatabaseRegistry(options);
  resources.push({ rootDir, registry });
  const db = eventsDatabase(registry);
  insertEvent(db, {
    id: 'evt-multiday', scopeId: 'scope-1', profileId: 'climbing', profileRevision: 'revision-1',
    profileLabel: 'Climbing', origin: 'created', eventStatus: 'active', groupLifecycleStatus: 'poll_closed',
    calendarStatus: 'included', calendarId: 'events', calendarOwnershipStatus: 'assigned',
    actorIdentityId: 'creator', actorWid: 'creator@c.us', actorLabel: 'Creator',
    pollOptions: [], responseClasses: [], answers: {}, spanKind: 'multi_day',
    startsAt: '2026-10-20T23:00:00.000Z', startsAtUtc: '2026-10-20T23:00:00.000Z',
    endsAt: '2026-10-28T23:59:00.000Z', localDate: '2026-10-21', timezone: 'Europe/Lisbon',
    lifecycleCompleteAt: '2026-10-29T00:00:00.000Z', closeAt: '2026-09-12T00:00:00.000Z',
    cleanupAt: '2026-10-30T00:00:00.000Z', groupTitle: 'Albarracín', calendarDurationMinutes: 11579,
    createdAt: '2026-09-11T10:00:00.000Z', updatedAt: '2026-09-11T10:00:00.000Z'
  });
  const config = parseEventsConfig({ enabled: true });
  const services = { call: vi.fn().mockResolvedValue({}) };
  const context = {
    config: {
      PLUGIN_DATABASE_DIR: rootDir, WHATSAPP_ACCOUNT_ID: 'account-1',
      EVENT_CALENDAR_PUBLICATION_MODE: 'workspace',
      WORKSPACE_CONNECTOR_BASE_URL: 'https://workspace.example.test/api',
      WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://auth.example.test/realms/workspace',
      WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'topomare-api',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'workspace-connector',
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'installation-1',
      workspaceConnectorOidcClientSecret: 'isolated-workspace-fixture'
    } as AppConfig,
    databases: registry, services,
    enabledFor: vi.fn(async (scopeId: string) => scopeId === 'scope-1'),
    configFor: vi.fn(async () => config)
  } as unknown as PluginRuntimeContext;
  return { context, db, services, config };
}

it('publishes through the runtime Workspace service and preserves the complete multi-day range', async () => {
  const { context, db, services } = await fixture();
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(publishEventCalendarFromOperator({
    context, request: { scopeId: 'scope-1', calendarId: 'events' }
  })).resolves.toMatchObject({ ok: true, attempted: true, endpointUrl: 'workspace-connector' });
  expect(services.call).toHaveBeenCalledWith(expect.objectContaining({
    serviceId: 'official.workspace-connector.projection.v1', method: 'replace', scopeId: 'scope-1',
    input: expect.objectContaining({
      capabilityId: 'calendar.feed.replace.v1', resourceKey: 'events',
      payload: expect.objectContaining({
        ics: expect.stringContaining('DTSTART;VALUE=DATE:20261021\r\nDTEND;VALUE=DATE:20261029'),
        events: [expect.objectContaining({ eventId: 'evt-multiday', localDate: '2026-10-21' })]
      })
    })
  }));
  expect(getCalendarPublicationStatus(db, 'scope-1', 'events')).toMatchObject({ ok: true });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('rejects disabled scopes and invalid requests before entering the publisher', async () => {
  const { context, services, config } = await fixture();
  await expect(publishEventCalendarFromOperator({
    context, request: { scopeId: 'other-scope', calendarId: 'events' }
  })).rejects.toThrow('not enabled');
  await expect(publishEventCalendarFromOperator({
    context, request: { scopeId: 'scope-1', calendarId: 'events', endpointUrl: 'https://untrusted.example' }
  })).rejects.toThrow();
  config.enabled = false;
  await expect(publishEventCalendarFromOperator({
    context, request: { scopeId: 'scope-1', calendarId: 'events' }
  })).rejects.toThrow('not enabled');
  expect(services.call).not.toHaveBeenCalled();
});

it('records Workspace failure for recovery without falling back to legacy publishing', async () => {
  const { context, db, services } = await fixture();
  services.call.mockRejectedValue(new Error('Workspace unavailable'));
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  await expect(publishEventCalendarFromOperator({
    context, request: { scopeId: 'scope-1', calendarId: 'events' }
  })).resolves.toMatchObject({ ok: false, error: 'Workspace unavailable' });
  expect(getCalendarPublicationStatus(db, 'scope-1', 'events')).toMatchObject({
    ok: false, lastError: 'Workspace unavailable'
  });
  expect(fetchMock).not.toHaveBeenCalled();
});
