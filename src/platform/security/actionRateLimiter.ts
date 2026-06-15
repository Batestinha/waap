import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterMs?: number | undefined;
}

export class ActionRateLimiter {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly windowMs = 60_000
  ) {}

  async attempt(input: {
    actorWid: string;
    action: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    now?: Date | undefined;
  }): Promise<RateLimitDecision> {
    const now = input.now ?? new Date();
    const scopeKey = input.scopeId ?? input.groupId ?? 'global';
    const existing = await this.db.actionRateLimit.findUnique({
      where: {
        actorWid_action_scopeKey: {
          actorWid: input.actorWid,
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
        actorWid_action_scopeKey: {
          actorWid: input.actorWid,
          action: input.action,
          scopeKey
        }
      },
      create: {
        actorWid: input.actorWid,
        action: input.action,
        scopeId: input.scopeId ?? null,
        scopeKey,
        lastAttemptAt: now
      },
      update: {
        scopeId: input.scopeId ?? null,
        lastAttemptAt: now
      }
    });

    return { allowed: true };
  }
}
