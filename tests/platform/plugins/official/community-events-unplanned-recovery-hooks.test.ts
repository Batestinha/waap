import { bindHostPluginJobs } from './testUtils';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nService } from '../../../../src/platform/i18n';
import { logger } from '../../../../src/platform/logging/logger';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities } from '../../../../src/platform/transport/transportTypes';
import {
  COMMUNITY_SUBGROUPS_CANDIDATE_METHOD,
  COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
  COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
  COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
  COMMUNITY_SUBGROUPS_SERVICE_ID
} from '../../../../.cache/official-plugin-tests/admin-assistant/src/subgroups/serviceApi';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import {
  createEventsHooks,
  recoverEventJobs,
  recoverUnplannedEventFinalizationJobs
} from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import {
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID,
  eventsDatabases,
  eventsManifest
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import {
  WORKSPACE_CONNECTOR_PROJECTION_REPLACE_METHOD,
  WORKSPACE_CONNECTOR_PROJECTION_SERVICE_ID
} from '../../../../.cache/official-plugin-tests/workspace-connector/src/serviceApi';
import {
  eventsDatabase,
  getEvent,
  getUnplannedEventFinalization,
  insertEvent,
  markEventCalendarPublicationDirty,
  saveCreatedGroupParticipants,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import { MemoryPluginDataStore } from './testUtils';

const EVENT_ID = 'evt-unplanned-recovery-hook';
const SCOPE_ID = 'scope-1';
const EXACT_SUBGROUP_CHAT_ID = '120363000000000008@g.us';
const PARENT_COMMUNITY_CHAT_ID = '120363000000000007@g.us';
const CREATOR_IDENTITY_ID = 'identity-creator';
const STALE_CREATOR_WID = 'creator-stale@lid';
const CANONICAL_CREATOR_WID = '351999000111@c.us';

describe('official.community-events unplanned recovery hooks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-06T22:45:01.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('discovers a failed no-poll event, resumes its exact group with authoritative identity, and durably retries finalization', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unplanned-recovery-hooks-'));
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
      insertEvent(db, failedUnplannedEvent());
      seedRequiredCreator(db);
      const queueAdd = vi.fn().mockResolvedValue(undefined);
      const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
        if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
          return { created: configuredSubgroup() };
        }
        if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
          return { created: configuredSubgroup() };
        }
        if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
          return completedSubgroup();
        }
        throw new Error(`Unexpected subgroup service method ${request.method}.`);
      });
      const resolveIdentityAddress = vi.fn(() => {
        throw new Error('Downstream WID rederivation must not be used.');
      });
      const resolveStableIdentityById = vi.fn().mockResolvedValue(identityAddressResolution(
        CANONICAL_CREATOR_WID,
        [CANONICAL_CREATOR_WID, STALE_CREATOR_WID],
        CANONICAL_CREATOR_WID,
        'Creator',
        CREATOR_IDENTITY_ID
      ));
      const context = runtimeContext({
        rootDir,
        registry,
        queueAdd,
        serviceCall,
        resolveIdentityAddress,
        resolveStableIdentityById
      });

      const startupRecovered = await recoverEventJobs(context, {
        now: new Date('2026-08-06T22:45:00.000Z')
      });
      const discovered = getEvent(db, EVENT_ID);

      expect(startupRecovered).toBe(1);
      expect(discovered).toMatchObject({
        origin: 'unplanned',
        eventStatus: 'failed',
        groupLifecycleStatus: 'none',
        calendarStatus: 'hidden',
        subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
        provisioningRecoveryGeneration: expect.any(String),
        provisioningRecoveryAttempt: 1,
        provisioningRecoveryNextRunAt: '2026-08-06T22:45:00.000Z'
      });
      expect(discovered).not.toHaveProperty('pollWaMsgId');
      expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
        type: 'plugin.job',
        payload: expect.objectContaining({
          pluginId: EVENTS_PLUGIN_ID,
          jobName: EVENTS_JOBS.provisioningRecovery,
          scopeId: SCOPE_ID,
          payload: {
            eventId: EVENT_ID,
            subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
            generation: discovered?.provisioningRecoveryGeneration,
            attempt: 1
          }
        })
      }, expect.any(Object));

      queueAdd.mockClear();
      const hooks = createEventsHooks(context, { recoverJobs: false });
      const recoveryActions = await hooks.onPluginJob?.({
        pluginId: EVENTS_PLUGIN_ID,
        scopeId: SCOPE_ID,
        groupId: 'group-1',
        groupWid: 'announcement@g.us',
        receivedAt: new Date('2026-08-06T22:45:01.000Z'),
        jobName: EVENTS_JOBS.provisioningRecovery,
        payload: {
          eventId: EVENT_ID,
          subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
          generation: discovered?.provisioningRecoveryGeneration,
          attempt: 1
        },
        runAt: new Date('2026-08-06T22:45:00.000Z')
      });

      expect(recoveryActions).toContainEqual(expect.objectContaining({
        type: 'audit.record',
        action: 'events.provisioning.recovery_completed'
      }));
      expect(resolveStableIdentityById).toHaveBeenCalledOnce();
      expect(resolveStableIdentityById).toHaveBeenCalledWith(CREATOR_IDENTITY_ID);
      expect(resolveIdentityAddress).not.toHaveBeenCalled();
      expect(serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
        COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
        COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
        COMMUNITY_SUBGROUPS_COMPLETE_METHOD
      ]);
      expect(serviceCall).not.toHaveBeenCalledWith(expect.objectContaining({
        method: COMMUNITY_SUBGROUPS_CANDIDATE_METHOD
      }));
      expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
        serviceId: COMMUNITY_SUBGROUPS_SERVICE_ID,
        method: COMMUNITY_SUBGROUPS_COMPLETE_METHOD,
        scopeId: SCOPE_ID,
        actorIdentityId: CREATOR_IDENTITY_ID,
        groupWid: PARENT_COMMUNITY_CHAT_ID,
        input: expect.objectContaining({
          chatId: EXACT_SUBGROUP_CHAT_ID,
          participantWids: [],
          parentCommunityWid: PARENT_COMMUNITY_CHAT_ID
        })
      }));
      expect(getEvent(db, EVENT_ID)).toMatchObject({
        eventStatus: 'active',
        groupLifecycleStatus: 'poll_closed',
        calendarStatus: 'included',
        subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
        subgroupTitle: 'Bloco em Campo Base S'
      });

      const retryTwo = getUnplannedEventFinalization(db, EVENT_ID);
      expect(retryTwo).toMatchObject({
        scopeId: SCOPE_ID,
        status: 'pending',
        attempt: 2,
        lastError: expect.stringContaining('getGroupInviteCode')
      });

      queueAdd.mockClear();
      expect(await recoverUnplannedEventFinalizationJobs(context)).toBe(1);
      expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
        type: 'plugin.job',
        payload: expect.objectContaining({
          pluginId: EVENTS_PLUGIN_ID,
          jobName: EVENTS_JOBS.unplannedFinalization,
          scopeId: SCOPE_ID,
          payload: {
            eventId: EVENT_ID,
            generation: retryTwo?.generation,
            attempt: 2
          }
        })
      }, expect.any(Object));

      queueAdd.mockClear();
      serviceCall.mockClear();
      Object.assign(context.config, {
        EVENT_CALENDAR_PUBLICATION_MODE: 'workspace',
        WORKSPACE_CONNECTOR_BASE_URL: 'https://workspace.example',
        WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://identity.example/realms/test',
        WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'workspace-api',
        WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'events-test',
        WORKSPACE_CONNECTOR_INSTALLATION_ID: 'test-installation',
        workspaceConnectorOidcClientSecret: 'test-client-secret'
      });
      markEventCalendarPublicationDirty(db, {
        scopeId: SCOPE_ID,
        calendarId: 'events',
        updatedAt: '2026-08-06T22:45:59.000Z'
      });
      serviceCall.mockImplementation(async (request: PluginServiceCallInput) => {
        if (
          request.serviceId === WORKSPACE_CONNECTOR_PROJECTION_SERVICE_ID
          && request.method === WORKSPACE_CONNECTOR_PROJECTION_REPLACE_METHOD
        ) {
          return completedSubgroup();
        }
        throw new Error(`Unexpected service ${request.serviceId}.${request.method}.`);
      });
      const retryActions = await hooks.onPluginJob?.({
        pluginId: EVENTS_PLUGIN_ID,
        scopeId: SCOPE_ID,
        groupId: 'group-1',
        groupWid: 'announcement@g.us',
        receivedAt: new Date('2026-08-06T22:46:00.000Z'),
        jobName: EVENTS_JOBS.unplannedFinalization,
        payload: {
          eventId: EVENT_ID,
          generation: retryTwo?.generation,
          attempt: 2
        },
        runAt: new Date(retryTwo!.nextRunAt!)
      });
      const retryThree = getUnplannedEventFinalization(db, EVENT_ID);

      expect(retryActions).toContainEqual(expect.objectContaining({
        type: 'audit.record',
        action: 'events.unplanned.finalization_retry_scheduled'
      }));
      expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
        serviceId: WORKSPACE_CONNECTOR_PROJECTION_SERVICE_ID,
        method: WORKSPACE_CONNECTOR_PROJECTION_REPLACE_METHOD,
        scopeId: SCOPE_ID
      }));
      expect(retryThree).toMatchObject({
        generation: retryTwo?.generation,
        status: 'pending',
        attempt: 3,
        lastError: expect.stringContaining('getGroupInviteCode')
      });
      expect(queueAdd).toHaveBeenCalledWith('plugin.job', {
        type: 'plugin.job',
        payload: expect.objectContaining({
          pluginId: EVENTS_PLUGIN_ID,
          jobName: EVENTS_JOBS.unplannedFinalization,
          payload: {
            eventId: EVENT_ID,
            generation: retryTwo?.generation,
            attempt: 3
          }
        })
      }, expect.any(Object));

      queueAdd.mockClear();
      const staleActions = await hooks.onPluginJob?.({
        pluginId: EVENTS_PLUGIN_ID,
        scopeId: SCOPE_ID,
        receivedAt: new Date('2026-08-06T22:46:01.000Z'),
        jobName: EVENTS_JOBS.unplannedFinalization,
        payload: {
          eventId: EVENT_ID,
          generation: retryTwo?.generation,
          attempt: 2
        },
        runAt: new Date(retryTwo!.nextRunAt!)
      });

      expect(staleActions).toEqual([expect.objectContaining({
        type: 'audit.record',
        action: 'events.unplanned.finalization_skipped',
        metadataJson: expect.objectContaining({
          reason: 'event missing, completed, or stale finalization cursor'
        })
      })]);
      expect(getUnplannedEventFinalization(db, EVENT_ID)).toMatchObject({
        generation: retryTwo?.generation,
        attempt: 3,
        status: 'pending'
      });
      expect(queueAdd).not.toHaveBeenCalled();
    } finally {
      registry.closeAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('forwards the pending finalization when its first enqueue fails after exact-group resume', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unplanned-finalization-forward-'));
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
      const recoveryGeneration = 'recovery-generation-forward';
      const db = eventsDatabase(registry);
      insertEvent(db, {
        ...failedUnplannedEvent(),
        provisioningRecoveryGeneration: recoveryGeneration,
        provisioningRecoveryAttempt: 1,
        provisioningRecoveryNextRunAt: '2026-08-06T22:45:00.000Z'
      });
      seedRequiredCreator(db);
      const harness = enqueueFailureHarness({
        rootDir,
        registry,
        failedFinalizationEnqueues: 1
      });
      const hooks = createEventsHooks(harness.context, { recoverJobs: false });

      const actions = await hooks.onPluginJob?.(provisioningRecoveryJob(recoveryGeneration));

      expect(actions).toEqual([expect.objectContaining({
        type: 'audit.record',
        action: 'events.provisioning.recovery_finalization_forwarded',
        metadataJson: expect.objectContaining({
          eventId: EVENT_ID,
          subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
          attempt: 1,
          recoveryReason: 'initial finalization enqueue failed'
        })
      })]);
      expect(harness.finalizationAttempts).toEqual([2, 1]);
      expect(harness.serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
        COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
        COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
        COMMUNITY_SUBGROUPS_COMPLETE_METHOD
      ]);
      expect(getEvent(db, EVENT_ID)).toMatchObject({
        origin: 'unplanned',
        eventStatus: 'active',
        groupLifecycleStatus: 'poll_closed',
        calendarStatus: 'included',
        subgroupChatId: EXACT_SUBGROUP_CHAT_ID
      });
      expect(getUnplannedEventFinalization(db, EVENT_ID)).toMatchObject({
        scopeId: SCOPE_ID,
        status: 'pending',
        attempt: 1
      });
    } finally {
      registry.closeAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('propagates when forwarding the pending finalization also fails after exact-group resume', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'events-unplanned-finalization-reject-'));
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
      const recoveryGeneration = 'recovery-generation-reject';
      const db = eventsDatabase(registry);
      insertEvent(db, {
        ...failedUnplannedEvent(),
        provisioningRecoveryGeneration: recoveryGeneration,
        provisioningRecoveryAttempt: 1,
        provisioningRecoveryNextRunAt: '2026-08-06T22:45:00.000Z'
      });
      seedRequiredCreator(db);
      const harness = enqueueFailureHarness({
        rootDir,
        registry,
        failedFinalizationEnqueues: 2
      });
      const hooks = createEventsHooks(harness.context, { recoverJobs: false });

      await expect(
        hooks.onPluginJob?.(provisioningRecoveryJob(recoveryGeneration))
      ).rejects.toThrow('forwarded finalization enqueue failed');

      expect(harness.finalizationAttempts).toEqual([2, 1]);
      expect(harness.serviceCall.mock.calls.map(([request]) => request.method)).toEqual([
        COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD,
        COMMUNITY_SUBGROUPS_CONFIGURE_METHOD,
        COMMUNITY_SUBGROUPS_COMPLETE_METHOD
      ]);
      expect(getEvent(db, EVENT_ID)).toMatchObject({
        origin: 'unplanned',
        eventStatus: 'active',
        groupLifecycleStatus: 'poll_closed',
        calendarStatus: 'included',
        subgroupChatId: EXACT_SUBGROUP_CHAT_ID
      });
      expect(getUnplannedEventFinalization(db, EVENT_ID)).toMatchObject({
        scopeId: SCOPE_ID,
        status: 'pending',
        attempt: 1
      });
    } finally {
      registry.closeAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

function enqueueFailureHarness(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  failedFinalizationEnqueues: number;
}): {
  context: PluginRuntimeContext;
  serviceCall: ReturnType<typeof vi.fn>;
  finalizationAttempts: number[];
} {
  const finalizationAttempts: number[] = [];
  const queueAdd = vi.fn(async (_queueName: string, envelope: unknown) => {
    const job = (envelope as {
      payload?: {
        jobName?: string | undefined;
        payload?: { attempt?: number | undefined } | undefined;
      } | undefined;
    }).payload;
    if (job?.jobName !== EVENTS_JOBS.unplannedFinalization) {
      return;
    }
    finalizationAttempts.push(Number(job.payload?.attempt));
    if (finalizationAttempts.length <= input.failedFinalizationEnqueues) {
      throw new Error(finalizationAttempts.length === 1
        ? 'initial finalization enqueue failed'
        : 'forwarded finalization enqueue failed');
    }
  });
  const serviceCall = vi.fn(async (request: PluginServiceCallInput) => {
    if (request.method === COMMUNITY_SUBGROUPS_RECONCILE_CREATOR_METHOD) {
      return { created: configuredSubgroup() };
    }
    if (request.method === COMMUNITY_SUBGROUPS_CONFIGURE_METHOD) {
      return { created: configuredSubgroup() };
    }
    if (request.method === COMMUNITY_SUBGROUPS_COMPLETE_METHOD) {
      return completedSubgroup();
    }
    throw new Error(`Unexpected subgroup service method ${request.method}.`);
  });
  return {
    context: runtimeContext({
      rootDir: input.rootDir,
      registry: input.registry,
      queueAdd,
      serviceCall,
      resolveIdentityAddress: vi.fn(() => {
        throw new Error('Downstream WID rederivation must not be used.');
      }),
      resolveStableIdentityById: vi.fn().mockResolvedValue(identityAddressResolution(
        CANONICAL_CREATOR_WID,
        [CANONICAL_CREATOR_WID, STALE_CREATOR_WID],
        CANONICAL_CREATOR_WID,
        'Creator',
        CREATOR_IDENTITY_ID
      ))
    }),
    serviceCall,
    finalizationAttempts
  };
}

function configuredSubgroup() {
  return {
    chatId: EXACT_SUBGROUP_CHAT_ID,
    title: 'Bloco em Campo Base S',
    requiredCreator: requiredCreatorBinding,
    participants: {
      [CANONICAL_CREATOR_WID]: {
        statusCode: 200,
        message: 'membership confirmed',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed' as const
      }
    }
  };
}

const requiredCreatorBinding = {
  identityId: CREATOR_IDENTITY_ID,
  participantWid: CANONICAL_CREATOR_WID,
  evidenceDigest: 'a'.repeat(64)
};

function seedRequiredCreator(db: ReturnType<typeof eventsDatabase>): void {
  saveCreatedGroupParticipants(db, EVENT_ID, {
    [CANONICAL_CREATOR_WID]: {
      statusCode: 200,
      message: 'persisted creator checkpoint',
      isGroupCreator: false,
      isInviteV4Sent: false,
      requiredCreatorMembershipStatus: 'membership_confirmed'
    }
  }, requiredCreatorBinding);
}

function completedSubgroup() {
  return {
    created: {
      ...configuredSubgroup(),
      participants: {
        [CANONICAL_CREATOR_WID]: {
          statusCode: 200,
          message: 'added',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'membership_confirmed' as const
        }
      }
    },
    participantCount: 1
  };
}

function provisioningRecoveryJob(generation: string) {
  return {
    pluginId: EVENTS_PLUGIN_ID,
    scopeId: SCOPE_ID,
    groupId: 'group-1',
    groupWid: 'announcement@g.us',
    receivedAt: new Date('2026-08-06T22:45:01.000Z'),
    jobName: EVENTS_JOBS.provisioningRecovery,
    payload: {
      eventId: EVENT_ID,
      subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
      generation,
      attempt: 1
    },
    runAt: new Date('2026-08-06T22:45:00.000Z')
  };
}

function failedUnplannedEvent(): NewStoredEventRecord {
  return {
    id: EVENT_ID,
    scopeId: SCOPE_ID,
    groupId: 'group-1',
    groupWid: 'announcement@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    origin: 'unplanned',
    eventStatus: 'failed',
    groupLifecycleStatus: 'none',
    calendarStatus: 'hidden',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: CREATOR_IDENTITY_ID,
    actorWid: STALE_CREATOR_WID,
    actorLabel: 'Creator',
    announcementGroupWid: 'announcement@g.us',
    pollOptions: [],
    responseClasses: [],
    answers: {
      place: 'Campo Base S',
      style: 'Bloco',
      startDate: '2026-08-07',
      startTime: '10:00'
    },
    startsAt: '2026-08-07T09:00:00.000Z',
    startsAtUtc: '2026-08-07T09:00:00.000Z',
    timezone: 'Europe/Lisbon',
    localDate: '2026-08-07',
    localTime: '10:00',
    place: 'Campo Base S',
    closeAt: '2026-08-07T09:00:00.000Z',
    cleanupAt: '2026-08-09T09:00:00.000Z',
    groupTitle: 'Bloco em Campo Base S',
    calendarDurationMinutes: 240,
    calendarLocation: 'Campo Base S',
    subgroupChatId: EXACT_SUBGROUP_CHAT_ID,
    subgroupTitle: 'Bloco em Campo Base S',
    createdAt: '2026-08-06T22:44:00.000Z',
    updatedAt: '2026-08-06T22:44:00.000Z',
    error: 'Timed out waiting for the registered Baileys feature provider to become ready.'
  };
}

function runtimeContext(input: {
  rootDir: string;
  registry: ReturnType<typeof createPluginDatabaseRegistry>;
  queueAdd: ReturnType<typeof vi.fn>;
  serviceCall: ReturnType<typeof vi.fn>;
  resolveIdentityAddress: ReturnType<typeof vi.fn>;
  resolveStableIdentityById: ReturnType<typeof vi.fn>;
}): PluginRuntimeContext {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    eventsManifest.messageNamespace,
    eventsManifest.defaultMessages
  );
  const config = parseEventsConfig({
    enabled: true,
    timezone: 'Europe/Lisbon'
  });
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
    services: {
      call: <Output = unknown>(request: PluginServiceCallInput): Promise<Output> =>
        input.serviceCall(request) as Promise<Output>
    },
    queue: { add: input.queueAdd } as never,
    i18n,
    configFor: vi.fn().mockResolvedValue(config),
    enabledFor: vi.fn().mockResolvedValue(true),
    botCapabilitiesFor: vi.fn().mockResolvedValue(groupCapabilities()),
    communityGroupWidForScope: vi.fn().mockResolvedValue(PARENT_COMMUNITY_CHAT_ID),
    communityParentGroupWidForGroup: vi.fn().mockResolvedValue(undefined),
    resolveIdentityAddress: input.resolveIdentityAddress,
    resolveStableIdentityById: input.resolveStableIdentityById
  });
}

function groupCapabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}
