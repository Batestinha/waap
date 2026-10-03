import { describe, expect, it, vi } from 'vitest';
import { ActionRateLimiter } from '../src/platform/security/actionRateLimiter';

describe('ActionRateLimiter', () => {
  it('blocks repeated dangerous actions inside the same scope window', async () => {
    const rows = new Map<string, { lastAttemptAt: Date }>();
    const db = {
      actionRateLimit: {
        findUnique: vi.fn(async ({ where }) => rows.get(key(where.runtimeBindingId_actorIdentityId_action_scopeKey)) ?? null),
        upsert: vi.fn(async ({ where, create, update }) => {
          rows.set(key(where.runtimeBindingId_actorIdentityId_action_scopeKey), {
            lastAttemptAt: update.lastAttemptAt ?? create.lastAttemptAt
          });
        })
      }
    };
    const limiter = new ActionRateLimiter(db as never, 60_000);

    await expect(limiter.attempt({
      actorIdentityId: 'identity-owner',
      action: 'group.leave',
      scopeId: 'scope-1',
      now: new Date('2026-06-10T00:00:00.000Z')
    })).resolves.toEqual({ allowed: true });

    await expect(limiter.attempt({
      actorIdentityId: 'identity-owner',
      action: 'group.leave',
      scopeId: 'scope-1',
      now: new Date('2026-06-10T00:00:30.000Z')
    })).resolves.toMatchObject({
      allowed: false,
      retryAfterMs: 30_000
    });
  });
});

function key(input: { runtimeBindingId: string; actorIdentityId: string; action: string; scopeKey: string }): string {
  return `${input.runtimeBindingId}:${input.actorIdentityId}:${input.action}:${input.scopeKey}`;
}
