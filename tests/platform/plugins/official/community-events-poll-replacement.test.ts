import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../fixtures/historicalDatabase';
import {
  eventsDatabases,
  eventsManifest,
  EVENTS_PLUGIN_ID
} from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import { registerDoasServices } from '../../../fixtures/retired-doas/service';
import { MockTransportAdapter } from '../../../support/transportTypes';
import { TransportDeliveryError } from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/transport-errors';
import {
  eventPollReplacementPublishIdempotencyKey,
  releaseEligibleEventPollReplacementReceipts,
  runEventPollReplacement
} from '../../../../.cache/official-plugin-tests/community-events/src/pollReplacement';
import { eventAttendanceLifecycleRequest } from '../../../../.cache/official-plugin-tests/community-events/src/attendanceLifecycle';
import {
  POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
  POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
  type PollAssistantLifecycleEnsureInput
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/lifecycleServiceApi';
import {
  abortEventPollReplacement,
  beginEventPollReplacement,
  beginEventQuestionKeyRename,
  claimEventPollReplacementPublication,
  claimEventAnnouncementDelivery,
  claimInitialEventPreCreateProvisioningAttempt,
  eventPollReplacementReceiptReleaseEligible,
  eventsDatabase,
  getEvent,
  getEventAnnouncementDeliveryClaim,
  getEventEditRepair,
  getEventPollReplacement,
  getOpenEventByEquivalentPoll,
  hasActiveEventPollReplacement,
  insertEvent,
  listEventAnnouncementMessages,
  listPendingEventPollReplacements,
  listVotes,
  markEventCancelled,
  markEventClosed,
  markEventPollReplacementPublicationStarted,
  markUnclaimedEventPreCreateProvisioningMissed,
  markEventPollReplacementPublished,
  recordEventAnnouncementMessage,
  replaceVotesForOpenPollGeneration,
  swapPublishedEventPollReplacement,
  upsertVote,
  upsertVoteForOpenPollGeneration,
  type EventPollReplacementTarget,
  type NewStoredEventRecord
} from '../../../../.cache/official-plugin-tests/community-events/src/store';

const roots: string[] = [];
const registries: PluginDatabaseRegistry[] = [];

afterEach(() => {
  for (const registry of registries.splice(0)) {
    registry.closeAll();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('community event open-poll replacement', () => {
  it('is authorized to retain its deterministic DOAS receipt through the replacement crash window', async () => {
    const transport = new MockTransportAdapter();
    const registration = registerDoasServices({
      platform: { transport },
      audit: { record: vi.fn().mockResolvedValue(undefined) },
      enabledFor: vi.fn().mockResolvedValue(true),
      configFor: vi.fn().mockResolvedValue({ enabled: true }),
      coveredGroupsForUnit: vi.fn().mockResolvedValue([{
        unitId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'announce@g.us',
        managementMode: 'MANAGE'
      }])
    } as never)[0]!;
    const publish = registration.methods.find((method) => method.name === 'publish')!;

    await expect(publish.handler({
      groupWid: 'announce@g.us',
      question: 'Edited event?',
      options: ['Going', 'Not going'],
      idempotencyKey: 'community-events:poll-replacement:evt-1:2:test',
      sourcePluginId: EVENTS_PLUGIN_ID,
      historyHoldOwner: EVENTS_PLUGIN_ID
    } as never, {
      callerPluginId: EVENTS_PLUGIN_ID,
      callerOwnedData: eventsManifest.ownedData,
      providerPluginId: 'official.doas',
      serviceId: 'official.doas.poll.v1',
      method: 'publish',
      unitId: 'scope-1',
      groupWid: 'announce@g.us',
      actorIdentityId: 'identity-editor',
      actorWid: 'editor@c.us'
    } as never)).resolves.toMatchObject({ messageId: expect.any(String) });
  });

  it('publishes, atomically swaps the same event id, resets votes, and retires captured artifacts', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const oldHint = recordEventAnnouncementMessage(db, {
      eventId: event.id,
      scopeId: event.scopeId,
      kind: 'calendar_hint',
      deliveryKey: 'initial',
      chatId: 'announce@g.us',
      messageId: 'old-hint'
    });
    upsertVote(db, event.id, vote('old-poll'));
    beginReplacement(db, event);
    const servicesCall = absentThenPublish({ messageId: 'new-poll' });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const deleteMessage = vi.fn().mockResolvedValue(undefined);

    const result = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: 'replace-1',
      deleteMessage,
      now: new Date('2099-01-01T00:00:00.000Z')
    });

    expect(result).toMatchObject({ status: 'completed', retirementPending: false });
    expect(getEvent(db, event.id)).toMatchObject({
      id: event.id,
      pollWaMsgId: 'new-poll',
      pollGeneration: 2,
      groupTitle: 'Trad in Cascais'
    });
    expect(listVotes(db, event.id)).toEqual([]);
    expect(getOpenEventByEquivalentPoll(db, 'old-poll')).toBeUndefined();
    expect(getOpenEventByEquivalentPoll(db, 'new-poll')?.id).toBe(event.id);
    expect(deleteMessage).toHaveBeenCalledWith('old-poll');
    expect(deleteMessage).toHaveBeenCalledWith('old-hint');
    expect(listEventAnnouncementMessages(db, event.id)).toEqual([
      expect.objectContaining({ kind: 'poll', messageId: 'new-poll', deliveryKey: 'replace-1' })
    ]);
    expect(listEventAnnouncementMessages(db, event.id, { includeDeleted: true }))
      .toContainEqual(expect.objectContaining({ id: oldHint.id, deletedAt: expect.any(String) }));
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
    expect(getEventPollReplacement(db, 'replace-1')?.receiptReleasedAt).toBeUndefined();
    expect(getEventEditRepair(db, 'replace-1')).toMatchObject({
      eventId: event.id,
      status: 'pending',
      expectedEventUpdatedAt: getEvent(db, event.id)?.updatedAt
    });
    expect(servicesCall).toHaveBeenCalledWith(expect.objectContaining({
      method: 'publish',
      input: expect.objectContaining({ historyHoldOwner: EVENTS_PLUGIN_ID })
    }));
  });

  it('atomically checkpoints the swapped revision with frozen announcement and repair intents', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db, {
      subgroupChatId: 'bound-event@g.us',
      subgroupTitle: 'Bouldering in Sintra'
    });
    const replacement = beginReplacement(db, event, {
      target: {
        announcementIntent: {
          scopeId: event.scopeId,
          kind: 'event_edit',
          deliveryKey: 'replace-presentation',
          chatId: 'announce@g.us',
          text: 'Frozen edit announcement',
          idempotencyKey: `community-events:event_edit:${event.id}:replace-presentation`
        },
        repairIntent: {
          operationId: 'replace-presentation',
          scopeId: event.scopeId,
          subgroupChatId: 'bound-event@g.us',
          targetGroupTitle: 'Trad in Cascais',
          calendarId: 'events',
          announcementDeliveryKey: 'replace-presentation',
          calendarHintDeliveryKey: 'replace-presentation',
          calendarHintLocale: 'pt-PT'
        }
      },
      operationId: 'replace-presentation'
    });
    markEventPollReplacementPublished(db, {
      operationId: replacement.operationId,
      messageId: 'published-presentation-poll',
      publishedAt: '2099-01-01T00:00:01.000Z'
    });

    const swapped = swapPublishedEventPollReplacement(db, {
      operationId: replacement.operationId,
      swappedAt: '2099-01-01T00:00:02.000Z'
    });

    expect(swapped.event).toMatchObject({
      id: event.id,
      pollWaMsgId: 'published-presentation-poll',
      pollGeneration: 2,
      groupTitle: 'Trad in Cascais',
      subgroupTitle: 'Trad in Cascais'
    });
    expect(getEventEditRepair(db, replacement.operationId)).toMatchObject({
      eventId: event.id,
      expectedEventUpdatedAt: swapped.event.updatedAt,
      subgroupChatId: 'bound-event@g.us',
      targetGroupTitle: 'Trad in Cascais',
      announcementDeliveryKey: replacement.operationId,
      calendarHintDeliveryKey: replacement.operationId,
      calendarHintLocale: 'pt-PT',
      status: 'pending'
    });
    expect(getEventAnnouncementDeliveryClaim(
      db,
      event.id,
      'event_edit',
      replacement.operationId
    )).toMatchObject({
      status: 'pending',
      text: 'Frozen edit announcement',
      idempotencyKey: `community-events:event_edit:${event.id}:${replacement.operationId}`
    });
  });

  it('keeps a failed publication durable and resumes it with the same idempotency key', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    const publish = vi.fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce({ messageId: 'recovered-poll' });
    const servicesCall = pollService({ publish });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const first = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    expect(first).toMatchObject({ status: 'pending', error: 'provider unavailable' });
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');
    expect(listPendingEventPollReplacements(db, new Date('2099-01-01T00:01:00.000Z')))
      .toContainEqual(expect.objectContaining({ operationId: replacement.operationId }));

    const second = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:01:00.000Z')
    });
    expect(second).toMatchObject({ status: 'completed' });
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('recovered-poll');
    const keys = publish.mock.calls.map(([request]) => request.input.idempotencyKey);
    expect(keys).toEqual([replacement.publishIdempotencyKey, replacement.publishIdempotencyKey]);
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
  });

  it('completes the logical edit when retirement fails and retries retirement without republishing', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    const publish = vi.fn().mockResolvedValue({ messageId: 'new-poll' });
    const servicesCall = pollService({ publish });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const first = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockRejectedValue(new Error('revoke denied')),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    expect(first).toMatchObject({
      status: 'completed',
      retirementPending: true,
      retirementError: expect.stringContaining('revoke denied')
    });
    expect(getEvent(db, event.id)).toMatchObject({ pollWaMsgId: 'new-poll', pollGeneration: 2 });
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ historyHoldOwner: EVENTS_PLUGIN_ID })
    }));
    expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
      status: 'completed',
      retirementFailureCount: 1,
      retirementError: expect.stringContaining('revoke denied')
    });

    const earlyDelete = vi.fn().mockResolvedValue(undefined);
    const early = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: earlyDelete,
      now: new Date('2099-01-01T00:00:04.999Z')
    });
    expect(early).toMatchObject({ status: 'completed', retirementPending: true });
    expect(earlyDelete).not.toHaveBeenCalled();

    const dueDelete = vi.fn().mockResolvedValue(undefined);
    const second = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: dueDelete,
      now: new Date('2099-01-01T00:00:05.000Z')
    });
    expect(second).toMatchObject({ status: 'completed', retirementPending: false });
    expect(dueDelete).toHaveBeenCalledWith('old-poll');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
    expect(getEventPollReplacement(db, replacement.operationId)?.receiptReleasedAt).toBeUndefined();
  });

  it('resumes a persisted publication receipt without calling DOAS again and retains its history hold', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    markEventPollReplacementPublished(db, {
      operationId: replacement.operationId,
      messageId: 'persisted-poll',
      publishedAt: '2099-01-01T00:00:01.000Z'
    });
    const publish = vi.fn();
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const result = await runEventPollReplacement({
      context: {
        services: { call: publish } as never,
        releasePollSendReceipt
      },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:02.000Z')
    });

    expect(result).toMatchObject({ status: 'completed', retirementPending: false });
    expect(publish).not.toHaveBeenCalled();
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'persisted-poll',
      pollGeneration: 2
    });
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
    expect(getEventPollReplacement(db, replacement.operationId)?.receiptReleasedAt).toBeUndefined();
  });

  it('recovers a send whose response was lost by reconciling its held receipt without publishing twice', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    let sent = false;
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        return sent
          ? {
              status: 'found',
              providerId: 'whatsmeow',
              messageId: 'sent-before-crash',
              acceptedAt: '2099-01-01T00:00:00.500Z'
            }
          : { status: 'absent', providerId: 'whatsmeow' };
      }
      sent = true;
      throw new Error('connection dropped after send');
    });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const interrupted = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    expect(interrupted).toMatchObject({
      status: 'pending',
      error: 'connection dropped after send'
    });
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');

    const recovered = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:05.000Z')
    });
    expect(recovered).toMatchObject({ status: 'completed', retirementPending: false });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'sent-before-crash',
      pollGeneration: 2
    });
    expect(servicesCall.mock.calls.filter(([request]) => request.method === 'publish')).toHaveLength(1);
    expect(servicesCall.mock.calls.filter(([request]) => request.method === 'reconcilePoll'))
      .toHaveLength(2);
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
  });

  it('joins an anchored unknown provider claim with the same publish key after the local lease expires', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    anchorReplacement(db, replacement.operationId, '2099-01-01T00:00:00.000Z');
    const servicesCall = vi.fn().mockImplementation(async (request: {
      method: string;
      input: { idempotencyKey: string };
    }) => {
      if (request.method === 'reconcilePoll') {
        return { status: 'unknown', providerId: 'whatsmeow' };
      }
      expect(request.input.idempotencyKey).toBe(replacement.publishIdempotencyKey);
      return { messageId: 'joined-unknown-provider-poll' };
    });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const recovered = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:02:01.000Z')
    });

    expect(recovered).toMatchObject({ status: 'completed', retirementPending: false });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'joined-unknown-provider-poll',
      pollGeneration: 2
    });
    expect(servicesCall.mock.calls.map(([request]) => request.method))
      .toEqual(['reconcilePoll', 'publish']);
    expect(servicesCall).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'publish',
      input: expect.objectContaining({
        idempotencyKey: replacement.publishIdempotencyKey,
        historyHoldOwner: EVENTS_PLUGIN_ID
      })
    }));
  });

  it('converges concurrent runners through the authoritative idempotency claim', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    let providerState: 'idle' | 'sending' | 'found' = 'idle';
    let allowPublish!: () => void;
    let observePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      allowPublish = resolve;
    });
    const publishObserved = new Promise<void>((resolve) => {
      observePublish = resolve;
    });
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        if (providerState === 'sending') {
          return { status: 'unknown', providerId: 'whatsmeow' };
        }
        if (providerState === 'found') {
          return {
            status: 'found',
            providerId: 'whatsmeow',
            messageId: 'one-provider-poll',
            acceptedAt: '2099-01-01T00:00:00.500Z'
          };
        }
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      providerState = 'sending';
      observePublish();
      await publishGate;
      providerState = 'found';
      return { messageId: 'one-provider-poll' };
    });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const firstRun = runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    await publishObserved;

    const concurrentRun = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.100Z')
    });
    expect(concurrentRun).toMatchObject({
      status: 'pending',
      error: expect.stringContaining('already leased'),
      retryAt: new Date('2099-01-01T00:02:00.000Z')
    });
    expect(concurrentRun.replacement.failureCount).toBe(0);
    expect(servicesCall.mock.calls.filter(([request]) => request.method === 'reconcilePoll'))
      .toHaveLength(1);

    allowPublish();
    await expect(firstRun).resolves.toMatchObject({ status: 'completed' });
    await expect(runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:06.000Z')
    })).resolves.toMatchObject({ status: 'completed' });
    expect(servicesCall.mock.calls.filter(([request]) => request.method === 'publish'))
      .toHaveLength(1);
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'one-provider-poll',
      pollGeneration: 2
    });
    expect(getEventPollReplacement(db, replacement.operationId)?.status).toBe('completed');
  });

  it('prevents an expired claimant from invoking the provider after a successor takes the lease', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    let firstReconcile = true;
    const publish = vi.fn().mockResolvedValue({ messageId: 'successor-poll' });
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        if (firstReconcile) {
          firstReconcile = false;
          expect(claimEventPollReplacementPublication(db, {
            operationId: replacement.operationId,
            claimToken: 'successor-claim',
            now: '2099-01-01T00:02:00.000Z',
            leaseExpiresAt: '2099-01-01T00:04:00.000Z'
          })).toMatchObject({ publicationClaimToken: 'successor-claim' });
        }
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      return publish(request);
    });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const expired = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    expect(expired).toMatchObject({
      status: 'pending',
      retryAt: new Date('2099-01-01T00:04:00.000Z'),
      replacement: { failureCount: 0, publicationClaimToken: 'successor-claim' }
    });
    expect(publish).not.toHaveBeenCalled();

    await expect(runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:04:00.000Z')
    })).resolves.toMatchObject({ status: 'completed' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'successor-poll',
      pollGeneration: 2
    });
  });

  it('uses a live clock after slow reconciliation so an expired claimant yields to its successor', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    let liveNow = new Date('2099-01-01T00:00:00.000Z');
    let slowReconcile = true;
    const publish = vi.fn().mockResolvedValue({ messageId: 'successor-after-slow-reconcile' });
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        if (slowReconcile) {
          liveNow = new Date('2099-01-01T00:02:00.001Z');
        }
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      return publish(request);
    });
    const context = {
      services: { call: servicesCall } as never,
      releasePollSendReceipt: vi.fn().mockResolvedValue(true)
    };

    const expired = await runEventPollReplacement({
      context,
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      clock: () => liveNow
    });
    expect(expired).toMatchObject({
      status: 'pending',
      replacement: { failureCount: 0 }
    });
    expect(publish).not.toHaveBeenCalled();

    slowReconcile = false;
    await expect(runEventPollReplacement({
      context,
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      clock: () => liveNow
    })).resolves.toMatchObject({ status: 'completed' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'successor-after-slow-reconcile',
      pollGeneration: 2
    });
  });

  it('rechecks the activation deadline after slow reconciliation and never publishes across it', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event, {
      target: { closeAt: '2099-01-01T00:00:30.000Z' }
    });
    let liveNow = new Date('2099-01-01T00:00:00.000Z');
    const publish = vi.fn().mockResolvedValue({ messageId: 'too-late-poll' });
    const servicesCall = vi.fn().mockImplementation(async (request: { method: string }) => {
      if (request.method === 'reconcilePoll') {
        liveNow = new Date('2099-01-01T00:00:30.001Z');
        return { status: 'absent', providerId: 'whatsmeow' };
      }
      return publish(request);
    });

    const result = await runEventPollReplacement({
      context: {
        services: { call: servicesCall } as never,
        releasePollSendReceipt: vi.fn().mockResolvedValue(true)
      },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      clock: () => liveNow
    });

    expect(result).toMatchObject({ status: 'aborted' });
    expect(publish).not.toHaveBeenCalled();
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'old-poll',
      pollGeneration: 1,
      groupLifecycleStatus: 'poll_open'
    });
  });

  it('clears its exact attempt after definite non-delivery so an unavailable reconcile cannot wedge deadline abort', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    const publish = vi.fn().mockRejectedValue(new TransportDeliveryError(
      'transport rejected before send',
      'not_sent',
      'delivery_rejected'
    ));
    const servicesCall = pollService({ publish });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const rejected = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    expect(rejected).toMatchObject({ status: 'pending', error: 'transport rejected before send' });
    expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
      status: 'pending',
      failureCount: 1
    });
    expect(getEventPollReplacement(db, replacement.operationId)?.publicationStartedAt).toBeUndefined();
    expect(getEventPollReplacement(db, replacement.operationId)?.publicationClaimToken).toBeUndefined();

    const unavailableServices = vi.fn().mockRejectedValue(new Error('receipt authorization removed'));
    const expired = await runEventPollReplacement({
      context: {
        services: { call: unavailableServices } as never,
        releasePollSendReceipt
      },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-04T00:00:00.000Z')
    });
    expect(expired).toMatchObject({
      status: 'aborted',
      error: expect.stringContaining('before any provider attempt began')
    });
    expect(unavailableServices).not.toHaveBeenCalled();
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
  });

  it('caps a maximum-backoff core retry at the still-future poll close', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    db.run(
      'UPDATE event_poll_replacements SET failure_count = 99 WHERE operation_id = ?',
      replacement.operationId
    );
    const unavailable = vi.fn().mockRejectedValue(new Error('receipt store unavailable'));

    const result = await runEventPollReplacement({
      context: {
        services: { call: unavailable } as never,
        releasePollSendReceipt: vi.fn().mockResolvedValue(true)
      },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-03T08:59:30.000Z')
    });

    expect(result).toMatchObject({
      status: 'pending',
      retryAt: new Date('2099-01-03T09:00:00.000Z'),
      replacement: { failureCount: 100 }
    });
  });

  it('aborts without publishing when deadline reconciliation proves that no poll was sent', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    anchorReplacement(db, replacement.operationId, '2099-01-02T07:59:59.000Z');
    const publish = vi.fn();
    const servicesCall = pollService({ publish });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);

    const result = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-04T00:00:00.000Z')
    });

    expect(result).toMatchObject({
      status: 'aborted',
      retirementPending: false,
      error: expect.stringContaining('reconciliation proved no poll was sent')
    });
    expect(publish).not.toHaveBeenCalled();
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
  });

  it('aborts past the deadline without reconciliation when no provider attempt ever began', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    const result = await runEventPollReplacement({
      context: {},
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-04T00:00:00.000Z')
    });

    expect(result).toMatchObject({
      status: 'aborted',
      retirementPending: false,
      error: expect.stringContaining('before any provider attempt began')
    });
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
  });

  it('retires and releases a reconciled poll found only after its activation deadline', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    anchorReplacement(db, replacement.operationId, '2099-01-02T08:59:58.000Z');
    const publish = vi.fn();
    const reconcile = vi.fn().mockResolvedValue({
      status: 'found',
      providerId: 'whatsmeow',
      messageId: 'late-reconciled-poll',
      acceptedAt: '2099-01-02T08:59:59.000Z'
    });
    const servicesCall = pollService({ publish, reconcile });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const deleteMessage = vi.fn().mockResolvedValue(undefined);

    const result = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage,
      now: new Date('2099-01-04T00:00:00.000Z')
    });

    expect(result).toMatchObject({ status: 'aborted', retirementPending: false });
    expect(publish).not.toHaveBeenCalled();
    expect(deleteMessage).toHaveBeenCalledTimes(1);
    expect(deleteMessage).toHaveBeenCalledWith('late-reconciled-poll');
    expect(releasePollSendReceipt).toHaveBeenCalledWith(
      'announce@g.us',
      replacement.publishIdempotencyKey
    );
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');
    expect(listEventAnnouncementMessages(db, event.id)).toEqual([
      expect.objectContaining({ messageId: 'old-poll' })
    ]);
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
  });

  it('checkpoints and compensates a late publish success after a concurrent deadline abort', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);
    abortEventPollReplacement(db, {
      operationId: replacement.operationId,
      reason: 'concurrent reconciliation proved absent at the deadline',
      abortedAt: '2099-01-03T00:00:00.000Z'
    });

    const lateReceipt = markEventPollReplacementPublished(db, {
      operationId: replacement.operationId,
      messageId: 'late-publish-success',
      publishedAt: '2099-01-03T00:00:00.001Z'
    });
    expect(lateReceipt).toMatchObject({
      status: 'aborted',
      newPollWaMsgId: 'late-publish-success'
    });
    expect(lateReceipt.retiredAt).toBeUndefined();

    const deleteMessage = vi.fn().mockResolvedValue(undefined);
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const result = await runEventPollReplacement({
      context: { releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage,
      now: new Date('2099-01-03T00:00:01.000Z')
    });

    expect(result).toMatchObject({ status: 'aborted', retirementPending: false });
    expect(deleteMessage).toHaveBeenCalledTimes(1);
    expect(deleteMessage).toHaveBeenCalledWith('late-publish-success');
    expect(releasePollSendReceipt).toHaveBeenCalledWith(
      'announce@g.us',
      replacement.publishIdempotencyKey
    );
    expect(getEvent(db, event.id)?.pollWaMsgId).toBe('old-poll');
    expect(listEventAnnouncementMessages(db, event.id)).toEqual([
      expect.objectContaining({ messageId: 'old-poll' })
    ]);
  });

  it('aborts a published replacement that loses its activation CAS and retires only the unactivated poll', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    upsertVote(db, event.id, vote('old-poll'));
    const replacement = beginReplacement(db, event);
    const publish = vi.fn().mockImplementation(async () => {
      db.run(
        'UPDATE event_records SET updated_at = ? WHERE id = ?',
        '2099-01-01T00:00:00.500Z',
        event.id
      );
      return { messageId: 'unactivated-poll' };
    });
    const servicesCall = pollService({ publish });
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const deleteMessage = vi.fn().mockResolvedValue(undefined);

    const result = await runEventPollReplacement({
      context: { services: { call: servicesCall } as never, releasePollSendReceipt },
      db,
      operationId: replacement.operationId,
      deleteMessage,
      now: new Date('2099-01-01T00:00:00.000Z')
    });

    expect(result).toMatchObject({
      status: 'aborted',
      retirementPending: false,
      error: expect.stringContaining('changed before its replacement poll could be activated')
    });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'old-poll',
      pollGeneration: 1
    });
    expect(listVotes(db, event.id)).toHaveLength(1);
    expect(deleteMessage).toHaveBeenCalledTimes(1);
    expect(deleteMessage).toHaveBeenCalledWith('unactivated-poll');
    expect(releasePollSendReceipt).toHaveBeenCalledWith(
      'announce@g.us',
      replacement.publishIdempotencyKey
    );
    expect(listEventAnnouncementMessages(db, event.id)).toEqual([
      expect.objectContaining({ messageId: 'old-poll' })
    ]);
    expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
      status: 'aborted',
      retiredAt: expect.any(String),
      receiptReleasedAt: expect.any(String)
    });
    expect(hasActiveEventPollReplacement(db, event.id)).toBe(false);
  });

  it('releases generation N only after generation N+1 becomes authoritative', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const first = beginReplacement(db, event, { operationId: 'replace-1' });
    await runEventPollReplacement({
      context: {
        services: { call: absentThenPublish({ messageId: 'replacement-generation-2' }) } as never,
        releasePollSendReceipt
      },
      db,
      operationId: first.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:01.000Z')
    });
    expect(releasePollSendReceipt).not.toHaveBeenCalled();

    const generationTwo = getEvent(db, event.id)!;
    expect(getEventEditRepair(db, first.operationId)).toMatchObject({ status: 'pending' });
    expect(getEventEditRepair(db, first.operationId)?.subgroupChatId).toBeUndefined();
    const second = beginReplacement(db, generationTwo, {
      operationId: 'replace-2',
      createdAt: '2099-01-01T00:00:02.000Z'
    });
    await runEventPollReplacement({
      context: {
        services: { call: absentThenPublish({ messageId: 'replacement-generation-3' }) } as never,
        releasePollSendReceipt
      },
      db,
      operationId: second.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:03.000Z')
    });

    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'replacement-generation-3',
      pollGeneration: 3
    });
    expect(releasePollSendReceipt).toHaveBeenCalledTimes(1);
    expect(releasePollSendReceipt).toHaveBeenCalledWith(
      'announce@g.us',
      first.publishIdempotencyKey
    );
    expect(getEventPollReplacement(db, first.operationId)?.receiptReleasedAt)
      .toEqual(expect.any(String));
    expect(getEventPollReplacement(db, second.operationId)?.receiptReleasedAt).toBeUndefined();
  });

  it.each(['close', 'cancel'] as const)(
    'releases the authoritative receipt after terminal %s and durably retries release failures',
    async (terminalTransition) => {
      const { db } = await eventDatabase();
      const event = insertOpenEvent(db);
      const replacement = beginReplacement(db, event);
      const releasePollSendReceipt = vi.fn()
        .mockRejectedValueOnce(new Error('receipt store unavailable'))
        .mockResolvedValueOnce(true);
      await runEventPollReplacement({
        context: {
          services: { call: absentThenPublish({ messageId: 'terminal-poll' }) } as never,
          releasePollSendReceipt
        },
        db,
        operationId: replacement.operationId,
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        now: new Date('2099-01-01T00:00:01.000Z')
      });
      const completed = getEventPollReplacement(db, replacement.operationId)!;
      expect(eventPollReplacementReceiptReleaseEligible(db, completed)).toBe(false);
      expect(releasePollSendReceipt).not.toHaveBeenCalled();

      const current = getEvent(db, event.id)!;
      const terminalAt = '2099-01-01T00:01:00.000Z';
      const transitioned = terminalTransition === 'close'
        ? markEventClosed(db, {
            eventId: current.id,
            scopeId: current.scopeId,
            expectedUpdatedAt: current.updatedAt,
            closedAt: terminalAt
          })
        : markEventCancelled(db, {
            eventId: current.id,
            expectedUpdatedAt: current.updatedAt,
            cancelledAt: terminalAt,
            cancelledByWid: 'editor@c.us',
            cancelledByLabel: 'Editor'
          });
      expect(transitioned).toBe(true);
      expect(eventPollReplacementReceiptReleaseEligible(
        db,
        getEventPollReplacement(db, replacement.operationId)!
      )).toBe(true);

      const failed = await releaseEligibleEventPollReplacementReceipts({
        context: { releasePollSendReceipt },
        db,
        eventId: event.id,
        now: new Date(terminalAt)
      });
      expect(failed).toEqual([expect.objectContaining({
        operationId: replacement.operationId,
        failureCount: 1,
        retryAt: new Date('2099-01-01T00:01:05.000Z'),
        error: 'receipt store unavailable'
      })]);
      expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
        receiptReleaseFailureCount: 1,
        receiptReleaseError: 'receipt store unavailable',
        receiptReleaseNextAttemptAt: '2099-01-01T00:01:05.000Z'
      });

      await releaseEligibleEventPollReplacementReceipts({
        context: { releasePollSendReceipt },
        db,
        eventId: event.id,
        now: new Date('2099-01-01T00:01:04.999Z')
      });
      expect(releasePollSendReceipt).toHaveBeenCalledTimes(1);

      const retried = await releaseEligibleEventPollReplacementReceipts({
        context: { releasePollSendReceipt },
        db,
        eventId: event.id,
        now: new Date('2099-01-01T00:01:05.000Z')
      });
      expect(retried).toEqual([]);
      expect(releasePollSendReceipt).toHaveBeenCalledTimes(2);
      expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
        receiptReleasedAt: '2099-01-01T00:01:05.000Z',
        receiptReleaseFailureCount: 1
      });
    }
  );

  it('mutually fences in-flight announcement sends from edit and cancellation mutations', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    expect(claimEventAnnouncementDelivery(db, {
      eventId: event.id,
      scopeId: event.scopeId,
      kind: 'calendar_hint',
      deliveryKey: 'replacement-presentation',
      chatId: 'announce@g.us',
      text: 'Calendar hint for the current revision',
      idempotencyKey: 'hint-current-revision',
      expectedEventUpdatedAt: event.updatedAt,
      claimedAt: '2099-01-01T00:00:00.000Z'
    })).toBe('claimed');
    expect(() => beginReplacement(db, event)).toThrow(
      'changed before its poll replacement could begin'
    );
    expect(markEventCancelled(db, {
      eventId: event.id,
      expectedUpdatedAt: event.updatedAt,
      cancelledAt: '2099-01-01T00:00:01.000Z',
      cancelledByWid: 'editor@c.us',
      cancelledByLabel: 'Editor'
    })).toBe(false);

    const second = await eventDatabase();
    const secondEvent = insertOpenEvent(second.db);
    beginReplacement(second.db, secondEvent);
    expect(claimEventAnnouncementDelivery(second.db, {
      eventId: secondEvent.id,
      scopeId: secondEvent.scopeId,
      kind: 'calendar_hint',
      deliveryKey: 'stale-after-edit-started',
      chatId: 'announce@g.us',
      text: 'Stale calendar hint',
      idempotencyKey: 'hint-stale-revision',
      expectedEventUpdatedAt: secondEvent.updatedAt,
      claimedAt: '2099-01-01T00:00:00.000Z'
    })).toBe('already_claimed');
  });

  it('mutually fences profile question-key renames and poll replacement activation', async () => {
    const first = await eventDatabase();
    const firstEvent = insertOpenEvent(first.db);
    beginReplacement(first.db, firstEvent);
    expect(() => beginEventQuestionKeyRename(first.db, {
      operationId: 'rename-after-replacement',
      scopeId: firstEvent.scopeId,
      profileId: firstEvent.profileId,
      oldKey: 'style',
      newKey: 'discipline',
      oldProfileRevision: 'revision-1',
      newProfileRevision: 'revision-2',
      leaseExpiresAt: '2099-01-01T00:05:00.000Z',
      createdAt: '2099-01-01T00:00:00.000Z'
    })).toThrow('Poll replacement replace-1 is already in progress');

    const second = await eventDatabase();
    const secondEvent = insertOpenEvent(second.db);
    beginEventQuestionKeyRename(second.db, {
      operationId: 'rename-before-replacement',
      scopeId: secondEvent.scopeId,
      profileId: secondEvent.profileId,
      oldKey: 'style',
      newKey: 'discipline',
      oldProfileRevision: 'revision-1',
      newProfileRevision: 'revision-2',
      leaseExpiresAt: '2099-01-01T00:05:00.000Z',
      createdAt: '2099-01-01T00:00:00.000Z'
    });
    expect(() => beginReplacement(second.db, getEvent(second.db, secondEvent.id)!))
      .toThrow('changed before its poll replacement could begin');
  });

  it('fences close claims and votes from the old generation while replacement is active and after swap', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event);

    expect(claimInitialEventPreCreateProvisioningAttempt(db, {
      eventId: event.id,
      scopeId: event.scopeId,
      expectedUpdatedAt: event.updatedAt,
      generation: 'close-generation',
      attempt: 1,
      claimedAt: '2099-01-01T00:00:00.000Z'
    })).toBe(false);
    expect(upsertVoteForOpenPollGeneration(db, {
      eventId: event.id,
      pollWaMsgId: 'old-poll',
      pollGeneration: 1,
      vote: vote('old-poll')
    })).toBe(false);
    expect(markUnclaimedEventPreCreateProvisioningMissed(db, {
      eventId: event.id,
      scopeId: event.scopeId,
      expectedUpdatedAt: event.updatedAt,
      expectedCleanupAt: event.cleanupAt,
      reason: 'stale startup close',
      missedAt: '2099-01-01T00:00:00.000Z'
    })).toBe(false);
    expect(getEvent(db, event.id)?.eventStatus).toBe('active');

    await runEventPollReplacement({
      context: {
        services: { call: absentThenPublish({ messageId: 'new-poll' }) } as never,
        releasePollSendReceipt: vi.fn().mockResolvedValue(true)
      },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:01.000Z')
    });
    expect(replaceVotesForOpenPollGeneration(db, {
      eventId: event.id,
      pollWaMsgId: 'old-poll',
      pollGeneration: 1,
      votes: [vote('old-poll')]
    })).toBe(false);
    expect(listVotes(db, event.id)).toEqual([]);
  });

  it('activates replacement generations through Poll Assistant without legacy fallback', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    upsertVote(db, event.id, vote('old-poll'));
    const replacement = beginReplacement(db, event, { pollAssistant: true });
    const serviceCall = vi.fn(async (request: PluginServiceCallInput) => pollAssistantEnsureOutput(
      request,
      'pa-message-2'
    ));
    const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
    const deleteMessage = vi.fn().mockResolvedValue(undefined);

    const first = await runEventPollReplacement({
      context: {
        services: { call: serviceCall } as never,
        releasePollSendReceipt
      },
      db,
      operationId: replacement.operationId,
      deleteMessage,
      now: new Date('2099-01-01T00:00:00.000Z')
    });

    expect(first).toMatchObject({ status: 'completed' });
    expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: POLL_ASSISTANT_LIFECYCLE_SERVICE_ID,
      method: POLL_ASSISTANT_LIFECYCLE_ENSURE_METHOD,
      input: expect.objectContaining({
        sourceIdempotencyKey: `community-events:attendance:${event.id}:2`,
        presentationOwner: 'source_plugin'
      })
    }));
    const generationTwo = getEvent(db, event.id)!;
    expect(generationTwo).toMatchObject({
      pollWaMsgId: 'pa-message-2',
      pollGeneration: 2,
      attendanceLifecycle: {
        owner: 'poll_assistant',
        generation: 2,
        sourceIdempotencyKey: `community-events:attendance:${event.id}:2`,
        pollId: 'pa-poll-2',
        roundId: 'pa-round-2'
      }
    });
    expect(listVotes(db, event.id)).toEqual([]);
    expect(releasePollSendReceipt).not.toHaveBeenCalled();
    expect(deleteMessage).toHaveBeenCalledWith('old-poll');

    const secondReplacement = beginReplacement(db, generationTwo, {
      operationId: 'replace-2',
      pollAssistant: true,
      target: {
        pollQuestion: 'Sport in Ericeira?',
        closeAt: '2099-01-04T09:00:00.000Z',
        startsAt: '2099-01-04T11:00:00.000Z',
        startsAtUtc: '2099-01-04T11:00:00.000Z',
        cleanupAt: '2099-01-06T11:00:00.000Z'
      }
    });
    serviceCall.mockImplementation(async (request) => pollAssistantEnsureOutput(
      request,
      'pa-message-3'
    ));
    await expect(runEventPollReplacement({
      context: {
        services: { call: serviceCall } as never,
        releasePollSendReceipt
      },
      db,
      operationId: secondReplacement.operationId,
      deleteMessage,
      now: new Date('2099-01-01T00:01:00.000Z')
    })).resolves.toMatchObject({ status: 'completed' });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'pa-message-3',
      pollGeneration: 3,
      attendanceLifecycle: {
        owner: 'poll_assistant',
        generation: 3,
        sourceIdempotencyKey: `community-events:attendance:${event.id}:3`,
        pollId: 'pa-poll-3',
        roundId: 'pa-round-3'
      }
    });
    expect(serviceCall.mock.calls.every(([request]) =>
      request.serviceId === POLL_ASSISTANT_LIFECYCLE_SERVICE_ID
    )).toBe(true);
  });

  it('recovers an idempotent Poll Assistant replacement after publication is deferred', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event, { pollAssistant: true });
    const serviceCall = vi.fn()
      .mockImplementationOnce(async (request) => pollAssistantEnsureOutput(request, null, {
        roundStatus: 'publish_pending'
      }))
      .mockImplementationOnce(async (request) => pollAssistantEnsureOutput(request, 'pa-recovered'));

    const pending = await runEventPollReplacement({
      context: { services: { call: serviceCall } as never },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });
    expect(pending).toMatchObject({
      status: 'pending',
      error: 'Poll Assistant replacement publication is still pending.'
    });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'old-poll',
      pollGeneration: 1,
      attendanceLifecycle: { owner: 'legacy_events' }
    });
    expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
      status: 'pending',
      attendanceLifecycle: {
        owner: 'poll_assistant',
        pollId: 'pa-poll-2',
        roundId: 'pa-round-2'
      }
    });

    await expect(runEventPollReplacement({
      context: { services: { call: serviceCall } as never },
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:05.000Z')
    })).resolves.toMatchObject({ status: 'completed' });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'pa-recovered',
      pollGeneration: 2,
      attendanceLifecycle: { owner: 'poll_assistant' }
    });
    expect(serviceCall.mock.calls.map(([request]) =>
      (request.input as PollAssistantLifecycleEnsureInput).sourceIdempotencyKey
    )).toEqual([
      `community-events:attendance:${event.id}:2`,
      `community-events:attendance:${event.id}:2`
    ]);
  });

  it('keeps the old generation authoritative when Poll Assistant is unavailable', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event, { pollAssistant: true });

    const result = await runEventPollReplacement({
      context: {},
      db,
      operationId: replacement.operationId,
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      now: new Date('2099-01-01T00:00:00.000Z')
    });

    expect(result).toMatchObject({
      status: 'pending',
      error: 'Poll Assistant lifecycle service is unavailable for replacement publication.'
    });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'old-poll',
      pollGeneration: 1,
      attendanceLifecycle: { owner: 'legacy_events' }
    });
    expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
      status: 'pending',
      attendanceLifecycle: { owner: 'poll_assistant', generation: 2 }
    });
  });

  it('retires a terminal Poll Assistant replacement without swapping or falling back', async () => {
    const { db } = await eventDatabase();
    const event = insertOpenEvent(db);
    const replacement = beginReplacement(db, event, { pollAssistant: true });
    const deleteMessage = vi.fn().mockResolvedValue(undefined);
    const serviceCall = vi.fn(async (request: PluginServiceCallInput) =>
      pollAssistantEnsureOutput(request, 'pa-cancelled-message', {
        pollStatus: 'cancelled',
        roundStatus: 'cancelled'
      }));

    const result = await runEventPollReplacement({
      context: { services: { call: serviceCall } as never },
      db,
      operationId: replacement.operationId,
      deleteMessage,
      now: new Date('2099-01-01T00:00:00.000Z')
    });

    expect(result).toMatchObject({ status: 'aborted', retirementPending: false });
    expect(getEvent(db, event.id)).toMatchObject({
      pollWaMsgId: 'old-poll',
      pollGeneration: 1,
      attendanceLifecycle: { owner: 'legacy_events' }
    });
    expect(getEventPollReplacement(db, replacement.operationId)).toMatchObject({
      status: 'aborted',
      newPollWaMsgId: 'pa-cancelled-message',
      attendanceLifecycle: { owner: 'poll_assistant', generation: 2 }
    });
    expect(deleteMessage).toHaveBeenCalledWith('pa-cancelled-message');
    expect(deleteMessage).not.toHaveBeenCalledWith('old-poll');
  });
});

async function eventDatabase() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'event-poll-replacement-'));
  roots.push(rootDir);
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
  registries.push(registry);
  return { db: eventsDatabase(registry) };
}

function insertOpenEvent(
  db: ReturnType<typeof eventsDatabase>,
  overrides: Partial<NewStoredEventRecord> = {}
) {
  const event: NewStoredEventRecord = {
    id: 'evt-replace',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'community@g.us',
    profileId: 'climbing',
    profileRevision: 'revision-1',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorIdentityId: 'identity-creator',
    actorWid: 'creator@c.us',
    actorLabel: 'Creator',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'old-poll',
    pollGeneration: 1,
    pollQuestion: 'Old event?',
    pollOptions: [
      { id: 'going', label: 'Going', responseClassId: 'attending' },
      { id: 'not-going', label: 'Not going', responseClassId: 'not-attending' }
    ],
    responseClasses: [{
      id: 'attending',
      label: 'Attending',
      includeInEventGroup: true,
      includeInAttendanceCount: true
    }, {
      id: 'not-attending',
      label: 'Not attending',
      includeInEventGroup: false,
      includeInAttendanceCount: false
    }],
    answers: { place: 'Sintra', style: 'Bouldering' },
    startsAt: '2099-01-02T10:00:00.000Z',
    startsAtUtc: '2099-01-02T10:00:00.000Z',
    timezone: 'Europe/Lisbon',
    localDate: '2099-01-02',
    localTime: '10:00',
    place: 'Sintra',
    closeAt: '2099-01-02T08:00:00.000Z',
    cleanupAt: '2099-01-04T10:00:00.000Z',
    groupTitle: 'Bouldering in Sintra',
    calendarDurationMinutes: 180,
    calendarLocation: 'Sintra',
    createdAt: '2098-12-01T00:00:00.000Z',
    updatedAt: '2098-12-01T00:00:00.000Z',
    ...overrides
  };
  insertEvent(db, event);
  recordEventAnnouncementMessage(db, {
    eventId: event.id,
    scopeId: event.scopeId,
    kind: 'poll',
    deliveryKey: 'initial',
    chatId: 'announce@g.us',
    messageId: 'old-poll'
  });
  return getEvent(db, event.id)!;
}

function beginReplacement(
  db: ReturnType<typeof eventsDatabase>,
  event: ReturnType<typeof getEvent> extends infer T ? NonNullable<T> : never,
  options: {
    operationId?: string;
    createdAt?: string;
    target?: Partial<EventPollReplacementTarget>;
    pollAssistant?: boolean;
  } = {}
) {
  const operationId = options.operationId ?? 'replace-1';
  const target: EventPollReplacementTarget = {
    profileLabel: 'Climbing',
    profileRevision: 'revision-2',
    pollQuestion: 'Trad in Cascais?',
    pollOptions: [
      { id: 'going', label: 'Going', responseClassId: 'attending' },
      { id: 'not-going', label: 'Not going', responseClassId: 'not-attending' }
    ],
    responseClasses: [{
      id: 'attending',
      label: 'Attending',
      includeInEventGroup: true,
      includeInAttendanceCount: true
    }, {
      id: 'not-attending',
      label: 'Not attending',
      includeInEventGroup: false,
      includeInAttendanceCount: false
    }],
    answers: { place: 'Cascais', style: 'Trad' },
    startsAt: '2099-01-03T11:00:00.000Z',
    startsAtUtc: '2099-01-03T11:00:00.000Z',
    timezone: 'Europe/Lisbon',
    localDate: '2099-01-03',
    localTime: '11:00',
    place: 'Cascais',
    closeAt: '2099-01-03T09:00:00.000Z',
    cleanupAt: '2099-01-05T11:00:00.000Z',
    groupTitle: 'Trad in Cascais',
    calendarDurationMinutes: 240,
    calendarLocation: 'Cascais',
    allowMultipleAnswers: false,
    ...options.target
  };
  const attendanceRequest = options.pollAssistant
    ? eventAttendanceLifecycleRequest({
        eventId: event.id,
        generation: event.pollGeneration + 1,
        groupWid: event.announcementGroupWid ?? event.groupWid!,
        question: target.pollQuestion,
        options: target.pollOptions,
        allowMultipleAnswers: target.allowMultipleAnswers ?? false,
        closeAt: target.closeAt
      })
    : undefined;
  return beginEventPollReplacement(db, {
    operationId,
    eventId: event.id,
    scopeId: event.scopeId,
    expectedEventUpdatedAt: event.updatedAt,
    expectedPollWaMsgId: event.pollWaMsgId!,
    expectedPollGeneration: event.pollGeneration,
    target,
    editorIdentityId: 'identity-editor',
    editorWid: 'editor@c.us',
    editorLabel: 'Editor',
    locale: 'en',
    sourcePluginId: EVENTS_PLUGIN_ID,
    publishIdempotencyKey: eventPollReplacementPublishIdempotencyKey({
      eventId: event.id,
      operationId,
      nextPollGeneration: event.pollGeneration + 1
    }),
    ...(attendanceRequest
      ? {
          attendanceLifecycle: {
            owner: 'poll_assistant' as const,
            generation: event.pollGeneration + 1,
            sourceIdempotencyKey: attendanceRequest.sourceIdempotencyKey,
            request: attendanceRequest
          }
        }
      : {}),
    createdAt: options.createdAt ?? '2099-01-01T00:00:00.000Z'
  });
}

function pollAssistantEnsureOutput(
  request: { input?: unknown; actorIdentityId?: string | undefined },
  pollWaMessageId: string | null,
  overrides: {
    pollStatus?: 'active' | 'tie_pending' | 'resolved' | 'cancelled' | 'failed';
    roundStatus?: 'publish_pending' | 'publishing' | 'open' | 'finalizing' | 'finalized' | 'tie_pending' | 'cancelled' | 'failed';
  } = {}
) {
  const input = request.input as PollAssistantLifecycleEnsureInput;
  const generation = Number(input.sourceIdempotencyKey.split(':').at(-1));
  const definition = input.definition;
  const closesAt = definition.closing.kind === 'deadline'
    && definition.closing.deadline.mode === 'at'
    ? definition.closing.deadline.closesAt
    : null;
  return {
    kind: 'created' as const,
    sourcePluginId: EVENTS_PLUGIN_ID,
    sourceIdempotencyKey: input.sourceIdempotencyKey,
    organizerIdentityId: request.actorIdentityId ?? 'identity-editor',
    groupWid: input.groupWid,
    pollId: `pa-poll-${generation}`,
    roundId: `pa-round-${generation}`,
    pollStatus: overrides.pollStatus ?? 'active',
    roundStatus: overrides.roundStatus ?? 'open',
    presentationOwner: input.presentationOwner,
    question: definition.question,
    allowMultipleAnswers: definition.purpose === 'measure'
      && definition.rule.kind === 'distribution'
      && definition.rule.allowMultipleAnswers,
    pollWaMessageId,
    closesAt,
    options: definition.options.map(({ id, label, ordinal }) => ({ id, label, ordinal })),
    snapshot: null,
    snapshotSha256: null
  };
}

function pollService(input: {
  publish: ReturnType<typeof vi.fn>;
  reconcile?: ReturnType<typeof vi.fn> | undefined;
}) {
  return vi.fn().mockImplementation(async (request: { method: string }) => {
    if (request.method === 'reconcilePoll') {
      return input.reconcile
        ? input.reconcile(request)
        : { status: 'absent', providerId: 'whatsmeow' };
    }
    if (request.method === 'publish') {
      return input.publish(request);
    }
    throw new Error(`Unexpected poll service method ${request.method}.`);
  });
}

function absentThenPublish(output: { messageId: string }) {
  return pollService({ publish: vi.fn().mockResolvedValue(output) });
}

function anchorReplacement(
  db: ReturnType<typeof eventsDatabase>,
  operationId: string,
  startedAt: string
) {
  const startedAtDate = new Date(startedAt);
  const claimToken = `anchor-${operationId}`;
  const claimed = claimEventPollReplacementPublication(db, {
    operationId,
    claimToken,
    now: startedAtDate.toISOString(),
    leaseExpiresAt: new Date(startedAtDate.getTime() + 120_000).toISOString()
  });
  if (!claimed) {
    throw new Error(`Unable to claim replacement ${operationId} for test anchor.`);
  }
  const anchored = markEventPollReplacementPublicationStarted(db, {
    operationId,
    claimToken,
    startedAt
  });
  if (!anchored) {
    throw new Error(`Unable to anchor replacement ${operationId}.`);
  }
  return anchored;
}

function vote(pollWaMsgId: string) {
  return {
    pollWaMsgId,
    pollChatId: 'announce@g.us',
    voterIdentityId: 'identity-voter',
    voterWid: 'voter@c.us',
    selectedOptions: [{ id: 'going', name: 'Going', number: 0 }],
    selectedOptionIds: ['going'],
    selectedOptionNames: ['Going'],
    selectedOptionNumbers: [0],
    interactedAt: new Date('2099-01-01T00:00:00.000Z')
  };
}
