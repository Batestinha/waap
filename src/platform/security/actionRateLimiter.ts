import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { resolveRuntimeBindingId } from '../tenancy/accountTenant';

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterMs?: number | undefined;
}

export class ActionRateLimiter {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly windowMs = 60_000,
    private readonly runtimeBindingId = resolveRuntimeBindingId()
  ) {}

  async attempt(input: {
    actorIdentityId: string;
    action: string;
    unitId?: string | undefined;
    profileId?: string | undefined;
    groupId?: string | undefined;
    now?: Date | undefined;
  }): Promise<RateLimitDecision> {
    const now = input.now ?? new Date();
    const scopeKey = input.profileId ? 'profile/' + input.profileId : input.unitId ?? input.groupId ?? 'global';
    const existing = await this.db.actionRateLimit.findUnique({
      where: {
        runtimeBindingId_actorIdentityId_action_scopeKey: {
          runtimeBindingId: this.runtimeBindingId,
          actorIdentityId: input.actorIdentityId,
          action: input.action,
          scopeKey
        }
      }
    });

    if (existing) {
      const elapsedMs = now.getTime() - existing.lastAttemptAt.getTime();
      if (elapsedMs < this.windowMs) {
        return {
          allowed: false,
          retryAfterMs: this.windowMs - elapsedMs
        };
      }
    }

    await this.db.actionRateLimit.upsert({
      where: {
        runtimeBindingId_actorIdentityId_action_scopeKey: {
          runtimeBindingId: this.runtimeBindingId,
          actorIdentityId: input.actorIdentityId,
          action: input.action,
          scopeKey
        }
      },
      create: {
        runtimeBindingId: this.runtimeBindingId,
        actorIdentityId: input.actorIdentityId,
        action: input.action,
        unitId: input.unitId ?? null,
        scopeKey,
        lastAttemptAt: now
      },
      update: {
        unitId: input.unitId ?? null,
        lastAttemptAt: now
      }
    });

    return { allowed: true };
  }
}
