import { createHash } from 'node:crypto';
import {
  JobRecordStatus,
  Prisma,
  type JobRecord,
  type PrismaClient
} from '@prisma/client';
import { z } from 'zod';
import { logger } from '../logging/logger';

const NATIVE_CONTROL_OPERATION_TYPE = 'operator-console.native-control-operation.v1';

const storedOperationSchema = z.object({
  version: z.literal(1),
  runtimeBindingId: z.string().trim().min(1),
  controlId: z.string().trim().min(1),
  chatId: z.string().trim().min(1),
  actionId: z.string().trim().min(1),
  bulkId: z.string().trim().min(1).optional(),
  body: z.unknown(),
  result: z.unknown().optional()
}).strict();

export interface NativeControlOperationInput {
  runtimeBindingId: string;
  controlId: string;
  chatId: string;
  actionId: string;
  bulkId?: string | undefined;
  body: unknown;
}

export type NativeControlOperationStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface NativeControlOperationSnapshot {
  operationId: string;
  runtimeBindingId: string;
  controlId: string;
  chatId: string;
  status: NativeControlOperationStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  error?: string | undefined;
}

export interface NativeControlOperationService {
  start(input: NativeControlOperationInput): Promise<NativeControlOperationSnapshot>;
  status(operationId: string, runtimeBindingId: string): Promise<NativeControlOperationSnapshot | null>;
  recover(): Promise<number>;
}

interface NativeControlOperationRunnerOptions {
  execute(input: NativeControlOperationInput): Promise<unknown>;
  isComplete?: ((result: unknown) => boolean) | undefined;
  onSucceeded?: ((input: NativeControlOperationInput, operationId: string, result: unknown) => Promise<void>) | undefined;
  onFailed?: ((input: NativeControlOperationInput, operationId: string, error: unknown) => Promise<void>) | undefined;
}

type NativeControlOperationDatabase = Pick<PrismaClient, 'jobRecord'>;

/**
 * Runs destructive native controls outside the request lifecycle. JobRecord is
 * the durable hand-off: an interrupted RUNNING job is safe to replay because
 * the group dismantle lifecycle treats already-absent WhatsApp groups as done.
 * The in-process queue is intentionally serial to avoid compounding WhatsApp
 * mutation pacing or host load.
 */
export class NativeControlOperationRunner implements NativeControlOperationService {
  private readonly queuedIds = new Set<string>();
  private readonly queue: string[] = [];
  private currentId: string | undefined;
  private draining = false;

  constructor(
    private readonly db: NativeControlOperationDatabase,
    private readonly options: NativeControlOperationRunnerOptions
  ) {}

  async start(input: NativeControlOperationInput): Promise<NativeControlOperationSnapshot> {
    const operationId = nativeControlOperationId(input);
    const stored = storedOperation(input);
    let job = await this.db.jobRecord.findUnique({ where: { id: operationId } });
    if (!job) {
      try {
        job = await this.db.jobRecord.create({
          data: {
            id: operationId,
            type: NATIVE_CONTROL_OPERATION_TYPE,
            payloadJson: jsonValue(stored)
          }
        });
      } catch (error) {
        job = await this.db.jobRecord.findUnique({ where: { id: operationId } });
        if (!job) {
          throw error;
        }
      }
    }
    assertMatchingOperation(job, input);

    if (
      job.status === JobRecordStatus.COMPLETED &&
      this.options.isComplete &&
      !this.options.isComplete(parseStoredOperation(job).result)
    ) {
      job = await this.db.jobRecord.update({
        where: { id: operationId },
        data: {
          status: JobRecordStatus.PENDING,
          lastError: null,
          payloadJson: jsonValue(stored)
        }
      });
    }
    if (job.status === JobRecordStatus.FAILED) {
      job = await this.db.jobRecord.update({
        where: { id: operationId },
        data: {
          status: JobRecordStatus.PENDING,
          lastError: null,
          payloadJson: jsonValue(stored)
        }
      });
    }
    if (job.status !== JobRecordStatus.COMPLETED) {
      this.enqueue(operationId);
    }
    return operationSnapshot(job);
  }

  async status(operationId: string, runtimeBindingId: string): Promise<NativeControlOperationSnapshot | null> {
    const job = await this.db.jobRecord.findUnique({ where: { id: operationId } });
    if (!job || job.type !== NATIVE_CONTROL_OPERATION_TYPE) {
      return null;
    }
    const payload = parseStoredOperation(job);
    if (payload.runtimeBindingId !== runtimeBindingId) {
      return null;
    }
    return operationSnapshot(job, payload);
  }

  async recover(): Promise<number> {
    const jobs = await this.db.jobRecord.findMany({
      where: {
        type: NATIVE_CONTROL_OPERATION_TYPE,
        status: { in: [JobRecordStatus.PENDING, JobRecordStatus.RUNNING] }
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    for (const job of jobs) {
      this.enqueue(job.id);
    }
    return jobs.length;
  }

  private enqueue(operationId: string): void {
    if (operationId === this.currentId || this.queuedIds.has(operationId)) {
      return;
    }
    this.queuedIds.add(operationId);
    this.queue.push(operationId);
    if (!this.draining) {
      void this.drain();
    }
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const operationId = this.queue.shift();
        if (!operationId) {
          continue;
        }
        this.queuedIds.delete(operationId);
        this.currentId = operationId;
        try {
          await this.run(operationId);
        } catch (error) {
          logger.error({ error, operationId }, 'Unable to advance durable native control operation');
        }
        this.currentId = undefined;
      }
    } finally {
      this.currentId = undefined;
      this.draining = false;
      if (this.queue.length > 0) {
        void this.drain();
      }
    }
  }

  private async run(operationId: string): Promise<void> {
    const job = await this.db.jobRecord.findUnique({ where: { id: operationId } });
    if (!job || job.type !== NATIVE_CONTROL_OPERATION_TYPE || job.status === JobRecordStatus.COMPLETED || job.status === JobRecordStatus.FAILED) {
      return;
    }
    let payload: z.infer<typeof storedOperationSchema>;
    try {
      payload = parseStoredOperation(job);
    } catch (error) {
      await this.failInvalidJob(job, error);
      return;
    }
    await this.db.jobRecord.update({
      where: { id: operationId },
      data: {
        status: JobRecordStatus.RUNNING,
        attempts: { increment: 1 },
        lastError: null
      }
    });
    const input = operationInput(payload);
    try {
      const result = await this.options.execute(input);
      if (this.options.isComplete && !this.options.isComplete(result)) {
        const error = new Error('Native WhatsApp control did not satisfy its authoritative completion check.');
        await this.db.jobRecord.update({
          where: { id: operationId },
          data: {
            status: JobRecordStatus.FAILED,
            lastError: operationErrorMessage(error),
            payloadJson: jsonValue({
              ...payload,
              result: jsonValue(result)
            })
          }
        });
        await this.notifySafely(() => this.options.onFailed?.(input, operationId, error), operationId, 'failure');
        return;
      }
      await this.db.jobRecord.update({
        where: { id: operationId },
        data: {
          status: JobRecordStatus.COMPLETED,
          lastError: null,
          payloadJson: jsonValue({
            ...payload,
            result: jsonValue(result)
          })
        }
      });
      await this.notifySafely(() => this.options.onSucceeded?.(input, operationId, result), operationId, 'success');
    } catch (error) {
      await this.db.jobRecord.update({
        where: { id: operationId },
        data: {
          status: JobRecordStatus.FAILED,
          lastError: operationErrorMessage(error)
        }
      });
      await this.notifySafely(() => this.options.onFailed?.(input, operationId, error), operationId, 'failure');
    }
  }

  private async failInvalidJob(job: JobRecord, error: unknown): Promise<void> {
    await this.db.jobRecord.update({
      where: { id: job.id },
      data: {
        status: JobRecordStatus.FAILED,
        lastError: operationErrorMessage(error)
      }
    });
  }

  private async notifySafely(
    notify: () => Promise<void> | undefined,
    operationId: string,
    outcome: 'success' | 'failure'
  ): Promise<void> {
    try {
      await notify();
    } catch (error) {
      logger.error({ error, operationId, outcome }, 'Unable to audit completed native control operation');
    }
  }
}

export function nativeControlOperationId(input: Pick<NativeControlOperationInput, 'runtimeBindingId' | 'chatId' | 'controlId'>): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([
      input.runtimeBindingId,
      input.controlId,
      input.chatId
    ]))
    .digest('hex');
  return `native-control-${digest}`;
}

function storedOperation(input: NativeControlOperationInput): z.infer<typeof storedOperationSchema> {
  return {
    version: 1,
    runtimeBindingId: input.runtimeBindingId,
    controlId: input.controlId,
    chatId: input.chatId,
    actionId: input.actionId,
    ...(input.bulkId ? { bulkId: input.bulkId } : {}),
    body: jsonValue(input.body)
  };
}

function operationInput(payload: z.infer<typeof storedOperationSchema>): NativeControlOperationInput {
  return {
    runtimeBindingId: payload.runtimeBindingId,
    controlId: payload.controlId,
    chatId: payload.chatId,
    actionId: payload.actionId,
    ...(payload.bulkId ? { bulkId: payload.bulkId } : {}),
    body: payload.body
  };
}

function parseStoredOperation(job: Pick<JobRecord, 'id' | 'payloadJson'>): z.infer<typeof storedOperationSchema> {
  const parsed = storedOperationSchema.safeParse(job.payloadJson);
  if (!parsed.success) {
    throw new Error(`Native control operation ${job.id} has an invalid durable payload.`);
  }
  return parsed.data;
}

function assertMatchingOperation(job: JobRecord, input: NativeControlOperationInput): void {
  if (job.type !== NATIVE_CONTROL_OPERATION_TYPE) {
    throw new Error(`Native control operation id ${job.id} is already used by another job type.`);
  }
  const payload = parseStoredOperation(job);
  if (
    payload.runtimeBindingId !== input.runtimeBindingId ||
    payload.controlId !== input.controlId ||
    payload.chatId !== input.chatId ||
    payload.actionId !== input.actionId
  ) {
    throw new Error(`Native control operation id ${job.id} does not match its requested target.`);
  }
}

function operationSnapshot(
  job: JobRecord,
  payload: z.infer<typeof storedOperationSchema> = parseStoredOperation(job)
): NativeControlOperationSnapshot {
  return {
    operationId: job.id,
    runtimeBindingId: payload.runtimeBindingId,
    controlId: payload.controlId,
    chatId: payload.chatId,
    status: operationStatus(job.status),
    attempts: job.attempts,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    ...(payload.result !== undefined ? { result: payload.result } : {}),
    ...(job.lastError ? { error: job.lastError } : {})
  };
}

function operationStatus(status: JobRecordStatus): NativeControlOperationStatus {
  switch (status) {
    case JobRecordStatus.PENDING:
      return 'queued';
    case JobRecordStatus.RUNNING:
      return 'running';
    case JobRecordStatus.COMPLETED:
      return 'succeeded';
    case JobRecordStatus.FAILED:
      return 'failed';
  }
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}

function operationErrorMessage(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\b[^\s@]+@(?:s\.whatsapp\.net|c\.us|lid|g\.us|broadcast|newsletter)\b/gi, '[whatsapp-id]')
    .replace(/\bbearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:token|secret|password|passphrase|authorization|cookie|session|api[_-]?key)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[credential]=[redacted]')
    .replace(/\b(?:daemon\s+)?(?:response\s+)?(?:body|payload)\b\s*[:=]\s*.+$/i, 'response body=[omitted]')
    .trim() || 'Native control operation failed.';
  return message.length <= 1_000 ? message : `${message.slice(0, 999)}…`;
}
