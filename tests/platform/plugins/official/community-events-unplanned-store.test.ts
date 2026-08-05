import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  completeUnplannedEventProvisioning,
  checkpointUnplannedEventProvisioningFailure,
  eventsDatabase,
  getEvent,
  insertEvent,
  listCreatedGroupParticipants
} from '../../../../src/plugins/official/community-events/store';
import {
  EVENTS_PLUGIN_ID,
  eventsDatabases
} from '../../../../src/plugins/official/community-events/manifest';

describe('official.community-events unplanned provisioning store', () => {
  it('binds a failed intent to one exact subgroup and completes that same record atomically', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unplanned-store-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/community-events')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        const db = eventsDatabase(registry);
        insertEvent(db, {
          id: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'source@g.us',
          profileId: 'climbing',
          profileRevision: 'profile-revision-test',
          profileLabel: 'Climbing',
          origin: 'unplanned',
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          actorIdentityId: 'identity-creator',
          actorWid: 'creator@lid',
          actorLabel: 'Alice',
          announcementGroupWid: 'announce@g.us',
          pollOptions: [],
          responseClasses: [],
          answers: { place: 'Setúbal' },
          startsAt: '2026-07-31T13:00:00.000Z',
          timezone: 'Europe/Lisbon',
          closeAt: '2026-07-31T12:00:00.000Z',
          cleanupAt: '2026-08-02T13:00:00.000Z',
          groupTitle: 'Climbing in Setúbal',
          calendarDurationMinutes: 180,
          createdAt: '2026-07-31T12:30:00.000Z',
          updatedAt: '2026-07-31T12:30:00.000Z'
        });
        const failedParticipants = {
          'creator@lid': {
            statusCode: 403,
            message: 'private invitation sent',
            isGroupCreator: false,
            isInviteV4Sent: true
          }
        };

        expect(checkpointUnplannedEventProvisioningFailure(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          participants: failedParticipants,
          parentCommunityWid: 'community@g.us',
          stage: 'link_parent',
          progress: {
            standaloneRegistered: true,
            attendeesVerified: true,
            communityLinkConfirmed: false,
            linkedChildRegistered: false
          },
          reason: 'link verification failed',
          failedAt: '2026-07-31T12:31:00.000Z'
        })).toBe(true);
        expect(getEvent(db, 'evt-unplanned-intent')).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          error: 'link verification failed'
        });
        expect(listCreatedGroupParticipants(db, 'evt-unplanned-intent')).toEqual([
          expect.objectContaining({ wid: 'creator@lid', ...failedParticipants['creator@lid'] })
        ]);
        const failureLog = db.get<{ metadata_json: string }>(
          `SELECT metadata_json
             FROM event_logs
            WHERE event_id = ? AND action = 'events.unplanned.provisioning_failed'
            ORDER BY created_at DESC
            LIMIT 1`,
          'evt-unplanned-intent'
        );
        expect(JSON.parse(failureLog?.metadata_json ?? '{}')).toMatchObject({
          subgroupChatId: 'exact-event-group@g.us',
          stage: 'link_parent',
          progress: {
            communityLinkConfirmed: false
          },
          participants: failedParticipants
        });

        expect(completeUnplannedEventProvisioning(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'replacement-event-group@g.us',
          subgroupTitle: 'Replacement Group',
          participants: {},
          completedAt: '2026-07-31T12:32:00.000Z'
        })).toBe(false);
        expect(getEvent(db, 'evt-unplanned-intent')).toMatchObject({
          eventStatus: 'failed',
          subgroupChatId: 'exact-event-group@g.us'
        });

        const completedParticipants = {
          'creator@lid': {
            statusCode: 200,
            message: 'added',
            isGroupCreator: false,
            isInviteV4Sent: false
          }
        };
        expect(completeUnplannedEventProvisioning(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          participants: completedParticipants,
          completedAt: '2026-07-31T12:33:00.000Z'
        })).toBe(true);
        expect(getEvent(db, 'evt-unplanned-intent')).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          closedAt: '2026-07-31T12:33:00.000Z'
        });
        expect(getEvent(db, 'evt-unplanned-intent')?.error).toBeUndefined();
        expect(listCreatedGroupParticipants(db, 'evt-unplanned-intent')).toEqual([
          expect.objectContaining({ wid: 'creator@lid', ...completedParticipants['creator@lid'] })
        ]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
