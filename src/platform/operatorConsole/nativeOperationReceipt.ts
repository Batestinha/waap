import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { isPrivateMessageHeldError } from '../transport/privateMessageSafety';
import {
  isDefinitelyNotAttemptedTransportRateLimitError,
  isDefinitelyNotSentTransportError,
  isTransportProviderUnavailableError
} from '../transport/transportErrors';

function fingerprint(input: unknown): string {
  const serialized = JSON.stringify(input, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value
  );
  return createHash('sha256').update(serialized).digest('hex');
}

/**
 * True only for failures that prove WhatsApp received nothing: a pace hold, a refusal before the send,
 * a provider that was not ready (the router tries the next provider on this too), or a missing capability.
 * Anything else may have reached WhatsApp, so it must not be sent again without evidence.
 */
export function nativeDispatchSentNothing(error: unknown): boolean {
  return isPrivateMessageHeldError(error)
    || isDefinitelyNotSentTransportError(error)
    || isDefinitelyNotAttemptedTransportRateLimitError(error)
    || isTransportProviderUnavailableError(error)
    || (error instanceof Error && error.name === 'TransportCapabilityError');
}

export async function readNativeOperation(db: Pick<PrismaClient, 'jobRecord'>, binding: string, requestId: string) {
  const job = await db.jobRecord.findUnique({ where: { id: 'native-intent-' + fingerprint([binding, requestId]) } });
  if (!job) return undefined;
  const payload = job.payloadJson as { result?: unknown };
  return { complete: job.status === 'COMPLETED', result: payload.result, status: job.status, updatedAt: job.updatedAt };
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
    // Nothing reached WhatsApp, so the same intent may be sent later; otherwise the outcome is unknown.
    await db.jobRecord.update({
      where: { id },
      data: nativeDispatchSentNothing(error)
        ? { status: 'PENDING', lastError: 'Not sent: ' + (error instanceof Error ? error.message : String(error)).slice(0, 500) }
        : { status: 'FAILED', lastError: 'Dispatch outcome requires reconciliation.' }
    });
    throw error;
  }
}
