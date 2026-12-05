import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

function fingerprint(input: unknown): string {
  const serialized = JSON.stringify(input, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value
  );
  return createHash('sha256').update(serialized).digest('hex');
}

export async function readNativeOperation(db: Pick<PrismaClient, 'jobRecord'>, binding: string, requestId: string) {
  const job = await db.jobRecord.findUnique({ where: { id: 'native-intent-' + fingerprint([binding, requestId]) } });
  if (!job) return undefined;
  const payload = job.payloadJson as { result?: unknown };
  return { complete: job.status === 'COMPLETED', result: payload.result };
}

export async function executeNativeOnce(
  db: Pick<PrismaClient, 'jobRecord'>,
  binding: string,
  requestId: string,
  input: unknown,
  execute: () => Promise<unknown>,
  receipt: (result: unknown) => Prisma.InputJsonValue = () => ({ requested: true }),
  beforeDispatch?: () => Promise<void>
): Promise<unknown> {
  const id = 'native-intent-' + fingerprint([binding, requestId]);
  const digest = fingerprint(input);
  const claim = await db.jobRecord.createMany({
    data: [
      {
        id,
        type: 'whatsapp.native.intent.v1',
        status: 'RUNNING',
        attempts: 1,
        payloadJson: { binding, digest }
      }
    ],
    skipDuplicates: true
  });
  if (!claim.count) {
    const job = await db.jobRecord.findUniqueOrThrow({ where: { id } });
    const saved = job.payloadJson as { digest: string; result?: unknown };
    if (digest !== saved.digest)
      throw Object.assign(new Error('Request ID already belongs to another operation.'), { statusCode: 409 });
    if (job.status === 'COMPLETED') return { operationId: id, result: saved.result, replay: true };
    if (job.status !== 'PENDING') return { operationId: id, state: 'reconciliation_required' };
    const retry = await db.jobRecord.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'RUNNING', attempts: { increment: 1 } }
    });
    if (!retry.count) return { operationId: id, state: 'reconciliation_required' };
  }
  if (beforeDispatch) {
    try {
      await beforeDispatch();
    } catch (error) {
      // The external mutation has not started, so the same intent can retry its checks.
      await db.jobRecord.update({ where: { id }, data: { status: 'PENDING' } });
      throw error;
    }
  }
  try {
    const result = await execute();
    await db.jobRecord.update({
      where: { id },
      data: { status: 'COMPLETED', payloadJson: { binding, digest, result: receipt(result) } }
    });
    return { operationId: id, result };
  } catch (error) {
    await db.jobRecord.update({
      where: { id },
      data: { status: 'FAILED', lastError: 'Dispatch outcome requires reconciliation.' }
    });
    throw error;
  }
}
