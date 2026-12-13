import { describe, expect, it, vi } from 'vitest';
import type { BotQueuedJob } from '../../src/platform/jobs/botJobProcessor';
import { processBotJob, rateLimitRetryAt } from '../../src/platform/jobs/botJobProcessor';
import { TransportRateLimitError } from '../../src/platform/transport/transportErrors';
import { PrivateMessageHeldError } from '../../src/platform/transport/privateMessageSafety';
import type { BotJob, JobType } from '../../src/platform/jobs/jobTypes';

describe('processBotJob', () => {
  it('dispatches flow session expiration jobs through the flow engine', async () => {
    const flowEngine = {
      expireSessionIfDue: vi.fn().mockResolvedValue({ status: 'expired', flowSessionId: 'flow-session-1' })
    };

    await processBotJob({
      data: {
        type: 'flowSession.expire',
        payload: { flowSessionId: 'flow-session-1' }
      }
    } as unknown as BotQueuedJob, {
      flowEngine
    } as never);

    expect(flowEngine.expireSessionIfDue).toHaveBeenCalledWith('flow-session-1');
  });

  it('dispatches standalone flow prompt expiration jobs through the flow engine', async () => {
    const flowEngine = {
      expirePromptIfDue: vi.fn().mockResolvedValue({
        status: 'expired',
        flowPromptId: 'flow-prompt-1',
        noticeSent: true
      })
    };
    const transport = {};

    await processBotJob({
      data: {
        type: 'flowPrompt.expire',
        payload: { flowPromptId: 'flow-prompt-1' }
      }
    } as unknown as BotQueuedJob, {
      flowEngine,
      transport
    } as never);

    expect(flowEngine.expirePromptIfDue).toHaveBeenCalledWith('flow-prompt-1', transport);
  });
});

describe('rateLimitRetryAt', () => {
  const now = Date.parse('2026-12-03T02:32:51Z');
  const job = (overrides: Record<string, unknown> = {}) => ({ timestamp: now - 10_000, opts: { attempts: 3 }, ...overrides }) as never;
  const limit = (details: Partial<ConstructorParameters<typeof TransportRateLimitError>[0]> = {}) => new TransportRateLimitError({
    providerId: 'transport-governor', method: 'getGroupParticipantSnapshot', source: 'local_cooldown', outcome: 'not_attempted', ...details });

  it('waits until the account pause ends, plus a little, so waiting jobs do not all return at once', () => {
    const retryAt = new Date(now + 41_000);
    expect(rateLimitRetryAt(job(), limit({ retryAt }), now, () => 0)).toBe(now + 42_000);
    expect(rateLimitRetryAt(job(), limit({ retryAt }), now, () => 0.999)).toBe(now + 42_000 + 4_995);
  });

  it('waits a minute when WhatsApp refused and did not say how long, also through an error cause', () => {
    const refused = limit({ source: 'provider', outcome: 'rejected', method: 'setGroupDescription' });
    expect(rateLimitRetryAt(job(), new Error('hook failed', { cause: refused }), now, () => 0)).toBe(now + 61_000);
  });

  it('fails as before when the outcome is unknown, the sender wants a single try, the operation is not a group one, but keeps waiting through long pauses', () => {
    const retryAt = new Date(now + 41_000);
    expect(rateLimitRetryAt(job(), limit({ outcome: 'unknown', retryAt }), now)).toBeUndefined();
    expect(rateLimitRetryAt(job({ opts: { attempts: 1 } }), limit({ retryAt }), now)).toBeUndefined();
    expect(rateLimitRetryAt(job({ opts: {} }), limit({ retryAt }), now)).toBeUndefined();
    expect(rateLimitRetryAt(job(), limit({ method: 'sendText', retryAt }), now)).toBeUndefined();
    expect(rateLimitRetryAt(job({ timestamp: now - 7 * 3_600_000 }), limit({ retryAt }), now)).toBeGreaterThanOrEqual(retryAt.getTime());
    expect(rateLimitRetryAt(job(), new Error('other'), now)).toBeUndefined();
  });
});

describe('deferred plugin actions (12-09)', () => {
  const now = Date.parse('2026-12-09T20:00:00Z');
  const payload = { pluginId: 'p', scopeId: 's', groupWid: 'g@g.us', action: { type: 'message.pin', messageId: 'm', durationSeconds: 60 },
    deferredAt: new Date(now - 60_000).toISOString() };
  const deferredJob = { timestamp: now - 60_000, opts: { attempts: 1, delay: 30_000 }, data: { type: 'plugin.deferredAction', payload } } as never;

  it('replays the action through the plugin runtime', async () => {
    const replayDeferredAction = vi.fn().mockResolvedValue({ type: 'message.pin', status: 'executed' });
    await processBotJob(deferredJob, { pluginEvents: { replayDeferredAction } } as never);
    expect(replayDeferredAction).toHaveBeenCalledWith(payload);
  });

  it('waits again for any pace refusal, a held group message included, with its single attempt', () => {
    const held = new PrivateMessageHeldError({ retryAt: new Date(now + 20_000), reason: 'group-chat-pace', audience: 'group' });
    expect(rateLimitRetryAt(deferredJob, held, now, () => 0)).toBe(now + 21_000);
    const sendLimit = new TransportRateLimitError({ providerId: 'whatsmeow', method: 'sendText', source: 'provider', outcome: 'rejected', retryAfterMs: 5_000 });
    expect(rateLimitRetryAt(deferredJob, sendLimit, now, () => 0)).toBe(now + 6_000);
    expect(rateLimitRetryAt(deferredJob, new TransportRateLimitError({ providerId: 'whatsmeow', method: 'sendText', source: 'provider', outcome: 'unknown' }), now)).toBeUndefined();
    expect(rateLimitRetryAt(deferredJob, new Error('other'), now)).toBeUndefined();
  });
});
