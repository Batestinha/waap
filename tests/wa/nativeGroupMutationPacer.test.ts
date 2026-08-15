import { describe, expect, it, vi } from 'vitest';
import { NativeGroupMutationPacer } from '../../src/platform/transport/nativeGroupMutationPacer';
import { TransportRateLimitError } from '../../src/platform/transport/transportErrors';

describe('NativeGroupMutationPacer', () => {
  it('waits for the quiet period plus bounded jitter between primitive mutations', async () => {
    const quietPeriodMs = 2_000;
    const jitterMs = 500;
    let nowMs = 10_000;
    const sleeps: number[] = [];
    const calls: string[] = [];
    const pacer = new NativeGroupMutationPacer({
      now: () => nowMs,
      policy: () => ({ quietPeriodMs, jitterMs }),
      random: () => 0.5,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        nowMs += milliseconds;
      }
    });

    await pacer.run(async () => {
      calls.push('first');
      nowMs += 125;
    });
    await pacer.run(async () => {
      calls.push('second');
    });

    expect(calls).toEqual(['first', 'second']);
    expect(sleeps).toEqual([
      quietPeriodMs + Math.floor(jitterMs * 0.5)
    ]);
  });

  it('subtracts work already elapsed after the prior mutation', async () => {
    const quietPeriodMs = 2_000;
    let nowMs = 20_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      nowMs += milliseconds;
    });
    const pacer = new NativeGroupMutationPacer({
      now: () => nowMs,
      policy: () => ({ quietPeriodMs, jitterMs: 0 }),
      random: () => 0,
      sleep
    });

    await pacer.run(async () => undefined);
    nowMs += 750;
    await pacer.run(async () => undefined);

    expect(sleep).toHaveBeenCalledWith(quietPeriodMs - 750, expect.any(AbortSignal));
  });

  it('measures elapsed time after awaiting the current live policy', async () => {
    let nowMs = 30_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      nowMs += milliseconds;
    });
    const pacer = new NativeGroupMutationPacer({
      now: () => nowMs,
      policy: async () => {
        nowMs += 700;
        return { quietPeriodMs: 2_000, jitterMs: 0 };
      },
      sleep
    });

    await pacer.run(async () => undefined);
    await pacer.run(async () => undefined);

    expect(sleep).toHaveBeenCalledWith(1_300, expect.any(AbortSignal));
  });

  it('cancels a pending quiet-period wait when the owner closes', async () => {
    const pacer = new NativeGroupMutationPacer({
      policy: () => ({ quietPeriodMs: 60_000, jitterMs: 0 })
    });
    await pacer.run(async () => undefined);
    const mutation = vi.fn(async () => undefined);
    const pending = pacer.run(mutation);

    pacer.close();

    await expect(pending).rejects.toThrow('cancelled');
    expect(mutation).not.toHaveBeenCalled();
  });

  it('propagates a structured 429 unchanged and never replays the mutation', async () => {
    const rateLimit = new TransportRateLimitError({
      providerId: 'baileys',
      method: 'linkCommunityGroup',
      source: 'provider',
      outcome: 'unknown'
    });
    const mutation = vi.fn(async () => {
      throw rateLimit;
    });
    const pacer = new NativeGroupMutationPacer();

    await expect(pacer.run(mutation)).rejects.toBe(rateLimit);
    expect(mutation).toHaveBeenCalledOnce();
  });
});
