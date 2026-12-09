import { TRANSPORT_METHOD_NAMES } from '../../src/platform/transport/capabilities';
import {
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  GroupControlGovernor,
  GroupControlGovernorClosedError,
  TRANSPORT_GROUP_CONTROL_POLICIES,
  type GroupControlGovernorClock,
  type GroupControlGovernorPolicy
} from '../../src/platform/transport/groupControlGovernor';
import {
  consumeTransportRateLimitObservation,
  observeCreatedGroupParticipantRateLimit
} from '../../src/platform/transport/transportRateLimitObservation';
import {
  GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS,
  GROUP_CONTROL_COOLDOWN_STORE_RETRY_BACKOFF_MS,
  MemoryGroupControlCooldownStore,
  type GroupControlCooldownStore
} from '../../src/platform/transport/groupControlCooldownStore';
import {
  TransportRateLimitError,
  isDefinitelyNotAttemptedTransportRateLimitError
} from '../../src/platform/transport/transportErrors';

describe('GroupControlGovernor', () => {
  it('classifies every transport method and leaves ordinary sends outside group control', () => {
    expect(Object.keys(TRANSPORT_GROUP_CONTROL_POLICIES).sort()).toEqual(
      [...TRANSPORT_METHOD_NAMES].sort()
    );
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.sendText).toEqual({ lane: 'bypass' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.sendMedia).toEqual({ lane: 'bypass' });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.getGroupParticipants).toEqual({
      lane: 'group_control',
      priority: 'read'
    });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.addParticipant).toEqual({
      lane: 'group_control',
      priority: 'mutation'
    });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.claimRequiredGroupCreatorAdd).toEqual({
      lane: 'bypass'
    });
    expect(TRANSPORT_GROUP_CONTROL_POLICIES.canSendGroupHistoryBundle).toEqual({
      lane: 'bypass'
    });
  });

  it('serializes group control in admission order and spaces from completion', async () => {
    const clock = new ManualClock(1_000);
    const governor = createGovernor(clock, {
      mutationSpacingMs: 2_000,
      readSpacingMs: 250,
      spacingJitterMs: 0,
      maxEligibilityWaitMs: 5_000
    });
    const firstGate = deferred<void>();
    const order: string[] = [];

    const first = governor.run('addParticipant', async () => {
      order.push('first:start');
      await firstGate.promise;
      order.push('first:end');
      return 'first';
    });
    const read = governor.run('getGroupParticipants', async () => {
      order.push('read');
      return 'read';
    });
    const second = governor.run('removeParticipant', async () => {
      order.push('second');
      return 'second';
    });
    await flushAsyncWork();

    expect(order).toEqual(['first:start']);
    expect(governor.status()).toMatchObject({
      queued: { total: 2, mutations: 1, reads: 1 },
      inFlight: { method: 'addParticipant' }
    });

    firstGate.resolve();
    await flushAsyncWork();
    expect(order).toEqual(['first:start', 'first:end']);

    clock.advanceBy(1_999);
    await flushAsyncWork();
    expect(order).toEqual(['first:start', 'first:end']);

    clock.advanceBy(1);
    await flushAsyncWork();
    expect(order).toEqual(['first:start', 'first:end', 'read']);

    clock.advanceBy(249);
    await flushAsyncWork();
    expect(order).toEqual(['first:start', 'first:end', 'read']);

    clock.advanceBy(1);
    await flushAsyncWork();
    expect(order).toEqual(['first:start', 'first:end', 'read', 'second']);
    await expect(first).resolves.toBe('first');
    await expect(read).resolves.toBe('read');
    await expect(second).resolves.toBe('second');
  });

  it('advances interactive reads ahead of background work without starving the ordinary queue', async () => {
    const clock = new ManualClock(1_000);
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0
    });
    const activeGate = deferred<void>();
    const order: string[] = [];
    const active = governor.run('getGroupCapabilities', async () => {
      order.push('active');
      await activeGate.promise;
    });
    await flushAsyncWork();

    const background = governor.run('getKnownGroups', async () => {
      order.push('background');
    });
    const firstInteractive = governor.run('getGroupMetadataSnapshot', async () => {
      order.push('interactive-1');
    }, { priority: 'interactive' });
    const secondInteractive = governor.run('getGroupParticipants', async () => {
      order.push('interactive-2');
    }, { priority: 'interactive' });
    const thirdInteractive = governor.run('getGroupCapabilities', async () => {
      order.push('interactive-3');
    }, { priority: 'interactive' });

    activeGate.resolve();
    await Promise.all([active, background, firstInteractive, secondInteractive, thirdInteractive]);

    expect(order).toEqual([
      'active',
      'interactive-1',
      'interactive-2',
      'background',
      'interactive-3'
    ]);
  });

  it('removes a canceled interactive read before provider dispatch', async () => {
    const clock = new ManualClock(1_000);
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0
    });
    const activeGate = deferred<void>();
    const active = governor.run('getKnownGroups', async () => activeGate.promise);
    await flushAsyncWork();
    const controller = new AbortController();
    let invoked = false;
    const canceled = governor.run('getGroupMetadataSnapshot', async () => {
      invoked = true;
    }, {
      priority: 'interactive',
      signal: controller.signal
    });

    controller.abort(new Error('operator deadline elapsed'));

    await expect(canceled).rejects.toThrow('operator deadline elapsed');
    expect(invoked).toBe(false);
    expect(governor.status().queued).toEqual({ total: 0, mutations: 0, reads: 0 });
    activeGate.resolve();
    await active;
  });

  it('does not make message sends wait behind an active group mutation', async () => {
    const clock = new ManualClock(1_000);
    const governor = createGovernor(clock);
    const groupGate = deferred<void>();
    const group = governor.run('addParticipant', async () => {
      await groupGate.promise;
      return 'group';
    });
    await flushAsyncWork();

    await expect(governor.run('sendText', async () => 'message')).resolves.toBe('message');
    expect(governor.status().inFlight?.method).toBe('addParticipant');
    expect(governor.status().counters.bypassed).toBe(1);

    groupGate.resolve();
    await expect(group).resolves.toBe('group');
  });

  it('opens an adaptive persisted cooldown for provider 429 errors without retrying them', async () => {
    const clock = new ManualClock(1_000);
    const store = new MemoryGroupControlCooldownStore();
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 0
    }, store);
    let providerInvocations = 0;
    const firstRateLimit = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'addParticipant',
      source: 'provider',
      outcome: 'rejected',
      retryAfterMs: 150
    });
    const wrappedRateLimit = new Error('community operation failed', { cause: firstRateLimit });

    await expect(governor.run('addParticipant', async () => {
      providerInvocations += 1;
      throw wrappedRateLimit;
    })).rejects.toBe(wrappedRateLimit);
    expect(providerInvocations).toBe(1);
    expect(await store.read('account-1')).toEqual({
      untilMs: 1_150,
      strikeCount: 1,
      lastRateLimitAtMs: 1_000
    });

    let deferredInvocation = false;
    const deferredError = await governor.run('getGroupCapabilities', async () => {
      deferredInvocation = true;
    }).catch((error: unknown) => error);
    expect(deferredInvocation).toBe(false);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(deferredError)).toBe(true);
    expect(deferredError).toMatchObject({
      providerId: 'transport-governor',
      method: 'getGroupCapabilities',
      source: 'local_cooldown',
      outcome: 'not_attempted',
      retryAfterMs: 150
    });

    clock.advanceBy(150);
    const secondRateLimit = new TransportRateLimitError({
      providerId: 'baileys',
      method: 'removeParticipant',
      source: 'provider',
      outcome: 'unknown'
    });
    await expect(governor.run('removeParticipant', async () => {
      providerInvocations += 1;
      throw secondRateLimit;
    })).rejects.toBe(secondRateLimit);
    expect(providerInvocations).toBe(2);
    expect(await store.read('account-1')).toEqual({
      untilMs: 1_350,
      strikeCount: 2,
      lastRateLimitAtMs: 1_150
    });
    expect(governor.status()).toMatchObject({
      cooldown: { untilMs: 1_350, strikeCount: 2 },
      counters: {
        providerRateLimits: 2,
        localDeferrals: 1
      }
    });
  });

  it('returns an already-created group while cooling down after a participant-row 429', async () => {
    const clock = new ManualClock(2_000);
    const store = new MemoryGroupControlCooldownStore();
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 0
    }, store);
    const created = observeCreatedGroupParticipantRateLimit({
      chatId: 'created@g.us',
      title: 'Created once',
      participants: {
        'member@s.whatsapp.net': {
          statusCode: 429,
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    }, 'whatsmeow', 'createGroup');

    await expect(governor.run('createGroup', async () => created)).resolves.toBe(created);
    expect(await store.read('account-1')).toEqual({
      untilMs: 2_100,
      strikeCount: 1,
      lastRateLimitAtMs: 2_000
    });
    expect(governor.status().counters).toMatchObject({
      completed: 1,
      failed: 0,
      providerRateLimits: 1
    });
    expect(consumeTransportRateLimitObservation(created)).toBeUndefined();

    let nextMutationInvoked = false;
    const deferred = await governor.run('addParticipant', async () => {
      nextMutationInvoked = true;
    }).catch((error: unknown) => error);
    expect(nextMutationInvoked).toBe(false);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(deferred)).toBe(true);
  });

  it('opens an observed-success cooldown before advancing to already-queued work', async () => {
    const clock = new ManualClock(2_500);
    const store = new MemoryGroupControlCooldownStore();
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 0
    }, store);
    const providerGate = deferred<void>();
    const created = observeCreatedGroupParticipantRateLimit({
      chatId: 'created-before-queue-advance@g.us',
      title: 'Created once',
      participants: {
        'member@s.whatsapp.net': {
          statusCode: 429,
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    }, 'whatsmeow', 'createGroup');
    const first = governor.run('createGroup', async () => {
      await providerGate.promise;
      return created;
    });
    let queuedMutationInvoked = false;
    const queuedError = governor.run('addParticipant', async () => {
      queuedMutationInvoked = true;
    }).catch((error: unknown) => error);
    await flushAsyncWork();

    expect(governor.status()).toMatchObject({
      queued: { total: 1, mutations: 1, reads: 0 },
      inFlight: { method: 'createGroup' }
    });
    expect(queuedMutationInvoked).toBe(false);

    providerGate.resolve();

    await expect(first).resolves.toBe(created);
    const localError = await queuedError;
    expect(queuedMutationInvoked).toBe(false);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(localError)).toBe(true);
    expect(await store.read('account-1')).toEqual({
      untilMs: 2_600,
      strikeCount: 1,
      lastRateLimitAtMs: 2_500
    });
    expect(governor.status().counters).toMatchObject({
      completed: 1,
      failed: 1,
      providerRateLimits: 1,
      localDeferrals: 1
    });
    expect(consumeTransportRateLimitObservation(created)).toBeUndefined();
  });

  it('persists an observed-success 429 while shutdown is draining', async () => {
    const clock = new ManualClock(2_750);
    const store = new MemoryGroupControlCooldownStore();
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 0
    }, store);
    const providerGate = deferred<void>();
    const created = observeCreatedGroupParticipantRateLimit({
      chatId: 'created-during-close@g.us',
      title: 'Created once',
      participants: {
        'member@s.whatsapp.net': {
          statusCode: 429,
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    }, 'whatsmeow', 'createGroup');
    const running = governor.run('createGroup', async () => {
      await providerGate.promise;
      return created;
    });
    await flushAsyncWork();

    const closing = governor.close();
    providerGate.resolve();

    await expect(running).resolves.toBe(created);
    await expect(closing).resolves.toBeUndefined();
    expect(await store.read('account-1')).toEqual({
      untilMs: 2_850,
      strikeCount: 1,
      lastRateLimitAtMs: 2_750
    });
    expect(governor.status().counters).toMatchObject({
      completed: 1,
      failed: 0,
      providerRateLimits: 1
    });
    expect(consumeTransportRateLimitObservation(created)).toBeUndefined();
  });

  it('persists a provider 429 returned by admitted work while shutdown is draining', async () => {
    const clock = new ManualClock(3_000);
    const store = new MemoryGroupControlCooldownStore();
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 0
    }, store);
    const providerGate = deferred<void>();
    const rateLimit = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'addParticipant',
      source: 'provider',
      outcome: 'rejected'
    });
    const running = governor.run('addParticipant', async () => {
      await providerGate.promise;
      throw rateLimit;
    });
    await flushAsyncWork();

    const closing = governor.close();
    providerGate.resolve();

    await expect(running).rejects.toBe(rateLimit);
    await expect(closing).resolves.toBeUndefined();
    expect(await store.read('account-1')).toEqual({
      untilMs: 3_100,
      strikeCount: 1,
      lastRateLimitAtMs: 3_000
    });
  });

  it('waits through a short persisted cooldown and rechecks it before dispatch', async () => {
    const clock = new ManualClock(1_000);
    const store = new MemoryGroupControlCooldownStore();
    await store.recordRateLimit('account-1', {
      nowMs: 1_000,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      jitterMs: 0,
      jitterUnit: 0,
      strikeResetAfterMs: 1_000
    });
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 100
    }, store);
    let invoked = false;

    const operation = governor.run('getGroupParticipants', async () => {
      invoked = true;
      return 'done';
    });
    await flushAsyncWork();
    expect(invoked).toBe(false);
    expect(governor.status().waiting?.method).toBe('getGroupParticipants');

    clock.advanceBy(100);
    await flushAsyncWork();
    expect(invoked).toBe(true);
    await expect(operation).resolves.toBe('done');
  });

  it('retains in-memory pacing and cooldown when Redis persistence is degraded', async () => {
    const clock = new ManualClock(1_000);
    const warnings: string[] = [];
    const failedStore: GroupControlCooldownStore = {
      read: async () => {
        throw new Error('redis unavailable');
      },
      recordRateLimit: async () => {
        throw new Error('redis unavailable');
      }
    };
    const policy = {
      ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 100,
      maxCooldownMs: 400,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 1_000,
      maxEligibilityWaitMs: 0
    };
    const governor = new GroupControlGovernor({
      accountId: 'account-1',
      cooldownStore: failedStore,
      minimumStopMs: 0,
      policy: () => policy,
      clock,
      random: () => 0,
      logger: {
        debug: () => undefined,
        warn: (_bindings, message) => warnings.push(message)
      }
    });
    const providerRateLimit = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'addParticipant',
      source: 'provider',
      outcome: 'rejected'
    });

    await expect(governor.run('addParticipant', async () => {
      throw providerRateLimit;
    })).rejects.toBe(providerRateLimit);
    let invoked = false;
    const localError = await governor.run('getGroupParticipants', async () => {
      invoked = true;
    }).catch((error: unknown) => error);

    expect(invoked).toBe(false);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(localError)).toBe(true);
    expect(governor.status()).toMatchObject({
      cooldown: { untilMs: 1_100, strikeCount: 1 },
      cooldownPersistence: { state: 'degraded', lastFailureAtMs: 1_000 },
      counters: { cooldownStoreFailures: 1 }
    });
    expect(warnings.filter((message) => message.includes('persistence is degraded'))).toHaveLength(1);
  });

  it('bounds a never-resolving cooldown-store read and continues with in-memory pacing', async () => {
    const clock = new ManualClock(1_000);
    let readCalls = 0;
    const store: GroupControlCooldownStore = {
      read: () => {
        readCalls += 1;
        return neverSettles();
      },
      recordRateLimit: () => neverSettles()
    };
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0
    }, store);
    let invoked = false;
    const operation = governor.run('getGroupParticipants', async () => {
      invoked = true;
      return 'done';
    });
    await flushAsyncWork();

    expect(readCalls).toBe(1);
    expect(invoked).toBe(false);
    clock.advanceBy(GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS - 1);
    await flushAsyncWork();
    expect(invoked).toBe(false);

    clock.advanceBy(1);
    await expect(operation).resolves.toBe('done');
    expect(invoked).toBe(true);
    expect(governor.status()).toMatchObject({
      cooldownPersistence: {
        state: 'degraded',
        lastFailureAtMs: 1_000 + GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS
      },
      counters: { cooldownStoreFailures: 1 }
    });
  });

  it('bypasses a degraded cooldown store for 60 seconds before probing it again', async () => {
    const clock = new ManualClock(1_000);
    let readCalls = 0;
    const store: GroupControlCooldownStore = {
      read: async () => {
        readCalls += 1;
        throw new Error('redis unavailable');
      },
      recordRateLimit: () => neverSettles()
    };
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0
    }, store);

    await expect(governor.run('getGroupParticipants', async () => 'first')).resolves.toBe('first');
    await expect(governor.run('getGroupCapabilities', async () => 'second')).resolves.toBe('second');
    expect(readCalls).toBe(1);

    clock.advanceBy(GROUP_CONTROL_COOLDOWN_STORE_RETRY_BACKOFF_MS - 1);
    await expect(governor.run('getKnownGroups', async () => 'third')).resolves.toBe('third');
    expect(readCalls).toBe(1);

    clock.advanceBy(1);
    await expect(governor.run('getGroupParticipantSnapshot', async () => 'fourth')).resolves.toBe('fourth');
    expect(readCalls).toBe(2);
    expect(governor.status().counters.cooldownStoreFailures).toBe(2);
  });

  it('bounds a never-resolving cooldown-store record and retains the provider cooldown', async () => {
    const clock = new ManualClock(1_000);
    let readCalls = 0;
    let recordCalls = 0;
    const store: GroupControlCooldownStore = {
      read: async () => {
        readCalls += 1;
        return undefined;
      },
      recordRateLimit: () => {
        recordCalls += 1;
        return neverSettles();
      }
    };
    const governor = createGovernor(clock, {
      mutationSpacingMs: 0,
      readSpacingMs: 0,
      spacingJitterMs: 0,
      baseCooldownMs: 10_000,
      maxCooldownMs: 40_000,
      cooldownJitterMs: 0,
      strikeResetAfterMs: 100_000,
      maxEligibilityWaitMs: 0
    }, store);
    const providerRateLimit = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'addParticipant',
      source: 'provider',
      outcome: 'rejected'
    });
    const operation = governor.run('addParticipant', async () => {
      throw providerRateLimit;
    });
    const rejection = expect(operation).rejects.toBe(providerRateLimit);
    await flushAsyncWork();

    expect(readCalls).toBe(1);
    expect(recordCalls).toBe(1);
    clock.advanceBy(GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS);
    await rejection;
    expect(governor.status()).toMatchObject({
      cooldown: { untilMs: 11_000, strikeCount: 1 },
      cooldownPersistence: {
        state: 'degraded',
        lastFailureAtMs: 1_000 + GROUP_CONTROL_COOLDOWN_STORE_OPERATION_TIMEOUT_MS
      },
      counters: { cooldownStoreFailures: 1 }
    });

    let invoked = false;
    const localError = await governor.run('getGroupParticipants', async () => {
      invoked = true;
    }).catch((error: unknown) => error);
    expect(invoked).toBe(false);
    expect(isDefinitelyNotAttemptedTransportRateLimitError(localError)).toBe(true);
    expect(readCalls).toBe(1);
  });

  it('aborts a pending cooldown-store read when closed', async () => {
    const clock = new ManualClock(1_000);
    let readCalls = 0;
    const store: GroupControlCooldownStore = {
      read: () => {
        readCalls += 1;
        return neverSettles();
      },
      recordRateLimit: () => neverSettles()
    };
    const governor = createGovernor(clock, {}, store);
    let invoked = false;
    const operationError = governor.run('getGroupParticipants', async () => {
      invoked = true;
    }).catch((error: unknown) => error);
    await flushAsyncWork();
    expect(readCalls).toBe(1);

    await governor.close();
    expect(await operationError).toBeInstanceOf(GroupControlGovernorClosedError);
    expect(invoked).toBe(false);
    expect(governor.status()).toMatchObject({
      closed: true,
      queued: { total: 0, mutations: 0, reads: 0 },
      cooldownPersistence: { state: 'healthy' },
      counters: { cooldownStoreFailures: 0 }
    });
  });

  it('rejects queued work on close and waits for the active operation to drain', async () => {
    const clock = new ManualClock(1_000);
    const governor = createGovernor(clock);
    const activeGate = deferred<void>();
    const active = governor.run('addParticipant', async () => {
      await activeGate.promise;
      return 'active';
    });
    const queuedMutation = governor.run('removeParticipant', async () => 'queued-mutation');
    const queuedRead = governor.run('getGroupParticipants', async () => 'queued-read');
    await flushAsyncWork();

    let closeFinished = false;
    const closing = governor.close().then(() => {
      closeFinished = true;
    });
    await expect(queuedMutation).rejects.toBeInstanceOf(GroupControlGovernorClosedError);
    await expect(queuedRead).rejects.toBeInstanceOf(GroupControlGovernorClosedError);
    expect(closeFinished).toBe(false);

    activeGate.resolve();
    await expect(active).resolves.toBe('active');
    await closing;
    expect(closeFinished).toBe(true);
    await expect(governor.run('addParticipant', async () => undefined))
      .rejects.toBeInstanceOf(GroupControlGovernorClosedError);
  });

  it('aborts an admitted pacing wait when closed', async () => {
    const clock = new ManualClock(1_000);
    const governor = createGovernor(clock, {
      mutationSpacingMs: 2_000,
      spacingJitterMs: 0,
      maxEligibilityWaitMs: 2_000
    });
    await expect(governor.run('addParticipant', async () => 'first')).resolves.toBe('first');
    const waiting = governor.run('removeParticipant', async () => 'second');
    await flushAsyncWork();
    expect(governor.status().waiting?.method).toBe('removeParticipant');

    await governor.close();
    await expect(waiting).rejects.toBeInstanceOf(GroupControlGovernorClosedError);
  });
});

function createGovernor(
  clock: ManualClock,
  overrides: Partial<GroupControlGovernorPolicy> = {},
  cooldownStore: GroupControlCooldownStore = new MemoryGroupControlCooldownStore()
): GroupControlGovernor {
  const policy = {
    ...DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
    ...overrides
  };
  return new GroupControlGovernor({
    accountId: 'account-1',
    cooldownStore,
    policy: () => policy,
    clock,
    random: () => 0,
    // These tests are about the pause's mechanics, with short pauses; the 5-minute floor is tested in paceGate.test.ts.
    minimumStopMs: 0
  });
}

class ManualClock implements GroupControlGovernorClock {
  private readonly sleepers: Array<{
    dueAtMs: number;
    resolve: () => void;
    reject: (error: unknown) => void;
    signal: AbortSignal;
    onAbort: () => void;
  }> = [];

  constructor(private nowMs: number) {}

  now(): number {
    return this.nowMs;
  }

  sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const sleeper = {
        dueAtMs: this.nowMs + milliseconds,
        resolve,
        reject,
        signal,
        onAbort: () => undefined
      };
      sleeper.onAbort = () => {
        this.remove(sleeper);
        reject(signal.reason ?? new Error('aborted'));
      };
      signal.addEventListener('abort', sleeper.onAbort, { once: true });
      this.sleepers.push(sleeper);
    });
  }

  advanceBy(milliseconds: number): void {
    this.nowMs += milliseconds;
    const due = this.sleepers.filter((sleeper) => sleeper.dueAtMs <= this.nowMs);
    for (const sleeper of due) {
      this.remove(sleeper);
      sleeper.resolve();
    }
  }

  private remove(sleeper: (typeof this.sleepers)[number]): void {
    const index = this.sleepers.indexOf(sleeper);
    if (index >= 0) {
      this.sleepers.splice(index, 1);
    }
    sleeper.signal.removeEventListener('abort', sleeper.onAbort);
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function neverSettles<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

async function flushAsyncWork(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
}
