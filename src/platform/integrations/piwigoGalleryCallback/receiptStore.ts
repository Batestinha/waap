import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';

const CALLBACK_CLAIM_LEASE_MS = 60_000;

export type PiwigoGalleryCallbackClaim =
  | { status: 'CLAIMED'; claimToken: string }
  | { status: 'PROCESSED' }
  | { status: 'IN_PROGRESS' };

export interface PiwigoGalleryCallbackReceiptStore {
  claim(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
  }): Promise<PiwigoGalleryCallbackClaim>;
  complete(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
    claimToken: string;
  }): Promise<void>;
  release(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
    claimToken: string;
  }): Promise<void>;
}

export class PiwigoGalleryCallbackReplayConflictError extends Error {
  constructor() {
    super('Piwigo Gallery callback event replayed with divergent payload bytes.');
    this.name = 'PiwigoGalleryCallbackReplayConflictError';
  }
}

export class PrismaPiwigoGalleryCallbackReceiptStore implements PiwigoGalleryCallbackReceiptStore {
  constructor(
    private readonly db: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  async claim(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
  }): Promise<PiwigoGalleryCallbackClaim> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const now = this.now();
      const claimToken = randomUUID();
      const claimExpiresAt = new Date(now.getTime() + CALLBACK_CLAIM_LEASE_MS);
      try {
        await this.db.piwigoGalleryCallbackReceipt.create({
          data: {
            whatsAppAccountId: input.whatsAppAccountId,
            eventId: input.eventId,
            payloadSha256: input.payloadSha256,
            state: 'PROCESSING',
            claimToken,
            claimExpiresAt
          }
        });
        return { status: 'CLAIMED', claimToken };
      } catch (error) {
        if (!isUniqueConstraint(error)) throw error;
      }

      const existing = await this.db.piwigoGalleryCallbackReceipt.findUnique({
        where: {
          whatsAppAccountId_eventId: {
            whatsAppAccountId: input.whatsAppAccountId,
            eventId: input.eventId
          }
        }
      });
      if (!existing) continue;
      if (existing.payloadSha256 !== input.payloadSha256) {
        throw new PiwigoGalleryCallbackReplayConflictError();
      }
      if (existing.state === 'PROCESSED') return { status: 'PROCESSED' };
      if (
        existing.state !== 'PROCESSING'
        || !existing.claimToken
        || !existing.claimExpiresAt
      ) {
        throw new Error('Piwigo Gallery callback receipt has an invalid lifecycle state.');
      }
      if (existing.claimExpiresAt.getTime() > now.getTime()) return { status: 'IN_PROGRESS' };

      const takenOver = await this.db.piwigoGalleryCallbackReceipt.updateMany({
        where: {
          id: existing.id,
          state: 'PROCESSING',
          payloadSha256: input.payloadSha256,
          claimToken: existing.claimToken,
          claimExpiresAt: { lte: now }
        },
        data: { claimToken, claimExpiresAt }
      });
      if (takenOver.count === 1) return { status: 'CLAIMED', claimToken };
    }
    return { status: 'IN_PROGRESS' };
  }

  async complete(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
    claimToken: string;
  }): Promise<void> {
    const completed = await this.db.piwigoGalleryCallbackReceipt.updateMany({
      where: {
        whatsAppAccountId: input.whatsAppAccountId,
        eventId: input.eventId,
        payloadSha256: input.payloadSha256,
        state: 'PROCESSING',
        claimToken: input.claimToken
      },
      data: {
        state: 'PROCESSED',
        claimToken: null,
        claimExpiresAt: null,
        processedAt: this.now()
      }
    });
    if (completed.count !== 1) {
      throw new Error('Piwigo Gallery callback claim could not be completed.');
    }
  }

  async release(input: {
    whatsAppAccountId: string;
    eventId: string;
    payloadSha256: string;
    claimToken: string;
  }): Promise<void> {
    await this.db.piwigoGalleryCallbackReceipt.deleteMany({
      where: {
        whatsAppAccountId: input.whatsAppAccountId,
        eventId: input.eventId,
        payloadSha256: input.payloadSha256,
        state: 'PROCESSING',
        claimToken: input.claimToken
      }
    });
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
