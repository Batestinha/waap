import { bindHostPluginJobs } from './testUtils';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../../../../src/platform/identity/groupParticipantIdentityEvidence';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginRuntimeContext } from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import { reconcileRequiredCommunitySubgroupCreator } from '../../../../src/platform/pluginRuntime/runtime/requiredCommunitySubgroupCreator';
import type {
  CommunitySubgroupLinkProbe,
  ManagedCommunitySubgroup,
  RequiredGroupCreatorAddClaim,
  RequiredGroupCreatorAddResult,
  TransportAdapter
} from '../../../../src/platform/transport/transportTypes';
import { replaceRejectedEventChildFromOperator } from '../../../../.cache/official-plugin-tests/community-events/src/legacyChildReplacement';
import { recoverEventProvisioningJobs } from '../../../../.cache/official-plugin-tests/community-events/src/hooks';
import {
  appendEventLog,
  authorizeClaimedRejectedEventChildDismantle,
  claimRejectedEventChildReplacement,
  eventsDatabase,
  getEvent,
  insertEvent,
  listCreatedGroupParticipants,
  resumeHaltedKnownChildEventProvisioning,
  saveCreatedGroupParticipants,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';
import {
  EVENTS_JOBS,
  EVENTS_PLUGIN_ID,
  eventsDatabases,
  eventsManifest
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import { runtimeContext } from './testUtils';

const originalChild = '120363429783989533@g.us';
const parentCommunity = '120363409858426692@g.us';
const generation = '11896713-cb69-47b3-b352-bbf024168904';
const haltedAt = '2026-08-11T11:40:37.541Z';
const operationId = '7a76b6de-b794-48f1-89be-47dbf23ad642';
const creatorIdentityId = 'cmryu47to00ijpe07k4sxeypk';
const creatorWid = '351900000001@s.whatsapp.net';

describe('rejected legacy event child replacement', () => {
  const roots: string[] = [];
  const registries: ReturnType<typeof createPluginDatabaseRegistry>[] = [];
  afterEach(() => {
    for (const registry of registries.splice(0)) registry.closeAll();
    for (const root of roots.splice(0)) {
      if (path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) || !path.basename(root).startsWith('events-replace-rejected-child-')) throw new Error('Unexpected fixture cleanup path');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dismantles only an exact unlinked child, preserves calendar truth, and schedules same-event replacement once', async () => {
    const harness = await createHarness();
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const dismantleManagedGroup = vi.fn().mockResolvedValue(successfulDismantle());
    const probeRejectedChildLink = vi.fn().mockResolvedValue(healthyProbe());
    const context = replacementContext(harness.registry, queueAdd, dismantleManagedGroup);

    const input = replacementInput(context, probeRejectedChildLink);
    const first = await replaceRejectedEventChildFromOperator(input);

    expect(first).toMatchObject({
      status: 'replacement_scheduled',
      rejectedSubgroupChatId: originalChild,
      enqueued: true,
      replayed: false
    });
    expect(probeRejectedChildLink).toHaveBeenCalledTimes(2);
    expect(dismantleManagedGroup).toHaveBeenCalledOnce();
    expect(dismantleManagedGroup).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      chatId: originalChild,
      reason: `replace rejected event subgroup (${operationId})`
    });
    const repaired = getEvent(harness.db, 'evt-988d96e9')!;
    expect(repaired).toMatchObject({
      eventStatus: 'failed',
      groupLifecycleStatus: 'none',
      calendarStatus: 'included',
      actorIdentityId: creatorIdentityId,
      provisioningRecoveryAttempt: 1,
      provisioningRecoveryNextRunAt: expect.any(String)
    });
    expect(repaired.subgroupChatId).toBeUndefined();
    expect(repaired.subgroupTitle).toBeUndefined();
    expect(repaired.provisioningRecoveryGeneration).not.toBe(generation);
    expect(repaired.provisioningRecoveryHaltedAt).toBeUndefined();
    expect(listCreatedGroupParticipants(harness.db, repaired.id)).toEqual([
      expect.objectContaining({
        identityId: creatorIdentityId,
        wid: creatorWid,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      })
    ]);
    await expectFreshChildUsesNewCreatorReceipt(harness.db, repaired.id);
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: {
            eventId: repaired.id,
            generation: repaired.provisioningRecoveryGeneration,
            attempt: 1
          }
        })
      }),
      expect.any(Object)
    );
    expect(resumeHaltedKnownChildEventProvisioning(harness.db, {
      eventId: repaired.id,
      scopeId: repaired.scopeId,
      subgroupChatId: originalChild,
      generation,
      attempt: 4,
      expectedHaltedAt: haltedAt,
      resumedAt: '2026-08-11T12:00:01.000Z'
    })).toBe(false);

    // Terminal operation replay is resolved before the lazy runtime probe.
    // This remains safe even if an external repair removed the historical
    // participant checkpoint after the replacement transaction committed.
    harness.db.run('DELETE FROM event_group_participants WHERE event_id = ?', repaired.id);
    const replay = await replaceRejectedEventChildFromOperator(input);
    expect(replay).toMatchObject({
      status: 'replacement_scheduled',
      replacementGeneration: repaired.provisioningRecoveryGeneration,
      replayed: true
    });
    expect(probeRejectedChildLink).toHaveBeenCalledTimes(2);
    expect(dismantleManagedGroup).toHaveBeenCalledOnce();
  });

  it('refuses a linked or structurally unreadable child before fencing or dismantling', async () => {
    const harness = await createHarness();
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const dismantleManagedGroup = vi.fn();
    const linkedProbe = healthyProbe();
    linkedProbe.readyForMutation = false;
    linkedProbe.child.linkedParent = parentCommunity;
    linkedProbe.blockers = [{ code: 'child_linked_elsewhere', message: 'already linked' }];
    const context = replacementContext(harness.registry, queueAdd, dismantleManagedGroup);

    const result = await replaceRejectedEventChildFromOperator(
      replacementInput(context, vi.fn().mockResolvedValue(linkedProbe))
    );

    expect(result).toMatchObject({ status: 'rejected' });
    expect(dismantleManagedGroup).not.toHaveBeenCalled();
    expect(getEvent(harness.db, 'evt-988d96e9')).toMatchObject({
      groupLifecycleStatus: 'poll_closed',
      subgroupChatId: originalChild,
      provisioningRecoveryGeneration: generation,
      provisioningRecoveryAttempt: 4,
      provisioningRecoveryHaltedAt: haltedAt
    });
  });

  it('allows the rejected legacy child to be retired when only the required creator is missing', async () => {
    const harness = await createHarness('evt-creator-missing');
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const dismantleManagedGroup = vi.fn().mockResolvedValue(successfulDismantle());
    const probe = healthyProbe();
    probe.readyForMutation = false;
    probe.blockers = [{
      code: 'required_participant_missing',
      message: 'the event creator is absent from the rejected legacy child'
    }];
    probe.missingExpectedParticipantIdentityIds = [creatorIdentityId];
    const probeRejectedChildLink = vi.fn().mockResolvedValue(probe);
    const context = replacementContext(harness.registry, queueAdd, dismantleManagedGroup);

    const result = await replaceRejectedEventChildFromOperator(
      replacementInput(context, probeRejectedChildLink, 'evt-creator-missing')
    );

    expect(result).toMatchObject({ status: 'replacement_scheduled', enqueued: true });
    expect(probeRejectedChildLink).toHaveBeenCalledTimes(2);
    expect(dismantleManagedGroup).toHaveBeenCalledOnce();
    expect(getEvent(harness.db, 'evt-creator-missing')).toMatchObject({
      eventStatus: 'failed',
      groupLifecycleStatus: 'none',
      calendarStatus: 'included',
      provisioningRecoveryAttempt: 1
    });
  });

  it('keeps the exact child fenced when dismantle fails and does not enqueue replacement', async () => {
    const harness = await createHarness();
    const queueAdd = vi.fn().mockResolvedValue(undefined);
    const dismantleManagedGroup = vi.fn().mockResolvedValue({
      ...successfulDismantle(),
      left: false,
      managementMarkedLeft: false,
      steps: [],
      leaveFailed: 'temporary provider failure'
    });
    const context = replacementContext(harness.registry, queueAdd, dismantleManagedGroup);

    const result = await replaceRejectedEventChildFromOperator(
      replacementInput(context, vi.fn().mockResolvedValue(healthyProbe()))
    );

    expect(result).toMatchObject({ status: 'dismantle_failed' });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(getEvent(harness.db, 'evt-988d96e9')).toMatchObject({
      eventStatus: 'failed',
      groupLifecycleStatus: 'cleanup_failed',
      calendarStatus: 'included',
      subgroupChatId: originalChild
    });
    expect(getEvent(harness.db, 'evt-988d96e9')).not.toHaveProperty('provisioningRecoveryGeneration');
  });

  it('restores the exact halted checkpoint when the final safety probe observes a delayed link', async () => {
    const harness = await createHarness('evt-delayed-link');
    const linkedProbe = healthyProbe();
    linkedProbe.readyForMutation = false;
    linkedProbe.child.linkedParent = parentCommunity;
    linkedProbe.blockers = [{ code: 'child_linked_elsewhere', message: 'delayed link landed' }];
    const probe = vi.fn()
      .mockResolvedValueOnce(healthyProbe())
      .mockResolvedValueOnce(linkedProbe);
    const dismantleManagedGroup = vi.fn();
    const context = replacementContext(
      harness.registry,
      vi.fn().mockResolvedValue(undefined),
      dismantleManagedGroup
    );

    const input = replacementInput(context, probe, 'evt-delayed-link');
    const result = await replaceRejectedEventChildFromOperator(input);

    expect(result).toMatchObject({ status: 'rejected' });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(dismantleManagedGroup).not.toHaveBeenCalled();
    expect(getEvent(harness.db, 'evt-delayed-link')).toMatchObject({
      eventStatus: 'failed',
      groupLifecycleStatus: 'poll_closed',
      calendarStatus: 'included',
      subgroupChatId: originalChild,
      provisioningRecoveryGeneration: generation,
      provisioningRecoveryAttempt: 4,
      provisioningRecoveryHaltedAt: haltedAt
    });
    const replay = await replaceRejectedEventChildFromOperator(input);
    expect(replay).toMatchObject({ status: 'rejected' });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(dismantleManagedGroup).not.toHaveBeenCalled();
  });

  it('replays a crash after dismantle authorization without probing an already-absent old child', async () => {
    const harness = await createHarness('evt-authorized-crash');
    const expectation = replacementInput(
      replacementContext(harness.registry, vi.fn(), vi.fn()),
      vi.fn(),
      'evt-authorized-crash'
    );
    const claimed = claimRejectedEventChildReplacement(harness.db, {
      ...expectation,
      claimedAt: '2026-08-11T12:00:00.000Z',
      leaseExpiresAt: '2026-08-11T12:00:01.000Z'
    });
    expect(claimed.status).toBe('claimed');
    if (claimed.status !== 'claimed') {
      throw new Error('expected replacement claim');
    }
    expect(authorizeClaimedRejectedEventChildDismantle(harness.db, {
      ...expectation,
      claim: claimed.claim,
      authorizedAt: '2026-08-11T12:00:00.500Z',
      probe: { readyForMutation: true, childLinkedParent: null }
    })).toBe(true);

    const probe = vi.fn().mockRejectedValue(new Error('old child is already absent'));
    const dismantleManagedGroup = vi.fn().mockResolvedValue({
      ...successfulDismantle(),
      alreadyAbsent: true,
      left: false,
      managementMarkedLeft: false
    });
    const context = replacementContext(
      harness.registry,
      vi.fn().mockResolvedValue(undefined),
      dismantleManagedGroup
    );
    const replay = await replaceRejectedEventChildFromOperator({
      ...replacementInput(context, probe, 'evt-authorized-crash'),
      now: new Date('2026-08-11T12:00:02.000Z')
    });

    expect(replay).toMatchObject({ status: 'replacement_scheduled', replayed: true });
    expect(probe).not.toHaveBeenCalled();
    expect(dismantleManagedGroup).toHaveBeenCalledOnce();
    expect(getEvent(harness.db, 'evt-authorized-crash')?.subgroupChatId).toBeUndefined();
  });

  it('accepts the exact legacy operator-resume failure shape only behind the fresh safety probes', async () => {
    const harness = await createHarness('evt-live-shaped-legacy');
    harness.db.run(
      `DELETE FROM event_logs
        WHERE event_id = ? AND action = 'events.provisioning.operator_required'`,
      'evt-live-shaped-legacy'
    );
    appendEventLog(harness.db, {
      eventId: 'evt-live-shaped-legacy',
      action: 'events.provisioning.operator_required',
      metadata: {
        subgroupChatId: originalChild,
        generation,
        attempt: 4,
        source: 'operator_resume',
        recoveryDisposition: 'operator_required',
        reason: 'legacy row omitted typed stage'
      }
    });
    const probe = vi.fn().mockResolvedValue(healthyProbe());
    const context = replacementContext(
      harness.registry,
      vi.fn().mockResolvedValue(undefined),
      vi.fn().mockResolvedValue(successfulDismantle())
    );

    const result = await replaceRejectedEventChildFromOperator(
      replacementInput(context, probe, 'evt-live-shaped-legacy')
    );

    expect(result).toMatchObject({ status: 'replacement_scheduled' });
    expect(probe).toHaveBeenCalledTimes(2);
    const claimLog = harness.db.get<{ metadata_json: string }>(
      `SELECT metadata_json FROM event_logs
        WHERE event_id = ?
          AND action = 'events.provisioning.legacy_child_replacement_claimed'
        ORDER BY rowid DESC LIMIT 1`,
      'evt-live-shaped-legacy'
    );
    expect(JSON.parse(claimLog!.metadata_json)).toMatchObject({
      failureEvidence: 'legacy_operator_resume_stage_unavailable'
    });
  });

  it('rejects mismatched exact epoch and recovers a durable no-child cursor after enqueue loss', async () => {
    const mismatched = await createHarness('evt-mismatched');
    const mismatchDismantle = vi.fn();
    const mismatchContext = replacementContext(
      mismatched.registry,
      vi.fn().mockResolvedValue(undefined),
      mismatchDismantle
    );
    const mismatch = await replaceRejectedEventChildFromOperator({
      ...replacementInput(mismatchContext, vi.fn().mockResolvedValue(healthyProbe()), 'evt-mismatched'),
      expectedProvisioningAttempt: 5
    });
    expect(mismatch).toMatchObject({ status: 'rejected' });
    expect(mismatchDismantle).not.toHaveBeenCalled();

    const harness = await createHarness('evt-enqueue-loss');
    const queueAdd = vi.fn().mockRejectedValueOnce(new Error('redis unavailable'));
    const context = replacementContext(
      harness.registry,
      queueAdd,
      vi.fn().mockResolvedValue(successfulDismantle())
    );
    const result = await replaceRejectedEventChildFromOperator(
      replacementInput(context, vi.fn().mockResolvedValue(healthyProbe()), 'evt-enqueue-loss')
    );
    expect(result).toMatchObject({ status: 'replacement_scheduled', enqueued: false });

    queueAdd.mockResolvedValue(undefined);
    expect(await recoverEventProvisioningJobs(context, {
      now: new Date('2026-08-11T12:00:02.000Z')
    })).toBe(1);
    expect(queueAdd).toHaveBeenLastCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          jobName: EVENTS_JOBS.provisioningRecovery,
          payload: expect.objectContaining({
            eventId: 'evt-enqueue-loss',
            attempt: 1
          })
        })
      }),
      expect.any(Object)
    );
  });

  async function createHarness(eventId = 'evt-988d96e9') {
    const root = mkdtempSync(path.join(tmpdir(), 'events-replace-rejected-child-'));
    roots.push(root);
    await migratePluginDatabases({
      rootDir: root,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
    });
    const registry = createPluginDatabaseRegistry({
      rootDir: root,
      whatsAppAccountId: 'profile-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    registries.push(registry);
    const db = eventsDatabase(registry);
    insertEvent(db, failedRejectedEvent(eventId));
    saveCreatedGroupParticipants(db, eventId, {
      [creatorWid]: {
        statusCode: 200,
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed'
      }
    }, {
      identityId: creatorIdentityId,
      participantWid: creatorWid,
      evidenceDigest: '2347fb26e31de8845ce388550742f3753bda9b78df2e7134de446a601834a1b8'
    });
    appendEventLog(db, {
      eventId,
      action: 'events.provisioning.operator_required',
      metadata: {
        subgroupChatId: originalChild,
        generation,
        attempt: 4,
        stage: 'link_parent',
        recoveryDisposition: 'operator_required'
      }
    });
    return { root, registry, db };
  }
});

function replacementContext(
  registry: ReturnType<typeof createPluginDatabaseRegistry>,
  queueAdd: ReturnType<typeof vi.fn>,
  dismantleManagedGroup: ReturnType<typeof vi.fn>
): PluginRuntimeContext {
  return bindHostPluginJobs({
    ...runtimeContext({ pluginId: EVENTS_PLUGIN_ID, manifest: eventsManifest }),
    databases: registry,
    queue: { add: queueAdd } as never,
    dismantleManagedGroup
  });
}

function replacementInput(
  context: PluginRuntimeContext,
  probeRejectedChildLink: () => Promise<CommunitySubgroupLinkProbe>,
  eventId = 'evt-988d96e9'
) {
  return {
    context,
    scopeId: 'scope-1',
    eventId,
    rejectedSubgroupChatId: originalChild,
    expectedUpdatedAt: haltedAt,
    expectedProvisioningGeneration: generation,
    expectedProvisioningAttempt: 4,
    expectedProvisioningHaltedAt: haltedAt,
    operationId,
    failureKind: 'community_link_rejected' as const,
    confirm: true as const,
    reason: 'Retire the WhatsApp-rejected legacy child and provision a fresh candidate.',
    actorWid: 'operator-console@system',
    actorLabel: 'Operator Console',
    expectedParentCommunityJid: parentCommunity,
    probeRejectedChildLink,
    now: new Date('2026-08-11T12:00:00.000Z')
  };
}

function healthyProbe(): CommunitySubgroupLinkProbe {
  const group = (jid: string, isCommunity: boolean) => ({
    requestedJid: jid,
    observedJid: jid,
    subject: isCommunity ? 'Topo & Maré' : 'Event group',
    isCommunity,
    isCommunityAnnounce: false,
    linkedParent: null,
    addressingMode: 'lid',
    joinApprovalMode: false,
    participants: [],
    botParticipantJid: 'bot@s.whatsapp.net',
    botIsAdmin: true,
    botIsSuperAdmin: true,
    metadataError: null
  });
  return {
    observedAt: '2026-08-11T12:00:00.000Z',
    childGroupJid: originalChild,
    parentCommunityJid: parentCommunity,
    readyForMutation: true,
    blockers: [],
    child: group(originalChild, false),
    parent: group(parentCommunity, true),
    expectedParticipantIdentities: [{
      identityId: creatorIdentityId,
      evidenceDigest: '2347fb26e31de8845ce388550742f3753bda9b78df2e7134de446a601834a1b8',
      providerJid: creatorWid
    }],
    missingExpectedParticipantIdentityIds: [],
    pendingInviteV4: { serverQueryable: false, source: 'client_store_only' }
  };
}

async function expectFreshChildUsesNewCreatorReceipt(
  db: ReturnType<typeof eventsDatabase>,
  eventId: string
): Promise<void> {
  const persisted = listCreatedGroupParticipants(db, eventId)[0]!;
  const evidence = buildGroupParticipantIdentityEvidence({
    identityId: creatorIdentityId,
    canonicalWid: creatorWid,
    providerTargets: {
      baileys: creatorWid,
      whatsmeow: '118000720031768@lid'
    },
    correlationWids: [creatorWid, '118000720031768@lid']
  });
  const identities = {
    resolveGroupParticipantEvidenceByIdentityId: vi.fn().mockResolvedValue(evidence),
    correlateGroupParticipantEvidence: vi.fn((values: readonly typeof evidence[], observation: { jid: string }) => {
      const match = values.find((value) => value.correlationWids.includes(observation.jid));
      if (!match) {
        throw new Error(`uncorrelated ${observation.jid}`);
      }
      return match;
    })
  };
  const claim = vi.fn().mockResolvedValue({
    status: 'claimed_pre_execute',
    creatorIdentityId,
    providerWid: '118000720031768@lid',
    claimToken: 'fresh-child-token'
  } satisfies RequiredGroupCreatorAddClaim);
  const clear = vi.fn().mockResolvedValue({ childGroupJid: 'replacement-child@g.us', participants: [] });
  let creatorPresent = false;
  const add = vi.fn(async () => {
    creatorPresent = true;
    return {
      creatorIdentityId,
      providerWid: '118000720031768@lid',
      status: 'added',
      isInviteV4Sent: false,
      replayed: false
    } satisfies RequiredGroupCreatorAddResult;
  });
  const transport = {
    getGroupParticipants: vi.fn(async () => creatorPresent
      ? [{ wid: '118000720031768@lid', isAdmin: false, isSuperAdmin: false }]
      : []),
    claimRequiredGroupCreatorAdd: claim,
    clearCommunityPendingInviteV4Participants: clear,
    addRequiredGroupCreatorOnce: add
  } as unknown as TransportAdapter;
  const created: ManagedCommunitySubgroup = {
    chatId: 'replacement-child@g.us',
    title: 'Replacement child',
    requiredCreator: {
      identityId: creatorIdentityId,
      participantWid: creatorWid,
      evidenceDigest: evidence.evidenceDigest
    },
    participants: {
      [creatorWid]: {
        isGroupCreator: persisted.isGroupCreator,
        isInviteV4Sent: persisted.isInviteV4Sent,
        requiredCreatorMembershipStatus: persisted.requiredCreatorMembershipStatus!
      }
    }
  };

  const result = await reconcileRequiredCommunitySubgroupCreator(transport, identities, created);

  expect(result.status).toBe('present');
  expect(claim).toHaveBeenCalledWith(
    created.chatId,
    evidence,
    expect.any(String),
    'create_or_rearm'
  );
  expect(clear).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledOnce();
}

function successfulDismantle() {
  return {
    chatId: originalChild,
    removedWids: [],
    failedRemovals: [],
    archiveReplay: {
      chatId: originalChild,
      fetched: 0,
      considered: 0,
      archived: 0,
      skipped: 0,
      skippedReasons: {}
    },
    steps: [{ name: 'leaveGroup' as const, status: 'succeeded' as const }],
    communityUnlinked: false,
    left: true,
    chatDeleted: false,
    managementMarkedLeft: true
  };
}

function failedRejectedEvent(id: string): NewStoredEventRecord {
  return {
    id,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'failed',
    groupLifecycleStatus: 'poll_closed',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: creatorIdentityId,
    actorWid: '351900000001@c.us',
    actorLabel: 'Diogo',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'poll-evt-988d96e9',
    pollQuestion: "Bloco em 'Praia da Califórnia': terça-feira, 11-08-26",
    pollOptions: [{ id: 'going', label: 'Sim', responseClassId: 'event_group_member' }],
    responseClasses: [{
      id: 'event_group_member',
      label: 'Attending',
      includeInEventGroup: true,
      includeInAttendanceCount: true
    }],
    answers: { place: 'Praia da Califórnia', style: 'Bloco', startDate: '2026-08-11' },
    startsAt: '2026-08-11T16:00:00.000Z',
    timezone: 'Europe/Lisbon',
    closeAt: '2026-08-11T01:01:00.000Z',
    cleanupAt: '2026-08-13T16:00:00.000Z',
    groupTitle: "Bloco em 'Praia da Califórnia': terça-feira, 11-08-26",
    subgroupChatId: originalChild,
    subgroupTitle: "Bloco em 'Praia da Califórnia': terça-feira, 11-08-26",
    calendarDurationMinutes: 180,
    calendarLocation: 'Praia da Califórnia',
    provisioningRecoveryGeneration: generation,
    provisioningRecoveryAttempt: 4,
    provisioningRecoveryHaltedAt: haltedAt,
    createdAt: '2026-08-11T01:01:36.000Z',
    updatedAt: haltedAt
  };
}
