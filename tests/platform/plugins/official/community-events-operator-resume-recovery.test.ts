import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { I18nService } from '../../../../src/platform/i18n';
import { logger } from '../../../../src/platform/logging/logger';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import {
  ManagedCommunitySubgroupProvisioningError
} from '../../../../src/platform/pluginRuntime/runtime/pluginCommunityOperations';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import {
  TransportCommunityLinkError,
  type TransportCommunityLinkRecoveryDisposition
} from '../../../../src/platform/transport/transportErrors';
import { parseEventsConfig } from '../../../../src/plugins/official/community-events/config';
import {
  EVENT_PROVISIONING_LINK_MUTATION_ALLOWED_DELAY_MS,
  EVENT_PROVISIONING_LINK_VERIFY_ONLY_DELAY_MS,
  resumeEventProvisioningFromOperator
} from '../../../../src/plugins/official/community-events/provisioningRecovery';
import {
  eventsDatabase,
  getEvent,
  insertEvent,
  upsertVote,
  type NewStoredEventRecord
} from '../../../../src/plugins/official/community-events/store';
import {
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID,
  eventsDatabases,
  eventsManifest
} from '../../../../src/plugins/official/community-events/manifest';
import {
  COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
  COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD
} from '../../../../src/plugins/official/community-subgroups/serviceApi';
import { MemoryPluginDataStore } from './testUtils';

describe('operator event provisioning resume recovery', () => {
  it('configures once, then schedules link-only reconciliation and halts the exact claim', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-operator-resume-'));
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
        const initialNow = new Date('2026-08-09T14:00:00.000Z');
        const eventId = 'evt-operator-resume';
        const subgroupChatId = 'operator-resume-child@g.us';
        const generation = 'operator-resume-generation';
        const db = eventsDatabase(registry);
        insertEvent(db, failedKnownChildEvent({
          id: eventId,
          subgroupChatId,
          generation,
          nextRunAt: initialNow.toISOString()
        }));
        upsertVote(db, eventId, {
          pollWaMsgId: 'poll-operator-resume',
          pollChatId: 'announce@g.us',
          voterIdentityId: 'identity-voter',
          voterWid: 'voter@lid',
          selectedOptions: [{ id: 'going', name: "I'm going", number: 1 }],
          selectedOptionIds: ['going'],
          selectedOptionNames: ["I'm going"],
          selectedOptionNumbers: [1]
        });

        const dispositions: TransportCommunityLinkRecoveryDisposition[] = [
          'verify_only',
          'mutation_allowed',
          'operator_required'
        ];
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            return { created: createdGroup(subgroupChatId) };
          }
          if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
            return { created: createdGroup(subgroupChatId) };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            const disposition = dispositions.shift();
            throw linkFailure(subgroupChatId, disposition);
          }
          throw new Error(`Unexpected service method ${request.method}.`);
        });
        const context = recoveryContext({
          rootDir,
          registry,
          queueAdd,
          serviceCall
        });

        const verifyAt = initialNow;
        const verifyResult = await resumeEventProvisioningFromOperator({
          context,
          scopeId: 'scope-1',
          eventId,
          subgroupChatId,
          actorWid: 'operator-console@system',
          actorLabel: 'Operator Console',
          now: verifyAt
        });
        expect(verifyResult).toMatchObject({
          status: 'recovery_scheduled',
          recoveryDisposition: 'verify_only',
          enqueued: true,
          cursor: { generation, attempt: 2 }
        });
        expect(new Date(getEvent(db, eventId)!.provisioningRecoveryNextRunAt!).getTime())
          .toBe(verifyAt.getTime() + EVENT_PROVISIONING_LINK_VERIFY_ONLY_DELAY_MS);

        const mutationAt = new Date(verifyAt.getTime() + 60_000);
        const mutationResult = await resumeEventProvisioningFromOperator({
          context,
          scopeId: 'scope-1',
          eventId,
          subgroupChatId,
          actorWid: 'operator-console@system',
          actorLabel: 'Operator Console',
          now: mutationAt
        });
        expect(mutationResult).toMatchObject({
          status: 'recovery_scheduled',
          recoveryDisposition: 'mutation_allowed',
          enqueued: true,
          cursor: { generation, attempt: 3 }
        });
        expect(new Date(getEvent(db, eventId)!.provisioningRecoveryNextRunAt!).getTime())
          .toBe(mutationAt.getTime() + EVENT_PROVISIONING_LINK_MUTATION_ALLOWED_DELAY_MS);

        const operatorAt = new Date(mutationAt.getTime() + 60_000);
        const operatorResult = await resumeEventProvisioningFromOperator({
          context,
          scopeId: 'scope-1',
          eventId,
          subgroupChatId,
          actorWid: 'operator-console@system',
          actorLabel: 'Operator Console',
          now: operatorAt
        });
        expect(operatorResult).toMatchObject({
          status: 'operator_required',
          event: {
            provisioningRecoveryGeneration: generation,
            provisioningRecoveryAttempt: 3,
            provisioningRecoveryHaltedAt: operatorAt.toISOString()
          }
        });
        expect(getEvent(db, eventId)?.provisioningRecoveryNextRunAt).toBeUndefined();
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        const provisioningQueueCalls = queueAdd.mock.calls.filter(([, queued]) =>
          (queued as { payload?: { jobName?: string } }).payload?.jobName === EVENTS_JOBS.provisioningRecovery
        );
        const cleanupQueueCalls = queueAdd.mock.calls.filter(([, queued]) =>
          (queued as { payload?: { jobName?: string } }).payload?.jobName === EVENTS_JOBS.cleanup
        );
        expect(provisioningQueueCalls).toHaveLength(2);
        expect(cleanupQueueCalls).toHaveLength(3);
        expect(provisioningQueueCalls[0]).toEqual([
          'plugin.job',
          expect.objectContaining({
            payload: expect.objectContaining({
              jobName: EVENTS_JOBS.provisioningRecovery,
              payload: { eventId, subgroupChatId, generation, attempt: 2 }
            })
          }),
          expect.any(Object)
        ]);
        expect(provisioningQueueCalls[1]).toEqual([
          'plugin.job',
          expect.objectContaining({
            payload: expect.objectContaining({
              jobName: EVENTS_JOBS.provisioningRecovery,
              payload: { eventId, subgroupChatId, generation, attempt: 3 }
            })
          }),
          expect.any(Object)
        ]);
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

function failedKnownChildEvent(input: {
  id: string;
  subgroupChatId: string;
  generation: string;
  nextRunAt: string;
}): NewStoredEventRecord {
  return {
    id: input.id,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    eventStatus: 'failed',
    groupLifecycleStatus: 'none',
    calendarStatus: 'hidden',
    actorWid: 'alice@c.us',
    actorLabel: 'Alice',
    actorIdentityId: 'identity-alice',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'poll-operator-resume',
    pollQuestion: 'Bouldering in Sintra',
    pollOptions: [{ id: 'going', label: "I'm going", responseClassId: 'event_group_member' }],
    responseClasses: [{
      id: 'event_group_member',
      label: 'Event group member',
      includeInEventGroup: true,
      includeInAttendanceCount: true
    }],
    answers: { place: 'Sintra', style: 'Bouldering', startDate: '2026-08-10', startTime: '09:30' },
    startsAt: '2026-08-10T08:30:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-09T13:00:00.000Z',
    cleanupAt: '2026-08-12T08:30:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    subgroupChatId: input.subgroupChatId,
    subgroupTitle: 'Bouldering in Sintra',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    calendarDurationMinutes: 180,
    calendarLocation: 'Sintra',
    provisioningRecoveryGeneration: input.generation,
    provisioningRecoveryAttempt: 1,
    provisioningRecoveryNextRunAt: input.nextRunAt,
    origin: 'created',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-09T13:59:00.000Z'
  };
}

function createdGroup(chatId: string) {
  return {
    chatId,
    title: 'Bouldering in Sintra',
    participants: {
      'alice@c.us': {
        statusCode: 200,
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed' as const
      },
      'voter@lid': {
        statusCode: 200,
        isGroupCreator: false,
        isInviteV4Sent: false
      }
    }
  };
}

function linkFailure(
  subgroupChatId: string,
  disposition: TransportCommunityLinkRecoveryDisposition | undefined
): ManagedCommunitySubgroupProvisioningError {
  const created = createdGroup(subgroupChatId);
  return new ManagedCommunitySubgroupProvisioningError(
    'link_parent',
    {
      scopeId: 'scope-1',
      parentCommunityWid: 'community@g.us',
      created,
      standaloneRegistered: true,
      attendeesReconciled: false,
      communityLinkConfirmed: false,
      linkedChildRegistered: false
    },
    new TransportCommunityLinkError(
      'link',
      'baileys',
      subgroupChatId,
      'community@g.us',
      disposition === 'mutation_allowed' ? 'not_attempted' : 'acknowledged',
      [],
      new Error(`link disposition ${disposition}`),
      disposition
    )
  );
}

function recoveryContext(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  queueAdd: ReturnType<typeof vi.fn>;
  serviceCall: ReturnType<typeof vi.fn>;
}): PluginRuntimeContext {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    eventsManifest.messageNamespace,
    eventsManifest.defaultMessages
  );
  return {
    pluginId: EVENTS_PLUGIN_ID,
    manifest: eventsManifest,
    config: {
      WHATSAPP_ACCOUNT_ID: 'profile-1',
      PLUGIN_DATABASE_DIR: input.rootDir
    } as never,
    logger,
    audit: { record: vi.fn().mockResolvedValue(undefined) },
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
    databases: input.registry,
    queue: { add: input.queueAdd } as never,
    i18n,
    configFor: vi.fn().mockResolvedValue(parseEventsConfig({
      enabled: true,
      timezone: 'Europe/Lisbon'
    })),
    enabledFor: vi.fn().mockResolvedValue(true),
    services: {
      call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
        input.serviceCall(request) as Promise<Output>
    },
    communityGroupWidForScope: vi.fn().mockResolvedValue('community@g.us')
  };
}
