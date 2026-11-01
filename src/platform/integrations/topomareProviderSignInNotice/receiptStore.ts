import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';

const CLAIM_LEASE_MS = 30_000;
const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_CLAIM_ATTEMPTS = 5;

export type TopomareProviderSignInNoticeClaim =
  | { status: 'CLAIMED'; claimToken: string }
  | { status: 'SENT' }
  | { status: 'IN_PROGRESS' }
  | { status: 'CONFLICT' }
  | { status: 'RATE_LIMITED' };

export interface TopomareProviderSignInNoticeClaimInput {
  idempotencyKey: string;
  requestSha256: string;
  recipientSha256: string;
  recipientLimit: number;
  rateWindowMs: number;
}

export interface TopomareProviderSignInNoticeReceiptStore {
  /**
   * Atomically replays a stored outcome or claims a new delivery slot. A new
   * claim counts toward the per-recipient window immediately so concurrent
   * requests cannot exceed the limit.
   */
  claim(input: TopomareProviderSignInNoticeClaimInput): Promise<TopomareProviderSignInNoticeClaim>;
  complete(input: { idempotencyKey: string; claimToken: string; providerMessageId: string }): Promise<void>;
  /** Drops an unsent claim so the caller may retry and the slot is not consumed. */
  release(input: { idempotencyKey: string; claimToken: string }): Promise<void>;
}

export class PrismaTopomareProviderSignInNoticeReceiptStore
implements TopomareProviderSignInNoticeReceiptStore {
  constructor(
    private readonly db: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  async claim(input: TopomareProviderSignInNoticeClaimInput): Promise<TopomareProviderSignInNoticeClaim> {
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      try {
        return await this.db.$transaction(async (tx) => {
          // Advisory locks return void, which Prisma cannot deserialize as a query row.
          await tx.$executeRaw`
            SELECT pg_advisory_xact_lock(hashtextextended('topomare-provider-sign-in-notice', 0))
          `;
          const now = this.now();
          const existing = await tx.topomareProviderSignInNoticeReceipt.findUnique({
            where: { idempotencyKey: input.idempotencyKey }
          });
          if (existing) {
            if (existing.requestSha256 !== input.requestSha256) return { status: 'CONFLICT' as const };
            if (existing.state === 'SENT') return { status: 'SENT' as const };
            if (existing.claimExpiresAt && existing.claimExpiresAt.getTime() > now.getTime()) {
              return { status: 'IN_PROGRESS' as const };
            }
            // An expired lease means the previous worker died mid-delivery. The
            // provider send key is deterministic, so re-claiming cannot double-send
            // through an idempotent transport; it keeps its original rate slot.
            const claimToken = randomUUID();
            const taken = await tx.topomareProviderSignInNoticeReceipt.updateMany({
              where: { idempotencyKey: existing.idempotencyKey, state: 'PROCESSING', claimToken: existing.claimToken },
              data: { claimToken, claimExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS) }
            });
            if (taken.count !== 1) throw new RetryClaimError();
            return { status: 'CLAIMED' as const, claimToken };
          }
          await tx.topomareProviderSignInNoticeReceipt.deleteMany({
            where: { createdAt: { lt: new Date(now.getTime() - RECEIPT_RETENTION_MS) } }
          });
          const recent = await tx.topomareProviderSignInNoticeReceipt.count({
            where: {
              recipientSha256: input.recipientSha256,
              createdAt: { gt: new Date(now.getTime() - input.rateWindowMs) }
            }
          });
          if (recent >= input.recipientLimit) return { status: 'RATE_LIMITED' as const };
          const claimToken = randomUUID();
          await tx.topomareProviderSignInNoticeReceipt.create({
            data: {
              idempotencyKey: input.idempotencyKey,
              requestSha256: input.requestSha256,
              recipientSha256: input.recipientSha256,
              state: 'PROCESSING',
              claimToken,
              claimExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
              createdAt: now
            }
          });
          return { status: 'CLAIMED' as const, claimToken };
        });
      } catch (error) {
        if (error instanceof RetryClaimError || isRetryableTransactionError(error)) continue;
        throw error;
      }
    }
    return { status: 'IN_PROGRESS' };
  }

  async complete(input: { idempotencyKey: string; claimToken: string; providerMessageId: string }): Promise<void> {
    const completed = await this.db.topomareProviderSignInNoticeReceipt.updateMany({
      where: { idempotencyKey: input.idempotencyKey, state: 'PROCESSING', claimToken: input.claimToken },
      data: {
        state: 'SENT',
        claimToken: null,
        claimExpiresAt: null,
        providerMessageId: input.providerMessageId,
        sentAt: this.now()
      }
    });
    if (completed.count !== 1) {
      throw new Error('Topomare provider sign-in notice claim could not be completed.');
    }
  }

  async release(input: { idempotencyKey: string; claimToken: string }): Promise<void> {
    await this.db.topomareProviderSignInNoticeReceipt.deleteMany({
      where: { idempotencyKey: input.idempotencyKey, state: 'PROCESSING', claimToken: input.claimToken }
    });
  }
}

class RetryClaimError extends Error {}

function isRetryableTransactionError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError
    && (error.code === 'P2002' || error.code === 'P2034');
}
