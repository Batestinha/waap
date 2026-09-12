import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { EVENTS_PLUGIN_ID, eventsDatabases } from '../../../../src/plugins/official/community-events/manifest';
import { eventsDatabase, getEvent, getEventTimezoneForGroup, insertEvent } from '../../../../src/plugins/official/community-events/store';
import { eventAnswersInTimezone } from '../../../../src/plugins/official/community-events/locationTimezone';
import { eventFlowAnswersFromRaw } from '../../../../src/plugins/official/community-events/flow';
import { parseEventsConfig } from '../../../../src/plugins/official/community-events/config';

describe('event timezone declarations', () => {
  it('derives UTC scheduling from the selected place without changing the entered local time', () => {
    const answers = eventFlowAnswersFromRaw({ profile: parseEventsConfig({}).eventProfiles[0]!,
      answers: { place: 'Tokyo', startDate: '2026-07-18', startTime: '09:30', style: 'Bouldering' },
      timezone: 'Europe/Lisbon', locale: 'en', spanKind: 'day_trip', allowPast: true })!;
    const inferred = eventAnswersInTimezone(answers, 'Asia/Tokyo');
    expect(inferred.startsAt.toISOString()).toBe('2026-07-18T00:30:00.000Z');
    expect(inferred.localTime).toBe('09:30');
    expect(inferred.endsAt.getTime() - inferred.startsAt.getTime()).toBe(answers.endsAt.getTime() - answers.startsAt.getTime());
    expect(eventAnswersInTimezone(inferred, 'Asia/Tokyo')).toEqual(inferred);
    expect(answers.startsAt.toISOString()).toBe('2026-07-18T08:30:00.000Z');
  });

  it('rejects a local time skipped by daylight saving at the selected location', () => {
    const answers = eventFlowAnswersFromRaw({ profile: parseEventsConfig({}).eventProfiles[0]!,
      answers: { place: 'Lisbon', startDate: '2026-03-29', startTime: '01:30', style: 'Bouldering' },
      timezone: 'UTC', locale: 'en', spanKind: 'day_trip', allowPast: true })!;
    expect(() => eventAnswersInTimezone(answers, 'Europe/Lisbon')).toThrow('does not exist');
  });

  it('resolves only the live event group in its owning scope and retains stored timezone snapshots', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'events-timezone-'));
    const options = { rootDir, whatsAppAccountId: 'account-1', pluginId: EVENTS_PLUGIN_ID, declarations: eventsDatabases };
    const registry = createPluginDatabaseRegistry(options);
    try {
      await migratePluginDatabases({ ...options, packageDir: path.resolve('src/plugins/official/community-events') });
      const db = eventsDatabase(registry);
      const event = {
        id: 'event-tokyo', scopeId: 'scope-1', groupId: 'source-group', groupWid: 'source@g.us', profileId: 'climbing',
        profileRevision: 'test-revision', profileLabel: 'Climbing', actorIdentityId: 'creator', actorWid: 'creator@lid', actorLabel: 'Creator',
        announcementGroupWid: 'announce@g.us', pollOptions: [], responseClasses: [], answers: {},
        startsAt: '2026-07-18T00:30:00Z', timezone: 'Asia/Tokyo', closeAt: '2026-07-17T00:30:00Z', cleanupAt: '2026-07-19T00:30:00Z',
        groupTitle: 'Tokyo', calendarDurationMinutes: 180, calendarId: 'events', calendarOwnershipStatus: 'assigned' as const,
        origin: 'created' as const, calendarStatus: 'included' as const, eventStatus: 'active' as const, groupLifecycleStatus: 'poll_closed' as const, subgroupChatId: 'tokyo@g.us',
        createdAt: '2026-07-01T00:00:00Z', updatedAt: '2026-07-01T00:00:00Z'
      };
      insertEvent(db, event);
      expect(getEventTimezoneForGroup(db, 'scope-1', 'tokyo@g.us')).toEqual({ timezone: 'Asia/Tokyo', resourceId: event.id });
      expect(getEventTimezoneForGroup(db, 'scope-1', 'source@g.us')).toBeUndefined();
      expect(getEventTimezoneForGroup(db, 'different-scope', 'tokyo@g.us')).toBeUndefined();
      expect(getEvent(db, event.id)?.timezone).toBe('Asia/Tokyo');
      expect(() => insertEvent(db, { ...event, id: 'invalid', timezone: 'pt-PT' })).toThrow('IANA');
      insertEvent(db, { ...event, id: 'second-event' });
      expect(() => getEventTimezoneForGroup(db, 'scope-1', 'tokyo@g.us')).toThrow('Multiple live events');
      db.run("UPDATE event_records SET group_lifecycle_status = 'cleaned' WHERE id = ?", 'second-event');
      expect(getEventTimezoneForGroup(db, 'scope-1', 'tokyo@g.us')?.resourceId).toBe(event.id);
      db.run("UPDATE event_records SET group_lifecycle_status = 'cleaned' WHERE id = ?", event.id);
      expect(getEventTimezoneForGroup(db, 'scope-1', 'tokyo@g.us')).toBeUndefined();
      expect(getEvent(db, event.id)?.timezone).toBe('Asia/Tokyo');
    } finally {
      registry.closeAll();
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
