import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { TopomareMfaWhatsappPurpose } from './service';

const CLAIM_LEASE_MS = 15_000;
const MAX_CLAIM_ATTEMPTS = 5;

export type TopomareMfaWhatsappClaim =
  | { status: 'CLAIMED'; claimToken: string }
  | { status: 'SENT' }
  | { status: 'IN_PROGRESS' }
  | { status: 'FAILED'; failureCode: string }
  | { status: 'AMBIGUOUS'; failureCode: string };

export interface TopomareMfaWhatsappReceiptStore {
  claim(input: {
    whatsAppAccountId: string;
    purpose: TopomareMfaWhatsappPurpose;
    fingerprintKeyNamespace: string;
    fingerprintKeyId: string;
    challengeHmac: string;
    recipientHmac: string;
    payloadHmac: string;
    accountRateHmac: string;
    recipientLimit: number;
    accountLimit: number;
    rateWindowMs: number;
  }): Promise<TopomareMfaWhatsappClaim>;
  complete(input: {
    whatsAppAccountId: string;
    purpose: TopomareMfaWhatsappPurpose;
    challengeHmac: string;
    payloadHmac: string;
    claimToken: string;
    providerReceiptHmac: string;
    providerAcceptedAt: Date;
  }): Promise<void>;
  fail(input: {
    whatsAppAccountId: string;
    purpose: TopomareMfaWhatsappPurpose;
    challengeHmac: string;
    payloadHmac: string;
    claimToken: string;
    state: 'FAILED' | 'AMBIGUOUS';
    failureCode: string;
  }): Promise<void>;
}

export class TopomareMfaWhatsappReplayConflictError extends Error {
  constructor() {
    super('Topomare MFA WhatsApp challenge was replayed with divergent protected payload bytes.');
    this.name = 'TopomareMfaWhatsappReplayConflictError';
  }
}

export class TopomareMfaWhatsappFingerprintNamespaceError extends Error {
  constructor() {
    super('Topomare MFA WhatsApp durable state belongs to a different fingerprint-key namespace.');
    this.name = 'TopomareMfaWhatsappFingerprintNamespaceError';
  }
}

export class TopomareMfaWhatsappRateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Topomare MFA WhatsApp delivery rate limit exceeded.');
    this.name = 'TopomareMfaWhatsappRateLimitError';
  }
}

export class PrismaTopomareMfaWhatsappReceiptStore implements TopomareMfaWhatsappReceiptStore {
  constructor(
    private readonly db: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  async assertFingerprintKeyNamespace(input: {
    whatsAppAccountId: string;
    fingerprintKeyNamespace: string;
    fingerprintKeyId: string;
  }): Promise<void> {
    await this.assertFingerprintKeyNamespaceIn(this.db, input);
  }

  async claim(input: {
    whatsAppAccountId: string;
    purpose: TopomareMfaWhatsappPurpose;
    fingerprintKeyNamespace: string;
    fingerprintKeyId: string;
    challengeHmac: string;
    recipientHmac: string;
    payloadHmac: string;
    accountRateHmac: string;
    recipientLimit: number;
    accountLimit: number;
    rateWindowMs: number;
  }): Promise<TopomareMfaWhatsappClaim> {
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      try {
        return await this.db.$transaction(async (tx) => {
          const now = this.now();
          await this.assertFingerprintKeyNamespaceIn(tx, input);
          const existing = await tx.topomareMfaWhatsappReceipt.findUnique({
            where: {
              fingerprintKeyNamespace_purpose_challengeHmac: {
                fingerprintKeyNamespace: input.fingerprintKeyNamespace,
                purpose: input.purpose,
                challengeHmac: input.challengeHmac
              }
            }
          });
          if (existing) {
            if (
              existing.fingerprintKeyNamespace !== input.fingerprintKeyNamespace
              || existing.fingerprintKeyId !== input.fingerprintKeyId
            ) {
              throw new TopomareMfaWhatsappFingerprintNamespaceError();
            }
            if (
              existing.recipientHmac !== input.recipientHmac
              || existing.payloadHmac !== input.payloadHmac
            ) {
              throw new TopomareMfaWhatsappReplayConflictError();
            }
            if (existing.state === 'SENT' && existing.providerReceiptHmac) {
              return { status: 'SENT' as const };
            }
            if (existing.state === 'FAILED' && existing.failureCode) {
              return { status: 'FAILED' as const, failureCode: existing.failureCode };
            }
            if (existing.state === 'AMBIGUOUS' && existing.failureCode) {
              return { status: 'AMBIGUOUS' as const, failureCode: existing.failureCode };
            }
            if (
              existing.state !== 'PROCESSING'
              || !existing.claimToken
              || !existing.claimExpiresAt
            ) {
              throw new Error('Topomare MFA WhatsApp receipt has an invalid lifecycle state.');
            }
            if (existing.claimExpiresAt.getTime() > now.getTime()) {
              return { status: 'IN_PROGRESS' as const };
            }
            const markedAmbiguous = await tx.topomareMfaWhatsappReceipt.updateMany({
              where: {
                id: existing.id,
                state: 'PROCESSING',
                claimToken: existing.claimToken,
                claimExpiresAt: { lte: now }
              },
              data: {
                state: 'AMBIGUOUS',
                claimToken: null,
                claimExpiresAt: null,
                failureCode: 'claim_expired'
              }
            });
            if (markedAmbiguous.count !== 1) throw new RetryTopomareMfaClaimError();
            return { status: 'AMBIGUOUS' as const, failureCode: 'claim_expired' };
          }

          const claimToken = randomUUID();
          await tx.topomareMfaWhatsappReceipt.create({
            data: {
              whatsAppAccountId: input.whatsAppAccountId,
              purpose: input.purpose,
              fingerprintKeyNamespace: input.fingerprintKeyNamespace,
              fingerprintKeyId: input.fingerprintKeyId,
              challengeHmac: input.challengeHmac,
              recipientHmac: input.recipientHmac,
              payloadHmac: input.payloadHmac,
              state: 'PROCESSING',
              claimToken,
              claimExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS)
            }
          });

          const windowStartedAt = new Date(
            Math.floor(now.getTime() / input.rateWindowMs) * input.rateWindowMs
          );
          const windowExpiresAt = new Date(windowStartedAt.getTime() + input.rateWindowMs);
          await this.consumeRateDimension(tx, {
            whatsAppAccountId: input.whatsAppAccountId,
            dimension: 'ACCOUNT',
            fingerprintKeyNamespace: input.fingerprintKeyNamespace,
            fingerprintKeyId: input.fingerprintKeyId,
            dimensionHmac: input.accountRateHmac,
            windowStartedAt,
            windowExpiresAt,
            limit: input.accountLimit,
            now
          });
          await this.consumeRateDimension(tx, {
            whatsAppAccountId: input.whatsAppAccountId,
            dimension: 'RECIPIENT',
            fingerprintKeyNamespace: input.fingerprintKeyNamespace,
            fingerprintKeyId: input.fingerprintKeyId,
            dimensionHmac: input.recipientHmac,
            windowStartedAt,
            windowExpiresAt,
            limit: input.recipientLimit,
            now
          });
          await tx.topomareMfaWhatsappRateWindow.deleteMany({
            where: {
              whatsAppAccountId: input.whatsAppAccountId,
              windowExpiresAt: { lte: now }
            }
          });
          return { status: 'CLAIMED' as const, claimToken };
        }, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable
        });
      } catch (error) {
        if (error instanceof RetryTopomareMfaClaimError || isRetryableTransactionError(error)) {
          continue;
        }
        throw error;
      }
    }
    return { status: 'IN_PROGRESS' };
  }

  async complete(input: {
    whatsAppAccountId: string;
    purpose: TopomareMfaWhatsappPurpose;
    challengeHmac: string;
    payloadHmac: string;
    claimToken: string;
    providerReceiptHmac: string;
    providerAcceptedAt: Date;
  }): Promise<void> {
    const completed = await this.db.topomareMfaWhatsappReceipt.updateMany({
      where: {
        whatsAppAccountId: input.whatsAppAccountId,
        purpose: input.purpose,
        challengeHmac: input.challengeHmac,
        payloadHmac: input.payloadHmac,
        state: 'PROCESSING',
        claimToken: input.claimToken
      },
      data: {
        state: 'SENT',
        claimToken: null,
        claimExpiresAt: null,
        providerReceiptHmac: input.providerReceiptHmac,
        providerAcceptedAt: input.providerAcceptedAt,
        sentAt: this.now()
      }
    });
    if (completed.count !== 1) {
      throw new Error('Topomare MFA WhatsApp delivery claim could not be completed.');
    }
  }

  async fail(input: {
    whatsAppAccountId: string;
    purpose: TopomareMfaWhatsappPurpose;
    challengeHmac: string;
    payloadHmac: string;
    claimToken: string;
    state: 'FAILED' | 'AMBIGUOUS';
    failureCode: string;
  }): Promise<void> {
    await this.db.topomareMfaWhatsappReceipt.updateMany({
      where: {
        whatsAppAccountId: input.whatsAppAccountId,
        purpose: input.purpose,
        challengeHmac: input.challengeHmac,
        payloadHmac: input.payloadHmac,
        state: 'PROCESSING',
        claimToken: input.claimToken
      },
      data: {
        state: input.state,
        claimToken: null,
        claimExpiresAt: null,
        failureCode: input.failureCode
      }
    });
  }

  private async consumeRateDimension(
    tx: Prisma.TransactionClient,
    input: {
      whatsAppAccountId: string;
      dimension: 'ACCOUNT' | 'RECIPIENT';
      fingerprintKeyNamespace: string;
      fingerprintKeyId: string;
      dimensionHmac: string;
      windowStartedAt: Date;
      windowExpiresAt: Date;
      limit: number;
      now: Date;
    }
  ): Promise<void> {
    const rate = await tx.topomareMfaWhatsappRateWindow.upsert({
      where: {
        whatsAppAccountId_dimension_dimensionHmac_windowStartedAt: {
          whatsAppAccountId: input.whatsAppAccountId,
          dimension: input.dimension,
          dimensionHmac: input.dimensionHmac,
          windowStartedAt: input.windowStartedAt
        }
      },
      create: {
        whatsAppAccountId: input.whatsAppAccountId,
        dimension: input.dimension,
        fingerprintKeyNamespace: input.fingerprintKeyNamespace,
        fingerprintKeyId: input.fingerprintKeyId,
        dimensionHmac: input.dimensionHmac,
        windowStartedAt: input.windowStartedAt,
        windowExpiresAt: input.windowExpiresAt,
        count: 1
      },
      update: { count: { increment: 1 } }
    });
    if (rate.count > input.limit) {
      throw new TopomareMfaWhatsappRateLimitError(Math.max(
        1,
        Math.ceil((input.windowExpiresAt.getTime() - input.now.getTime()) / 1_000)
      ));
    }
  }

  private async assertFingerprintKeyNamespaceIn(
    db: Pick<Prisma.TransactionClient, 'topomareMfaWhatsappReceipt' | 'topomareMfaWhatsappRateWindow'>,
    input: {
      whatsAppAccountId: string;
      fingerprintKeyNamespace: string;
      fingerprintKeyId: string;
    }
  ): Promise<void> {
    const mismatch = {
      OR: [{ whatsAppAccountId: input.whatsAppAccountId }, { fingerprintKeyNamespace: input.fingerprintKeyNamespace }],
      NOT: {
        fingerprintKeyNamespace: input.fingerprintKeyNamespace,
        fingerprintKeyId: input.fingerprintKeyId
      }
    };
    const [receipt, rateWindow] = await Promise.all([
      db.topomareMfaWhatsappReceipt.findFirst({ where: mismatch, select: { id: true } }),
      db.topomareMfaWhatsappRateWindow.findFirst({ where: mismatch, select: { id: true } })
    ]);
    if (receipt || rateWindow) throw new TopomareMfaWhatsappFingerprintNamespaceError();
  }
}

class RetryTopomareMfaClaimError extends Error {}

function isRetryableTransactionError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError
    && (error.code === 'P2002' || error.code === 'P2034');
}
