import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  advanceUnplannedEventFinalization,
  checkpointClaimedEventProvisioningChild,
  claimInitialEventPreCreateProvisioningAttempt,
  claimScheduledKnownChildEventProvisioningAttempt,
  completeUnplannedEventFinalization,
  completeUnplannedEventProvisioning,
  eventsDatabase,
  getEvent,
  getEventCalendarPublicationGeneration,
  getUnplannedEventFinalization,
  includeClaimedEventCalendarBeforeCommunityLink,
  insertEvent,
  listPendingUnplannedEventFinalizations,
  listCreatedGroupParticipants,
  markClaimedEventReadyForCommunityLink
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  EVENTS_PLUGIN_ID,
  eventsDatabases
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';

describe('official.community-events unplanned provisioning store', () => {
  it('binds a failed intent to one exact subgroup and completes that same record atomically', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unplanned-store-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases,
        packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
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
          calendarId: 'events',
          calendarOwnershipStatus: 'assigned',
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

        expect(claimInitialEventPreCreateProvisioningAttempt(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          expectedUpdatedAt: '2026-07-31T12:30:00.000Z',
          generation: 'recovery-generation-1',
          attempt: 1,
          claimedAt: '2026-07-31T12:30:30.000Z'
        })).toBe(true);
        expect(claimInitialEventPreCreateProvisioningAttempt(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          expectedUpdatedAt: '2026-07-31T12:30:00.000Z',
          generation: 'competing-generation',
          attempt: 1,
          claimedAt: '2026-07-31T12:30:31.000Z'
        })).toBe(false);
        expect(checkpointClaimedEventProvisioningChild(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          generation: 'recovery-generation-1',
          expectedAttempt: 1,
          nextAttempt: 2,
          nextRunAt: '2026-07-31T12:31:05.000Z',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          participants: failedParticipants,
          reason: 'link verification failed',
          checkpointedAt: '2026-07-31T12:31:00.000Z'
        })).toBe(true);
        expect(getEvent(db, 'evt-unplanned-intent')).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'none',
          calendarStatus: 'hidden',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          error: 'link verification failed',
          provisioningRecoveryGeneration: 'recovery-generation-1',
          provisioningRecoveryAttempt: 2,
          provisioningRecoveryNextRunAt: '2026-07-31T12:31:05.000Z'
        });
        expect(listCreatedGroupParticipants(db, 'evt-unplanned-intent')).toEqual([
          expect.objectContaining({ wid: 'creator@lid', ...failedParticipants['creator@lid'] })
        ]);
        expect(completeUnplannedEventProvisioning(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'replacement-event-group@g.us',
          subgroupTitle: 'Replacement Group',
          participants: {},
          recoveryGeneration: 'recovery-generation-1',
          recoveryAttempt: 2,
          recoveryNextRunAt: '2026-07-31T12:31:05.000Z',
          completedAt: '2026-07-31T12:32:00.000Z'
        })).toBe(false);
        expect(getEvent(db, 'evt-unplanned-intent')).toMatchObject({
          eventStatus: 'failed',
          subgroupChatId: 'exact-event-group@g.us'
        });

        expect(claimScheduledKnownChildEventProvisioningAttempt(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'exact-event-group@g.us',
          generation: 'recovery-generation-1',
          attempt: 2,
          expectedNextRunAt: '2026-07-31T12:31:05.000Z',
          claimedAt: '2026-07-31T12:32:30.000Z'
        })).toBe(true);
        expect(markClaimedEventReadyForCommunityLink(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Exact Climbing Group',
          recoveryGeneration: 'recovery-generation-1',
          recoveryAttempt: 2,
          closedAt: '2026-07-31T12:32:31.000Z',
          preparedAt: '2026-07-31T12:32:31.000Z'
        })).toBe(true);
        const readyForLink = getEvent(db, 'evt-unplanned-intent')!;
        expect(readyForLink).toMatchObject({
          eventStatus: 'failed',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          updatedAt: '2026-07-31T12:32:31.000Z'
        });
        expect(getEventCalendarPublicationGeneration(db, 'scope-1', 'events')).toMatchObject({
          requestedGeneration: 1,
          completedGeneration: 0
        });
        expect(includeClaimedEventCalendarBeforeCommunityLink(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'exact-event-group@g.us',
          recoveryGeneration: 'recovery-generation-1',
          recoveryAttempt: 2,
          includedAt: '2026-07-31T12:32:31.500Z'
        })).toBe(true);
        expect(getEventCalendarPublicationGeneration(db, 'scope-1', 'events')).toMatchObject({
          requestedGeneration: 1,
          completedGeneration: 0
        });
        expect(markClaimedEventReadyForCommunityLink(db, {
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          subgroupChatId: 'exact-event-group@g.us',
          subgroupTitle: 'Must not replace the fenced title',
          recoveryGeneration: 'recovery-generation-1',
          recoveryAttempt: 2,
          closedAt: '2026-07-31T12:32:32.000Z',
          preparedAt: '2026-07-31T12:32:32.000Z'
        })).toBe(false);
        expect(getEvent(db, 'evt-unplanned-intent')).toMatchObject({
          subgroupTitle: 'Exact Climbing Group',
          updatedAt: readyForLink.updatedAt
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
          recoveryGeneration: 'recovery-generation-1',
          recoveryAttempt: 2,
          recoveryNextRunAt: null,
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
        expect(getEvent(db, 'evt-unplanned-intent')).not.toHaveProperty('provisioningRecoveryGeneration');
        expect(getUnplannedEventFinalization(db, 'evt-unplanned-intent')).toMatchObject({
          eventId: 'evt-unplanned-intent',
          scopeId: 'scope-1',
          status: 'pending',
          attempt: 1,
          nextRunAt: '2026-07-31T12:33:00.000Z'
        });
        expect(listCreatedGroupParticipants(db, 'evt-unplanned-intent')).toEqual([
          expect.objectContaining({ wid: 'creator@lid', ...completedParticipants['creator@lid'] })
        ]);
        const pending = getUnplannedEventFinalization(db, 'evt-unplanned-intent')!;
        expect(listPendingUnplannedEventFinalizations(db)).toEqual([
          expect.objectContaining({ eventId: 'evt-unplanned-intent', status: 'pending' })
        ]);
        expect(advanceUnplannedEventFinalization(db, {
          eventId: pending.eventId,
          scopeId: pending.scopeId,
          generation: pending.generation,
          expectedAttempt: 1,
          nextAttempt: 2,
          nextRunAt: '2026-07-31T12:34:00.000Z',
          reason: 'weather enqueue unavailable',
          updatedAt: '2026-07-31T12:33:01.000Z'
        })).toBe(true);
        expect(getUnplannedEventFinalization(db, pending.eventId)).toMatchObject({
          status: 'pending',
          attempt: 2,
          nextRunAt: '2026-07-31T12:34:00.000Z',
          lastError: 'weather enqueue unavailable'
        });
        expect(completeUnplannedEventFinalization(db, {
          eventId: pending.eventId,
          scopeId: pending.scopeId,
          generation: pending.generation,
          attempt: 2,
          completedAt: '2026-07-31T12:35:00.000Z'
        })).toBe(true);
        expect(listPendingUnplannedEventFinalizations(db)).toEqual([]);
        expect(getUnplannedEventFinalization(db, pending.eventId)).toMatchObject({
          status: 'completed',
          attempt: 2,
          completedAt: '2026-07-31T12:35:00.000Z'
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
