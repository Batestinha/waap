import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../../src/platform/config/runtimeConfig';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { recoverDirtyEventCalendarPublications } from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  eventsDatabase,
  getEventCalendarPublicationGeneration,
  insertEvent,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';

describe('official.community-events dirty calendar startup recovery', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('retries only enabled configured scopes and leaves deleted or unconfigured targets dirty', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-recovery-'));
    roots.push(rootDir);
    const appConfig = {
      PLUGIN_DATABASE_DIR: rootDir,
      WHATSAPP_ACCOUNT_ID: 'account-1'
    } as AppConfig;
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    for (const scopeId of ['scope-active', 'scope-deleted', 'scope-unconfigured']) {
      insertEvent(db, eventRecord(`evt-${scopeId}`, scopeId));
    }
    let activeConfig = parseEventsConfig({});
    const unconfiguredConfig = parseEventsConfig({
      ...activeConfig,
      calendars: activeConfig.calendars.map((calendar) => ({ ...calendar, id: 'other-calendar' })),
      eventProfiles: activeConfig.eventProfiles.map((profile) => ({
        ...profile,
        calendar: { ...profile.calendar, calendarId: 'other-calendar' }
      }))
    });
    const context = {
      config: appConfig,
      databases: registry,
      enabledFor: vi.fn(async (scopeId: string) => scopeId !== 'scope-deleted'),
      configFor: vi.fn(async (scopeId: string) => scopeId === 'scope-unconfigured'
        ? unconfiguredConfig
        : activeConfig),
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
      }
    } as unknown as PluginRuntimeContext;

    await expect(recoverDirtyEventCalendarPublications(context)).resolves.toBe(1);
    expect(getEventCalendarPublicationGeneration(db, 'scope-active', 'events'))
      .toMatchObject({ requestedGeneration: 1, completedGeneration: 1 });
    expect(getEventCalendarPublicationGeneration(db, 'scope-deleted', 'events'))
      .toMatchObject({ requestedGeneration: 1, completedGeneration: 0 });
    expect(getEventCalendarPublicationGeneration(db, 'scope-unconfigured', 'events'))
      .toMatchObject({ requestedGeneration: 1, completedGeneration: 0 });

    const firstFingerprint = getEventCalendarPublicationGeneration(
      db,
      'scope-active',
      'events'
    )?.completedConfigFingerprint;
    activeConfig = parseEventsConfig({
      ...activeConfig,
      calendars: activeConfig.calendars.map((calendar) => ({
        ...calendar,
        label: 'Renamed scope calendar'
      }))
    });
    await expect(recoverDirtyEventCalendarPublications(context)).resolves.toBe(1);
    const renamedState = getEventCalendarPublicationGeneration(db, 'scope-active', 'events');
    expect(renamedState).toMatchObject({
      requestedGeneration: 2,
      completedGeneration: 2
    });
    expect(renamedState?.completedConfigFingerprint).toBeTruthy();
    expect(renamedState?.completedConfigFingerprint).not.toBe(firstFingerprint);
  });

  it('uses the current deployment calendar secret when retrying a dirty publication', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-calendar-secret-recovery-'));
    roots.push(rootDir);
    const appConfig = {
      PLUGIN_DATABASE_DIR: rootDir,
      WHATSAPP_ACCOUNT_ID: 'account-1',
      piwigoCalendarPublicationSecret: 'old-deployment-secret'
    } as AppConfig;
    const migrationOptions = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(migrationOptions);
    const registry = createPluginDatabaseRegistry(migrationOptions);
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, eventRecord('evt-secret-recovery', 'scope-secret-recovery'));
    const base = parseEventsConfig({});
    const config = parseEventsConfig({
      ...base,
      calendars: base.calendars.map((calendar) => ({
        ...calendar,
        publication: {
          ...calendar.publication,
          enabled: true,
          endpointUrl: 'https://calendar.example/publish'
        }
      }))
    });
    const requestedSecrets: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new URLSearchParams((init?.body as URLSearchParams).toString());
      requestedSecrets.push(body.get('bot_secret'));
      if (requestedSecrets.length === 1) {
        return new Response(JSON.stringify({ ok: false, message: 'Invalid bot secret' }), {
          status: 401
        });
      }
      return new Response(JSON.stringify({
        ok: true,
        result: {
          scope_id: body.get('scope_id'),
          calendar_id: body.get('calendar_id'),
          generation: Number(body.get('generation')),
          body_sha256: body.get('body_sha256'),
          subscription_url: 'https://calendar.example/feed'
        }
      }));
    }));
    const context = {
      config: appConfig,
      databases: registry,
      enabledFor: vi.fn(async () => true),
      configFor: vi.fn(async () => config),
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
      }
    } as unknown as PluginRuntimeContext;

    await expect(recoverDirtyEventCalendarPublications(context)).resolves.toBe(0);
    appConfig.piwigoCalendarPublicationSecret = 'current-deployment-secret';
    await expect(recoverDirtyEventCalendarPublications(context, {
      now: new Date(Date.now() + 60 * 60 * 1000)
    })).resolves.toBe(1);

    expect(requestedSecrets).toEqual(['old-deployment-secret', 'current-deployment-secret']);
    const state = getEventCalendarPublicationGeneration(db, 'scope-secret-recovery', 'events');
    expect(state?.completedGeneration).toBe(state?.requestedGeneration);
  });
});

function eventRecord(id: string, scopeId: string): NewStoredEventRecord {
  return {
    id,
    scopeId,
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
    pollOptions: [],
    responseClasses: [],
    answers: {},
    startsAt: '2026-08-08T09:00:00.000Z',
    startsAtUtc: '2026-08-08T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-07T23:30:00.000Z',
    cleanupAt: '2026-08-10T09:00:00.000Z',
    groupTitle: id,
    calendarDurationMinutes: 180,
    createdAt: '2026-08-07T10:00:00.000Z',
    updatedAt: '2026-08-07T10:00:00.000Z'
  };
}
