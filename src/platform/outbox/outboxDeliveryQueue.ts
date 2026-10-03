import { Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import type { AppConfig } from '../config/runtimeConfig';
import { createRedisConnection, normalizeBullMqJobId } from '../jobs/queue';
import type { TransportAdapter } from '../transport/transportTypes';
import type { OutboxDeliveryTurnResult, OutboxService } from './outboxService';

export const OUTBOX_WAKE_JOB_NAME = 'outbox.wake' as const;
export const OUTBOX_WORKER_CONCURRENCY = 1;

const outboxQueueNamePrefix = 'outbox-jobs';
const IMMEDIATE_WAKE_SLOT_COUNT = 2;

export interface OutboxWakeJobData {
  reason: string;
  requestedAt: string;
  continuationSlot?: number | undefined;
}

export type OutboxDeliveryQueue = Queue<
  OutboxWakeJobData,
  OutboxDeliveryTurnResult,
  typeof OUTBOX_WAKE_JOB_NAME
>;

export interface OutboxDeliveryWorkerDeps {
  transport: TransportAdapter;
  outbox: Pick<OutboxService, 'sendNext' | 'countSendable' | 'nextRetryAt'>;
  queue: OutboxDeliveryQueue;
  logger: {
    info(fields: Record<string, unknown>, message: string): void;
    error(fields: Record<string, unknown>, message: string): void;
  };
}

export interface OutboxWakeResult {
  eligibleMessages: number;
  nextRetryAt?: Date | undefined;
  enqueued: boolean;
}

export function getOutboxQueueName(
  config: Pick<AppConfig, 'RUNTIME_BINDING_ID'>
): string {
  const instanceId = config.RUNTIME_BINDING_ID
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '.')
    .replace(/^\.+|\.+$/g, '');
  return `${outboxQueueNamePrefix}.${instanceId || 'default'}`;
}

export function createOutboxDeliveryQueue(
  config: Pick<AppConfig, 'REDIS_URL' | 'RUNTIME_BINDING_ID'>
): OutboxDeliveryQueue {
  return new Queue<OutboxWakeJobData, OutboxDeliveryTurnResult, typeof OUTBOX_WAKE_JOB_NAME>(
    getOutboxQueueName(config),
    { connection: createRedisConnection(config) }
  );
}

export async function enqueueOutboxWake(
  queue: OutboxDeliveryQueue,
  input: {
    reason: string;
    idempotencyKey: string;
    wakeAt?: Date | undefined;
    continuationSlot?: number | undefined;
    nowMs?: number | undefined;
  }
): Promise<Job<OutboxWakeJobData, OutboxDeliveryTurnResult, typeof OUTBOX_WAKE_JOB_NAME>> {
  const nowMs = input.nowMs ?? Date.now();
  const delay = input.wakeAt
    ? Math.max(0, input.wakeAt.getTime() - nowMs)
    : 0;
  const jobId = input.wakeAt
    ? `retry:${input.wakeAt.getTime()}`
    : `wake:${input.idempotencyKey}`;
  const options: JobsOptions = {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: true,
    removeOnFail: 500,
    jobId: normalizeBullMqJobId(jobId),
    ...(delay > 0 ? { delay } : {})
  };
  return queue.add(OUTBOX_WAKE_JOB_NAME, {
    reason: input.reason,
    requestedAt: new Date(nowMs).toISOString(),
    ...(input.continuationSlot !== undefined
      ? { continuationSlot: input.continuationSlot }
      : {})
  }, options);
}

export function createOutboxWakeCallback(
  queue: OutboxDeliveryQueue
): (input: { outboxId: string; reason: string }) => Promise<void> {
  return async (input) => {
    const wake = await enqueueOutboxWake(queue, {
      reason: input.reason,
      idempotencyKey: `message:${input.outboxId}`
    });
    if (await wake.getState() !== 'active') {
      return;
    }

    // BullMQ deduplicates a same-ID add even while that job is active. A
    // producer can persist new eligibility after the active turn's final
    // PostgreSQL check, so leave one stable follow-up wake in that narrow
    // race rather than waiting for a restart or reconnect sweep.
    await enqueueOutboxWake(queue, {
      reason: `${input.reason}:active-follow-up`,
      idempotencyKey: `message-follow-up:${input.outboxId}`
    });
  };
}

export async function enqueueOutboxWakeIfNeeded(
  queue: OutboxDeliveryQueue,
  outbox: Pick<OutboxService, 'countSendable' | 'nextRetryAt'>,
  input: { reason: string; idempotencyKey: string; now?: Date | undefined }
): Promise<OutboxWakeResult> {
  const now = input.now ?? new Date();
  const eligibleMessages = await outbox.countSendable(now);
  if (eligibleMessages > 0) {
    await enqueueOutboxWake(queue, {
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      nowMs: now.getTime()
    });
    return { eligibleMessages, enqueued: true };
  }

  const nextRetryAt = await outbox.nextRetryAt(now);
  if (nextRetryAt) {
    await enqueueOutboxWake(queue, {
      reason: `${input.reason}:retry`,
      idempotencyKey: input.idempotencyKey,
      wakeAt: nextRetryAt,
      nowMs: now.getTime()
    });
    return { eligibleMessages, nextRetryAt, enqueued: true };
  }
  return { eligibleMessages, enqueued: false };
}

export async function processOutboxDeliveryJob(
  job: Job<OutboxWakeJobData, OutboxDeliveryTurnResult, typeof OUTBOX_WAKE_JOB_NAME>,
  deps: OutboxDeliveryWorkerDeps
): Promise<OutboxDeliveryTurnResult> {
  const result = await deps.outbox.sendNext(deps.transport);
  const eligibleMessages = await deps.outbox.countSendable();
  let nextRetryAt: Date | undefined;
  let wakeEnqueued = false;

  if (eligibleMessages > 0) {
    const continuationSlot = nextContinuationSlot(job.data.continuationSlot);
    await enqueueOutboxWake(deps.queue, {
      reason: 'delivery-continuation',
      idempotencyKey: `continuation:${continuationSlot}`,
      continuationSlot
    });
    wakeEnqueued = true;
  } else {
    nextRetryAt = await deps.outbox.nextRetryAt();
    if (nextRetryAt) {
      await enqueueOutboxWake(deps.queue, {
        reason: 'retry-eligible',
        idempotencyKey: 'retry-eligible',
        wakeAt: nextRetryAt
      });
      wakeEnqueued = true;
    }
  }

  const resultFields = result.kind === 'empty'
    ? {}
    : {
        outboxId: result.outboxId,
        deliveryClass: result.deliveryClass,
        queueDwellMs: result.dwellMs,
        attemptCount: result.attempts
      };
  deps.logger.info({
    queueName: job.queueName,
    wakeJobId: job.id,
    wakeReason: job.data.reason,
    deliveryResult: result.kind,
    ...resultFields,
    eligibleMessages,
    wakeEnqueued,
    ...(nextRetryAt ? { nextRetryAt: nextRetryAt.toISOString() } : {}),
    ...(result.kind === 'retry-scheduled'
      ? { nextAttemptAt: result.nextAttemptAt.toISOString() }
      : {}),
    ...(result.kind === 'retry-scheduled' || result.kind === 'failed'
      ? { deliveryError: result.error }
      : {})
  }, 'Outbox delivery turn completed');
  return result;
}

export function createOutboxDeliveryWorker(
  config: Pick<AppConfig, 'REDIS_URL' | 'RUNTIME_BINDING_ID'>,
  deps: OutboxDeliveryWorkerDeps
): Worker<OutboxWakeJobData, OutboxDeliveryTurnResult, typeof OUTBOX_WAKE_JOB_NAME> {
  const worker = new Worker<OutboxWakeJobData, OutboxDeliveryTurnResult, typeof OUTBOX_WAKE_JOB_NAME>(
    getOutboxQueueName(config),
    (job) => processOutboxDeliveryJob(job, deps),
    {
      connection: createRedisConnection(config),
      concurrency: OUTBOX_WORKER_CONCURRENCY
    }
  );
  const activeLogger = deps.logger;
  worker.on('completed', (job, result) => activeLogger.info({
    queueName: job.queueName,
    wakeJobId: job.id,
    deliveryResult: result.kind
  }, 'Outbox wake job completed'));
  worker.on('failed', (job, error) => activeLogger.error({
    queueName: job?.queueName,
    wakeJobId: job?.id,
    error
  }, 'Outbox wake job failed'));
  return worker;
}

function nextContinuationSlot(current?: number | undefined): number {
  const normalized = Number.isInteger(current)
    ? Math.abs(Number(current)) % IMMEDIATE_WAKE_SLOT_COUNT
    : IMMEDIATE_WAKE_SLOT_COUNT - 1;
  return (normalized + 1) % IMMEDIATE_WAKE_SLOT_COUNT;
}
