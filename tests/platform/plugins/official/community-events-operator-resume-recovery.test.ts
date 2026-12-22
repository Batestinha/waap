import { bindHostPluginJobs } from './testUtils';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoricalI18n as I18nService } from '../../../fixtures/historicalHost';
import { logger } from '../../../../src/platform/logging/logger';
import {
  buildGroupParticipantIdentityEvidence,
  GroupParticipantIdentityCorrelationError
} from '../../../../src/platform/identity/groupParticipantIdentityEvidence';
import type { PluginServiceCallInput } from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/services';
import {
  ManagedCommunitySubgroupProvisioningError
} from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/community-errors';
import {
  reconcileRequiredCommunitySubgroupCreator,
  verifyRequiredCommunitySubgroupCreator
} from '../../../../src/platform/pluginRuntime/runtime/requiredCommunitySubgroupCreator';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases
} from '../../../fixtures/historicalDatabase';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeContext } from '../../../../.cache/official-plugin-tests/community-events/src/runtime';
import {
  TransportCommunityLinkError,
  type TransportCommunityLinkRecoveryDisposition
} from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/transport-errors';
import type {
  ManagedCommunitySubgroup,
  RequiredGroupCreatorAddClaim,
  RequiredGroupCreatorAddResult,
  TransportAdapter
} from '../../../../src/platform/transport/transportTypes';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  EVENT_PROVISIONING_LINK_MUTATION_ALLOWED_DELAY_MS,
  EVENT_PROVISIONING_LINK_VERIFY_ONLY_DELAY_MS,
  resumeEventProvisioningFromOperator
} from '../../../../.cache/official-plugin-tests/community-events/src/provisioningRecovery';
import {
  eventsDatabase,
  getEvent,
  insertEvent,
  listCreatedGroupParticipants,
  saveCreatedGroupParticipants,
  upsertVote,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID,
  eventsDatabases,
  eventsManifest
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
  COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
  COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD
} from '../../../../.cache/official-plugin-tests/community-subgroups/src/serviceApi';
import { MemoryPluginDataStore } from './testUtils';

describe('operator event provisioning resume recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hydrates a legacy creator reference, resumes its claimed receipt once, skips settings, and links the exact existing child', async () => {
    const now = new Date('2026-08-11T10:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-creator-receipt-resume-'));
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
        const eventId = 'evt-legacy-creator-receipt-resume';
        const subgroupChatId = 'legacy-creator-child@g.us';
        const generation = 'legacy-creator-receipt-generation';
        const db = eventsDatabase(registry);
        insertEvent(db, {
          ...failedKnownChildEvent({
            id: eventId,
            subgroupChatId,
            generation,
            nextRunAt: now.toISOString()
          }),
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          updatedAt: '2026-08-11T09:59:00.000Z'
        });
        const legacyCreatorWid = '351999000105@c.us';
        const protocolCreatorWid = '351999000105@s.whatsapp.net';
        const creatorLid = '10000000000029@lid';
        const creatorIdentityId = 'identity-alice';
        saveCreatedGroupParticipants(db, eventId, {
          [legacyCreatorWid]: {
            message: 'legacy manual state from a pre-execute parser failure',
            isGroupCreator: false,
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'outcome_ambiguous'
          }
        }, {
          identityId: creatorIdentityId,
          participantWid: legacyCreatorWid
        });

        const evidence = buildGroupParticipantIdentityEvidence({
          identityId: creatorIdentityId,
          canonicalWid: legacyCreatorWid,
          targets: {
            phoneNumberJid: protocolCreatorWid,
            storageJid: creatorLid
          },
          correlationWids: [protocolCreatorWid, creatorLid]
        });
        const correlate = vi.fn((values: readonly typeof evidence[], observation: { jid: string }) => {
          const normalized = observation.jid.trim().replace(/@c\.us$/i, '@s.whatsapp.net');
          const match = values.find((candidate) => candidate.correlationWids.includes(normalized));
          if (!match) {
            throw new GroupParticipantIdentityCorrelationError(
              'unknown_alias',
              `Unknown provider alias ${observation.jid}`
            );
          }
          return match;
        });
        const identities = {
          resolveGroupParticipantEvidenceByIdentityId: vi.fn().mockResolvedValue(evidence),
          correlateGroupParticipantEvidence: correlate
        };
        let creatorPresent = false;
        const claimRequiredGroupCreatorAdd = vi.fn().mockResolvedValue({
          status: 'claimed_pre_execute',
          creatorIdentityId,
          providerWid: creatorLid,
          claimToken: 'rotated-recovery-token'
        } satisfies RequiredGroupCreatorAddClaim);
        const clearCommunityPendingInviteV4Participants = vi.fn().mockResolvedValue({
          childGroupJid: subgroupChatId,
          participants: []
        });
        const addRequiredGroupCreatorOnce = vi.fn(async () => {
          creatorPresent = true;
          return {
            creatorIdentityId,
            providerWid: creatorLid,
            status: 'added',
            isInviteV4Sent: false,
            replayed: false
          } satisfies RequiredGroupCreatorAddResult;
        });
        const linkCommunityGroup = vi.fn().mockResolvedValue(undefined);
        const transport = {
          getGroupParticipants: vi.fn(async () => creatorPresent
            ? [{ wid: creatorLid, isAdmin: false, isSuperAdmin: false }]
            : []),
          claimRequiredGroupCreatorAdd,
          clearCommunityPendingInviteV4Participants,
          addRequiredGroupCreatorOnce,
          linkCommunityGroup
        } as unknown as TransportAdapter;

        const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
          const raw = request.input as {
            chatId: string;
            title: string;
            requiredCreator: {
              identityId: string;
              participantWid: string;
              evidenceDigest?: string | undefined;
            };
            participants?: ManagedCommunitySubgroup['participants'] | undefined;
            parentCommunityWid: string;
          };
          if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
            expect(raw.requiredCreator).toEqual({
              identityId: creatorIdentityId,
              participantWid: legacyCreatorWid
            });
            correlate([evidence], { jid: raw.requiredCreator.participantWid });
            const sourceOutcome = raw.participants?.[raw.requiredCreator.participantWid];
            expect(sourceOutcome?.requiredCreatorMembershipStatus).toBe('outcome_ambiguous');
            const ordinaryLegacyOutcome = sourceOutcome
              ? Object.fromEntries(Object.entries(sourceOutcome).filter(
                  ([key]) => key !== 'requiredCreatorMembershipStatus'
                ))
              : undefined;
            const created: ManagedCommunitySubgroup = {
              chatId: raw.chatId,
              title: raw.title,
              requiredCreator: {
                identityId: creatorIdentityId,
                participantWid: protocolCreatorWid,
                evidenceDigest: evidence.evidenceDigest
              },
              participants: {
                ...(raw.participants ?? {}),
                ...(ordinaryLegacyOutcome
                  ? { [legacyCreatorWid]: ordinaryLegacyOutcome as ManagedCommunitySubgroup['participants'][string] }
                  : {}),
                [protocolCreatorWid]: sourceOutcome!
              }
            };
            const result = await reconcileRequiredCommunitySubgroupCreator(
              transport,
              identities,
              created
            );
            expect(result.status).toBe('present');
            return { created: result.created };
          }
          if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
            const created: ManagedCommunitySubgroup = {
              chatId: raw.chatId,
              title: raw.title,
              requiredCreator: raw.requiredCreator as ManagedCommunitySubgroup['requiredCreator'],
              participants: raw.participants ?? {}
            };
            const verified = await verifyRequiredCommunitySubgroupCreator(
              transport,
              identities,
              created
            );
            expect(verified.status).toBe('present');
            await transport.linkCommunityGroup(
              raw.chatId,
              raw.parentCommunityWid,
              [evidence],
              []
            );
            return { created: verified.created, participantCount: 1 };
          }
          if (
            request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
            || request.method === COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
          ) {
            throw new Error(`Unexpected mutating stage ${request.method}.`);
          }
          throw new Error(`Unexpected service method ${request.method}.`);
        });
        const queueAdd = vi.fn().mockResolvedValue(undefined);
        const context = recoveryContext({ rootDir, registry, queueAdd, serviceCall });
        const sendText = vi.fn().mockResolvedValue({ messageId: 'announcement-1' });
        context.sendText = sendText;
        context.getGroupInviteCode = vi.fn().mockResolvedValue('event-group-link');

        const result = await resumeEventProvisioningFromOperator({
          context,
          scopeId: 'scope-1',
          eventId,
          subgroupChatId,
          actorWid: 'operator-console@system',
          actorLabel: 'Operator Console',
          now
        });

        expect(result).toMatchObject({ status: 'completed', resumed: true });
        expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
          COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
          COMMUNITY_SUBGROUPS_COMPLETE_METHOD
        ]);
        expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledTimes(1);
        expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledWith(
          subgroupChatId,
          evidence,
          expect.any(String),
          'rearm_existing_only'
        );
        expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledTimes(1);
        expect(addRequiredGroupCreatorOnce).toHaveBeenCalledTimes(1);
        expect(addRequiredGroupCreatorOnce).toHaveBeenCalledWith(
          subgroupChatId,
          creatorIdentityId,
          creatorLid,
          expect.any(String),
          'rotated-recovery-token'
        );
        expect(linkCommunityGroup).toHaveBeenCalledTimes(1);
        expect(serviceCall).not.toHaveBeenCalledWith(expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_CONFIGURE_METHOD
        }));
        expect(serviceCall).not.toHaveBeenCalledWith(expect.objectContaining({
          method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
        }));
        expect(sendText.mock.calls).not.toContainEqual(expect.arrayContaining([
          expect.stringContaining('privacy')
        ]));
        expect(sendText.mock.calls.flatMap((call) => call).join(' '))
          .not.toContain('creator-membership-paused');
        expect(listCreatedGroupParticipants(db, eventId)).toEqual(expect.arrayContaining([
          expect.objectContaining({
            wid: protocolCreatorWid,
            identityId: creatorIdentityId,
            evidenceDigest: evidence.evidenceDigest,
            requiredCreatorMembershipStatus: 'membership_confirmed'
          })
        ]));
        expect(listCreatedGroupParticipants(db, eventId).find(
          (participant) => participant.wid === legacyCreatorWid
        )).not.toHaveProperty('requiredCreatorMembershipStatus');
        expect(getEvent(db, eventId)).toMatchObject({
          eventStatus: 'active',
          groupLifecycleStatus: 'poll_closed',
          calendarStatus: 'included',
          subgroupChatId
        });
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('configures once, then schedules link-only reconciliation and halts the exact claim', async () => {
    const initialNow = new Date('2026-08-09T14:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(initialNow);
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-operator-resume-'));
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
        saveCreatedGroupParticipants(db, eventId, createdGroup(subgroupChatId).participants, requiredCreatorBinding);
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
        vi.setSystemTime(mutationAt);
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
        vi.setSystemTime(operatorAt);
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
    requiredCreator: requiredCreatorBinding,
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

const requiredCreatorBinding = {
  identityId: 'identity-alice',
  participantWid: 'alice@c.us',
  evidenceDigest: 'a'.repeat(64)
};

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
  return bindHostPluginJobs({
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
  });
}
