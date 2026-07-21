import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { resolveWhatsAppAccountId, resolveRuntimeBindingId } from '../tenancy/accountTenant';

const DEFAULT_LEASE_TTL_MS = 30000;

export class RuntimeLeaseService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, resolveWhatsAppAccountId())
  ) {}

  async acquire(input: {
    whatsAppAccountId: string;
    workflowKey: string;
    ttlMs?: number | undefined;
  }): Promise<boolean> {
    if (!this.runtimeBindingId) {
      return true;
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + Math.max(1000, input.ttlMs ?? DEFAULT_LEASE_TTL_MS));
    const leaseKey = {
      whatsAppAccountId_workflowKey: {
        whatsAppAccountId: input.whatsAppAccountId,
        workflowKey: input.workflowKey
      }
    };

    const updated = await this.db.runtimeLease.updateMany({
      where: {
        whatsAppAccountId: input.whatsAppAccountId,
        workflowKey: input.workflowKey,
        OR: [
          { runtimeBindingId: this.runtimeBindingId },
          { expiresAt: { lt: now } }
        ]
      },
      data: {
        runtimeBindingId: this.runtimeBindingId,
        expiresAt,
        fencingToken: { increment: 1 }
      }
    });
    if (updated.count === 1) {
      return true;
    }

    const existing = await this.db.runtimeLease.findUnique({
      where: leaseKey,
      select: { id: true }
    });
    if (existing) {
      return false;
    }

    try {
      await this.db.runtimeLease.create({
        data: {
          whatsAppAccountId: input.whatsAppAccountId,
          workflowKey: input.workflowKey,
          runtimeBindingId: this.runtimeBindingId,
          expiresAt
        }
      });
      return true;
    } catch (error) {
      if (!isUniqueConstraint(error)) {
        throw error;
      }
      return false;
    }
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
