import { OutboxDeliveryClass } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { processBotJob } from '../src/platform/jobs/botJobProcessor';
import {
  OUTBOX_WAKE_JOB_NAME,
  OUTBOX_WORKER_CONCURRENCY,
  createOutboxWakeCallback,
  enqueueOutboxWake,
  enqueueOutboxWakeIfNeeded,
  getOutboxQueueName,
  processOutboxDeliveryJob
} from '../src/platform/outbox/outboxDeliveryQueue';

const NOW = new Date('2026-09-01T12:00:00.000Z');

describe('dedicated outbox delivery queue', () => {
  it('uses a runtime-scoped queue name and fixed single concurrency', () => {
    expect(getOutboxQueueName({ RUNTIME_BINDING_ID: 'account one/a' })).toBe('outbox-jobs.account.one.a');
    expect(getOutboxQueueName({ RUNTIME_BINDING_ID: ' ' })).toBe('outbox-jobs.default');
    expect(OUTBOX_WORKER_CONCURRENCY).toBe(1);
  });

  it('creates idempotent per-message wakes', async () => {
    const queue = queueMock();
    const wake = createOutboxWakeCallback(queue as never);

    await wake({ outboxId: 'outbox-1', reason: 'message-enqueued' });
    await wake({ outboxId: 'outbox-1', reason: 'message-enqueued' });

    for (const call of queue.add.mock.calls) {
      expect(call).toEqual([
        OUTBOX_WAKE_JOB_NAME,
        expect.objectContaining({ reason: 'message-enqueued' }),
        expect.objectContaining({
          jobId: 'wake%3Amessage%3Aoutbox-1',
          attempts: 3,
          removeOnComplete: true
        })
      ]);
    }
  });

  it('leaves a stable follow-up when a per-message wake is already active', async () => {
    const activeWake = { getState: vi.fn().mockResolvedValue('active') };
    const waitingWake = { getState: vi.fn().mockResolvedValue('waiting') };
    const queue = queueMock();
    queue.add
      .mockResolvedValueOnce(activeWake)
      .mockResolvedValueOnce(waitingWake);
    const wake = createOutboxWakeCallback(queue as never);

    await wake({ outboxId: 'outbox-1', reason: 'manual-retry' });

    expect(queue.add).toHaveBeenNthCalledWith(
      1,
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({ reason: 'manual-retry' }),
      expect.objectContaining({ jobId: 'wake%3Amessage%3Aoutbox-1' })
    );
    expect(queue.add).toHaveBeenNthCalledWith(
      2,
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({ reason: 'manual-retry:active-follow-up' }),
      expect.objectContaining({ jobId: 'wake%3Amessage-follow-up%3Aoutbox-1' })
    );
  });

  it('schedules persisted future eligibility with a stable delayed wake', async () => {
    const queue = queueMock();
    const wakeAt = new Date(NOW.getTime() + 60_000);

    await enqueueOutboxWake(queue as never, {
      reason: 'retry-eligible',
      idempotencyKey: 'ignored-for-delayed-wake',
      wakeAt,
      nowMs: NOW.getTime()
    });

    expect(queue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      {
        reason: 'retry-eligible',
        requestedAt: NOW.toISOString()
      },
      expect.objectContaining({
        delay: 60_000,
        jobId: `retry%3A${wakeAt.getTime()}`
      })
    );
  });

  it('wakes immediately, wakes at the next retry, or stays idle from PostgreSQL state', async () => {
    const immediateQueue = queueMock();
    await expect(enqueueOutboxWakeIfNeeded(immediateQueue as never, {
      countSendable: vi.fn().mockResolvedValue(2),
      nextRetryAt: vi.fn()
    } as never, {
      reason: 'transport-ready',
      idempotencyKey: 'transport-ready',
      now: NOW
    })).resolves.toEqual({ eligibleMessages: 2, enqueued: true });
    expect(immediateQueue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.any(Object),
      expect.objectContaining({ jobId: 'wake%3Atransport-ready' })
    );

    const retryQueue = queueMock();
    const nextRetryAt = new Date(NOW.getTime() + 30_000);
    await expect(enqueueOutboxWakeIfNeeded(retryQueue as never, {
      countSendable: vi.fn().mockResolvedValue(0),
      nextRetryAt: vi.fn().mockResolvedValue(nextRetryAt)
    } as never, {
      reason: 'transport-ready',
      idempotencyKey: 'transport-ready',
      now: NOW
    })).resolves.toEqual({ eligibleMessages: 0, nextRetryAt, enqueued: true });
    expect(retryQueue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.any(Object),
      expect.objectContaining({
        delay: 30_000,
        jobId: `retry%3A${nextRetryAt.getTime()}`
      })
    );

    const idleQueue = queueMock();
    await expect(enqueueOutboxWakeIfNeeded(idleQueue as never, {
      countSendable: vi.fn().mockResolvedValue(0),
      nextRetryAt: vi.fn().mockResolvedValue(undefined)
    } as never, {
      reason: 'transport-ready',
      idempotencyKey: 'transport-ready',
      now: NOW
    })).resolves.toEqual({ eligibleMessages: 0, enqueued: false });
    expect(idleQueue.add).not.toHaveBeenCalled();
  });

  it('processes one database message per turn and yields through an alternating continuation wake', async () => {
    const queue = queueMock();
    const logger = loggerMock();
    const sentResult = {
      kind: 'sent' as const,
      outboxId: 'interactive-1',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      attempts: 1,
      createdAt: new Date('2026-09-01T11:59:59.000Z'),
      sentAt: NOW,
      dwellMs: 1_000
    };
    const outbox = {
      sendNext: vi.fn().mockResolvedValue(sentResult),
      countSendable: vi.fn().mockResolvedValue(4),
      nextRetryAt: vi.fn()
    };

    await expect(processOutboxDeliveryJob(outboxJob(), {
      transport: {} as never,
      outbox: outbox as never,
      queue: queue as never,
      logger
    })).resolves.toEqual(sentResult);

    expect(outbox.sendNext).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({
        reason: 'delivery-continuation',
        continuationSlot: 0
      }),
      expect.objectContaining({ jobId: 'wake%3Acontinuation%3A0' })
    );
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({
      deliveryResult: 'sent',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      queueDwellMs: 1_000,
      attemptCount: 1,
      eligibleMessages: 4
    }), 'Outbox delivery turn completed');
  });

  it('uses persisted retry policy for provider failures instead of applying the latency assertion', async () => {
    const queue = queueMock();
    const retryAt = new Date(NOW.getTime() + 60_000);
    const outbox = {
      sendNext: vi.fn().mockResolvedValue({
        kind: 'retry-scheduled',
        outboxId: 'interactive-1',
        deliveryClass: OutboxDeliveryClass.INTERACTIVE,
        attempts: 2,
        dwellMs: 5_000,
        nextAttemptAt: retryAt,
        error: 'provider unavailable'
      }),
      countSendable: vi.fn().mockResolvedValue(0),
      nextRetryAt: vi.fn().mockResolvedValue(retryAt)
    };

    await processOutboxDeliveryJob(outboxJob(), {
      transport: {} as never,
      outbox: outbox as never,
      queue: queue as never,
      logger: loggerMock()
    });

    expect(queue.add).toHaveBeenCalledWith(
      OUTBOX_WAKE_JOB_NAME,
      expect.objectContaining({ reason: 'retry-eligible' }),
      expect.objectContaining({ jobId: `retry%3A${retryAt.getTime()}` })
    );
  });

  it('sends interactive output while the general worker is blocked', async () => {
    let releaseGeneral!: () => void;
    const pluginEvents = {
      dispatchPluginJob: vi.fn(() => new Promise<void>((resolve) => {
        releaseGeneral = resolve;
      }))
    };
    const blockedGeneral = processBotJob({
      timestamp: NOW.getTime(),
      data: {
        type: 'plugin.job',
        payload: { pluginId: 'slow.plugin', jobName: 'blocked', payload: {} }
      }
    } as never, {
      pluginEvents: pluginEvents as never,
      transport: {} as never,
      outboxQueue: queueMock() as never,
      flowEngine: {} as never,
      groups: {} as never,
      contacts: {} as never
    });
    expect(pluginEvents.dispatchPluginJob).toHaveBeenCalledTimes(1);

    const sendNext = vi.fn().mockResolvedValue({
      kind: 'sent',
      outboxId: 'interactive-during-block',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      attempts: 1,
      createdAt: NOW,
      sentAt: NOW,
      dwellMs: 0
    });
    await processOutboxDeliveryJob(outboxJob(), {
      transport: {} as never,
      outbox: {
        sendNext,
        countSendable: vi.fn().mockResolvedValue(0),
        nextRetryAt: vi.fn().mockResolvedValue(undefined)
      } as never,
      queue: queueMock() as never,
      logger: loggerMock()
    });

    expect(sendNext).toHaveBeenCalledTimes(1);
    releaseGeneral();
    await blockedGeneral;
  });

  it('keeps healthy sequential interactive p95 below three seconds', async () => {
    const dwellSamples = Array.from({ length: 20 }, (_, index) => 900 + index * 25);
    const sendNext = vi.fn();
    for (const [index, dwellMs] of dwellSamples.entries()) {
      sendNext.mockResolvedValueOnce({
        kind: 'sent',
        outboxId: `interactive-${index}`,
        deliveryClass: OutboxDeliveryClass.INTERACTIVE,
        attempts: 1,
        createdAt: new Date(NOW.getTime() - dwellMs),
        sentAt: NOW,
        dwellMs
      });
    }
    const outbox = {
      sendNext,
      countSendable: vi.fn().mockResolvedValue(0),
      nextRetryAt: vi.fn().mockResolvedValue(undefined)
    };

    const observed: number[] = [];
    for (let index = 0; index < dwellSamples.length; index += 1) {
      const result = await processOutboxDeliveryJob(outboxJob(`wake-${index}`), {
        transport: {} as never,
        outbox: outbox as never,
        queue: queueMock() as never,
        logger: loggerMock()
      });
      if (result.kind === 'sent') {
        observed.push(result.dwellMs);
      }
    }

    expect(nearestRankP95(observed)).toBeLessThan(3_000);
    expect(sendNext).toHaveBeenCalledTimes(20);
  });
});

function queueMock() {
  return {
    name: 'outbox-jobs.runtime-1',
    add: vi.fn().mockResolvedValue({ getState: vi.fn().mockResolvedValue('waiting') })
  };
}

function loggerMock() {
  return {
    info: vi.fn(),
    error: vi.fn()
  };
}

function outboxJob(id = 'wake-1') {
  return {
    id,
    queueName: 'outbox-jobs.runtime-1',
    data: {
      reason: 'test',
      requestedAt: NOW.toISOString()
    }
  } as never;
}

function nearestRankP95(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? Number.NaN;
}
