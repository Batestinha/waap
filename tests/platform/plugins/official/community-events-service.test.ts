import { bindHostPluginJobs } from './testUtils';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { eventsPlugin } from '../../../../.cache/official-plugin-tests/community-events/src';
import {
  eventsDatabases,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  EVENT_ALBUM_SOURCE_LIST_METHOD,
  EVENT_ALBUM_SOURCE_RESOLVE_METHOD,
  EVENT_ALBUM_SOURCE_SERVICE_ID,
  EVENT_SUBGROUP_OWNERSHIP_RESOLVE_METHOD,
  EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID,
  type EventAlbumSourceListOutput,
  type EventAlbumSourceResolveOutput
} from '../../../../.cache/official-plugin-tests/community-events/src/serviceApi';
import {
  eventsDatabase,
  insertEvent,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';

describe('official.community-events album-source service', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    registries.splice(0).forEach((registry) => registry.closeAll());
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('lists only eligible same-scope events in the requested time window', async () => {
    const registry = await database();
    const db = eventsDatabase(registry);
    insertEvent(db, event({
      id: 'nearby',
      startsAt: '2026-08-04T09:00:00.000Z',
      startsAtUtc: '2026-08-04T09:00:00.000Z',
      localDate: '2026-08-04',
      localTime: '10:00',
      place: 'Baía do Mexilhoeiro'
    }));
    insertEvent(db, event({
      id: 'farther',
      startsAt: '2026-08-08T09:00:00.000Z',
      startsAtUtc: '2026-08-08T09:00:00.000Z',
      localDate: '2026-08-08',
      localTime: '10:00',
      place: 'Serra da Azóia'
    }));
    insertEvent(db, event({ id: 'cancelled', eventStatus: 'cancelled', cancelledAt: '2026-08-03T09:00:00.000Z' }));
    insertEvent(db, event({ id: 'other-scope', scopeId: 'scope-2' }));
    insertEvent(db, event({ id: 'no-place', place: undefined, calendarLocation: undefined }));

    const method = serviceMethod(registry, EVENT_ALBUM_SOURCE_LIST_METHOD);
    const output = await method.handler(method.inputSchema.parse({
      referenceTime: '2026-08-03T12:00:00.000Z',
      lookbackDays: 1,
      lookaheadDays: 10,
      limit: 12
    }), callContext(EVENT_ALBUM_SOURCE_LIST_METHOD)) as EventAlbumSourceListOutput;

    expect(output.generatedAt).toBe('2026-08-03T12:00:00.000Z');
    expect(output.candidates.map((candidate) => candidate.eventId)).toEqual(['nearby', 'farther']);
    expect(output.candidates[0]).toMatchObject({
      title: 'Event nearby',
      localDate: '2026-08-04',
      localTime: '10:00',
      timezone: 'Europe/Lisbon',
      place: 'Baía do Mexilhoeiro',
      eventStatus: 'active'
    });
    expect(output.candidates[0]?.revision).toMatch(/^[a-f0-9]{64}$/);
  });

  it('resolves immutable metadata, derives missing local parts, and rejects cross-scope access', async () => {
    const registry = await database();
    const db = eventsDatabase(registry);
    insertEvent(db, event({
      id: 'derived',
      startsAt: '2026-08-04T09:30:00.000Z',
      startsAtUtc: '2026-08-04T09:30:00.000Z',
      localDate: undefined,
      localTime: undefined,
      place: undefined,
      eventLocation: {
        source: 'question',
        displayLabel: 'Serra da Azóia',
        resolvedLabel: 'Serra da Azóia, Sesimbra',
        latitude: 38.47,
        longitude: -9.01,
        timezone: 'Europe/Lisbon'
      }
    }));
    insertEvent(db, event({ id: 'private-to-other-scope', scopeId: 'scope-2' }));
    const method = serviceMethod(registry, EVENT_ALBUM_SOURCE_RESOLVE_METHOD);

    const found = await method.handler(
      method.inputSchema.parse({ eventId: 'derived' }),
      callContext(EVENT_ALBUM_SOURCE_RESOLVE_METHOD)
    ) as EventAlbumSourceResolveOutput;
    expect(found).toMatchObject({
      kind: 'found',
      event: {
        eventId: 'derived',
        localDate: '2026-08-04',
        localTime: '10:30',
        place: 'Serra da Azóia'
      }
    });

    await expect(method.handler(
      method.inputSchema.parse({ eventId: 'private-to-other-scope' }),
      callContext(EVENT_ALBUM_SOURCE_RESOLVE_METHOD)
    )).resolves.toEqual({ kind: 'unavailable', reason: 'wrong_scope' });
  });

  it('fails closed when the provider config is disabled', async () => {
    const registry = await database();
    const method = serviceMethod(registry, EVENT_ALBUM_SOURCE_LIST_METHOD, false);
    await expect(method.handler(
      method.inputSchema.parse({ referenceTime: '2026-08-03T12:00:00.000Z' }),
      callContext(EVENT_ALBUM_SOURCE_LIST_METHOD)
    )).rejects.toThrow('official.community-events is disabled for this scope');
  });

  it('resolves stored subgroup ownership while events are disabled', async () => {
    const registry = await database();
    insertEvent(eventsDatabase(registry), event({
      id: 'owned-disabled',
      subgroupChatId: 'owned-child@g.us',
      groupLifecycleStatus: 'poll_closed'
    }));
    const method = serviceMethod(
      registry,
      EVENT_SUBGROUP_OWNERSHIP_RESOLVE_METHOD,
      false,
      EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID
    );

    await expect(method.handler(
      method.inputSchema.parse({ subgroupChatId: 'owned-child@g.us' }),
      callContext(EVENT_SUBGROUP_OWNERSHIP_RESOLVE_METHOD, EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID)
    )).resolves.toEqual({ kind: 'owned', eventId: 'owned-disabled' });
    await expect(method.handler(
      method.inputSchema.parse({ subgroupChatId: 'ordinary-child@g.us' }),
      callContext(EVENT_SUBGROUP_OWNERSHIP_RESOLVE_METHOD, EVENT_SUBGROUP_OWNERSHIP_SERVICE_ID)
    )).resolves.toEqual({ kind: 'unowned' });
  });

  async function database(): Promise<PluginDatabaseRegistry> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'community-events-album-source-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
    };
    await migratePluginDatabases(options);
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    return registry;
  }
});

function serviceMethod(
  registry: PluginDatabaseRegistry,
  name: string,
  enabled = true,
  serviceId = EVENT_ALBUM_SOURCE_SERVICE_ID
) {
  const registrations = eventsPlugin.registerServices?.(bindHostPluginJobs({
    pluginId: eventsPlugin.manifest.pluginId,
    manifest: eventsPlugin.manifest,
    config: {} as never,
    logger: {} as never,
    audit: {} as never,
    dataStore: {} as never,
    ephemeralStore: {} as never,
    databases: registry,
    queue: {} as never,
    i18n: {} as never,
    configFor: vi.fn(async () => ({ enabled })),
    enabledFor: vi.fn(async () => enabled),
    platform: { transport: {} as never }
  }));
  const method = registrations?.find((registration) => registration.serviceId === serviceId)
    ?.methods.find((candidate) => candidate.name === name);
  if (!method) {
    throw new Error(`Expected event album-source service method ${name}.`);
  }
  return method;
}

function callContext(method: string, serviceId = EVENT_ALBUM_SOURCE_SERVICE_ID) {
  return {
    callerPluginId: 'official.piwigo-gallery',
    providerPluginId: EVENTS_PLUGIN_ID,
    serviceId,
    method,
    scopeId: 'scope-1',
    actorWid: 'user@c.us'
  };
}

function event(overrides: Partial<NewStoredEventRecord> = {}): NewStoredEventRecord {
  const id = overrides.id ?? 'event-1';
  return {
    id,
    scopeId: 'scope-1',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorWid: 'creator@c.us',
    actorLabel: 'Creator',
    pollQuestion: `Event ${id}`,
    pollOptions: [],
    responseClasses: [],
    answers: {},
    startsAt: '2026-08-04T09:00:00.000Z',
    startsAtUtc: '2026-08-04T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    localDate: '2026-08-04',
    localTime: '10:00',
    place: 'Baía do Mexilhoeiro',
    closeAt: '2026-08-03T09:00:00.000Z',
    cleanupAt: '2026-08-05T09:00:00.000Z',
    groupTitle: `Event ${id}`,
    calendarDurationMinutes: 180,
    createdAt: '2026-08-01T09:00:00.000Z',
    updatedAt: '2026-08-01T09:00:00.000Z',
    ...overrides,
    actorIdentityId: overrides.actorIdentityId ?? 'identity-creator'
  };
}
