import { JobRecordStatus, type JobRecord } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  NativeControlOperationRunner,
  nativeControlOperationId,
  type NativeControlOperationInput
} from '../src/platform/operatorConsole/nativeControlOperationRunner';

describe('NativeControlOperationRunner', () => {
  it('returns immediately, serializes jobs, and exposes completed results', async () => {
    const database = memoryJobDatabase();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const execute = vi.fn((input: NativeControlOperationInput) =>
      input.chatId === 'first@g.us' ? first.promise : second.promise
    );
    const runner = new NativeControlOperationRunner(database.db, { execute });

    const firstReceipt = await runner.start(operation('first@g.us'));
    const secondReceipt = await runner.start(operation('second@g.us'));

    expect(firstReceipt.status).toBe('queued');
    expect(secondReceipt.status).toBe('queued');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(execute.mock.calls[0]?.[0].chatId).toBe('first@g.us');

    first.resolve({ steps: [{ name: 'leaveGroup', status: 'succeeded' }] });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect(execute.mock.calls[1]?.[0].chatId).toBe('second@g.us');
    second.resolve({ left: true });

    await vi.waitFor(async () => {
      await expect(runner.status(secondReceipt.operationId, 'runtime-1')).resolves.toMatchObject({
        status: 'succeeded',
        attempts: 1,
        result: { left: true }
      });
    });
    const targetKey = nativeControlOperationId(operation('first@g.us'));
    await expect(runner.status(targetKey, 'another-runtime')).resolves.toBeNull();
    await expect(runner.status(targetKey, 'runtime-1')).resolves.toMatchObject({
      operationId: firstReceipt.operationId, status: 'succeeded'
    });
    await expect(runner.start(operation('first@g.us'))).resolves.toMatchObject({
      operationId: firstReceipt.operationId,
      status: 'succeeded',
      attempts: 1
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('recovers an interrupted running job and retries a failed job on explicit start', async () => {
    const database = memoryJobDatabase();
    const interrupted = deferred<unknown>();
    const original = new NativeControlOperationRunner(database.db, {
      execute: () => interrupted.promise
    });
    const receipt = await original.start(operation('recover@g.us'));
    await vi.waitFor(() => expect(database.records.get(receipt.operationId)?.status).toBe(JobRecordStatus.RUNNING));

    const recoveredExecute = vi.fn(async () => ({ recovered: true }));
    const recovered = new NativeControlOperationRunner(database.db, { execute: recoveredExecute });
    await expect(recovered.recover()).resolves.toBe(1);
    await vi.waitFor(async () => {
      await expect(recovered.status(receipt.operationId, 'runtime-1')).resolves.toMatchObject({
        status: 'succeeded',
        attempts: 2,
        result: { recovered: true }
      });
    });

    const failedRunner = new NativeControlOperationRunner(database.db, {
      execute: vi.fn()
        .mockRejectedValueOnce(new Error('temporary bridge failure'))
        .mockResolvedValueOnce({ retried: true })
    });
    const failedReceipt = await failedRunner.start(operation('retry@g.us'));
    await vi.waitFor(async () => {
      await expect(failedRunner.status(failedReceipt.operationId, 'runtime-1')).resolves.toMatchObject({
        status: 'failed',
        error: 'temporary bridge failure'
      });
    });
    await expect(failedRunner.start(operation('retry@g.us'))).resolves.toMatchObject({
      status: 'queued',
      attempts: 1
    });
    await vi.waitFor(async () => {
      await expect(failedRunner.status(failedReceipt.operationId, 'runtime-1')).resolves.toMatchObject({
        status: 'succeeded',
        attempts: 2,
        result: { retried: true }
      });
    });
  });

  it('fails an incomplete domain result, preserves its evidence, and retries it on explicit start', async () => {
    const database = memoryJobDatabase();
    const execute = vi.fn()
      .mockResolvedValueOnce({ steps: [{ name: 'deactivateCommunity', status: 'failed' }] })
      .mockResolvedValueOnce({ steps: [{ name: 'deactivateCommunity', status: 'succeeded' }] });
    const runner = new NativeControlOperationRunner(database.db, {
      execute,
      isComplete: (result) => (result as { steps?: Array<{ status: string }> }).steps?.every(
        (step) => step.status !== 'failed' && step.status !== 'partial'
      ) === true
    });
    const first = await runner.start(operation('partial@g.us'));
    await vi.waitFor(async () => {
      await expect(runner.status(first.operationId, 'runtime-1')).resolves.toMatchObject({
        status: 'failed',
        attempts: 1,
        error: 'Native WhatsApp control did not satisfy its authoritative completion check.',
        result: { steps: [{ name: 'deactivateCommunity', status: 'failed' }] }
      });
    });

    await expect(runner.start(operation('partial@g.us'))).resolves.toMatchObject({
      status: 'queued',
      attempts: 1
    });
    await vi.waitFor(async () => {
      await expect(runner.status(first.operationId, 'runtime-1')).resolves.toMatchObject({
        status: 'succeeded',
        attempts: 2,
        result: { steps: [{ name: 'deactivateCommunity', status: 'succeeded' }] }
      });
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

function operation(chatId: string): NativeControlOperationInput {
  return {
    runtimeBindingId: 'runtime-1',
    controlId: 'group.dismantle',
    chatId,
    actionId: 'native.group.dismantle',
    body: { controlId: 'group.dismantle', chatId, value: {} }
  };
}

function memoryJobDatabase(): {
  db: ConstructorParameters<typeof NativeControlOperationRunner>[0];
  records: Map<string, JobRecord>;
} {
  const records = new Map<string, JobRecord>();
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 8, 3, 12, 0, clock++));
  const db = {
    jobRecord: {
      findUnique: async (args: { where: { id: string } }) => records.get(args.where.id) ?? null,
      create: async (args: { data: Record<string, unknown> }) => {
        const timestamp = now();
        const record: JobRecord = {
          id: String(args.data.id),
          type: String(args.data.type),
          payloadJson: args.data.payloadJson as JobRecord['payloadJson'],
          status: JobRecordStatus.PENDING,
          attempts: 0,
          lastError: null,
          createdAt: timestamp,
          updatedAt: timestamp
        };
        if (records.has(record.id)) {
          throw new Error('duplicate job');
        }
        records.set(record.id, record);
        return record;
      },
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const current = records.get(args.where.id);
        if (!current) {
          throw new Error(`missing job ${args.where.id}`);
        }
        const increment = typeof args.data.attempts === 'object' && args.data.attempts
          ? Number((args.data.attempts as { increment?: unknown }).increment ?? 0)
          : undefined;
        const next: JobRecord = {
          ...current,
          ...(args.data.status ? { status: args.data.status as JobRecordStatus } : {}),
          ...(args.data.payloadJson ? { payloadJson: args.data.payloadJson as JobRecord['payloadJson'] } : {}),
          ...(args.data.lastError !== undefined ? { lastError: args.data.lastError as string | null } : {}),
          ...(increment !== undefined ? { attempts: current.attempts + increment } : {}),
          updatedAt: now()
        };
        records.set(next.id, next);
        return next;
      },
      findMany: async (args: {
        where: { type: string; status: { in: JobRecordStatus[] } };
      }) => [...records.values()]
        .filter((record) => record.type === args.where.type && args.where.status.in.includes(record.status))
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id))
    }
  } as unknown as ConstructorParameters<typeof NativeControlOperationRunner>[0];
  return { db, records };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
