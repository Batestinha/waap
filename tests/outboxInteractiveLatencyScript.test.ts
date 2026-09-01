import { describe, expect, it, vi } from 'vitest';
import {
  nearestRankPercentile,
  parseInteractiveLatencyArgs,
  runInteractiveLatencyCheck
} from '../scripts/outbox-interactive-latency';

describe('interactive outbox latency check', () => {
  it('parses the deployment window and bounded acceptance settings', () => {
    expect(parseInteractiveLatencyArgs([
      '--since', '2026-09-01T12:00:00.000Z',
      '--min-samples=20',
      '--max-p95-ms', '3000',
      '--runtime-binding-id', 'runtime-1'
    ])).toEqual({
      since: new Date('2026-09-01T12:00:00.000Z'),
      minSamples: 20,
      maxP95Ms: 3_000,
      runtimeBindingId: 'runtime-1'
    });
    expect(() => parseInteractiveLatencyArgs([])).toThrow('Missing required --since');
    expect(() => parseInteractiveLatencyArgs(['--since', 'invalid'])).toThrow('ISO-8601');
  });

  it('uses nearest-rank p95', () => {
    expect(nearestRankPercentile(Array.from({ length: 20 }, (_, index) => index + 1), 0.95)).toBe(19);
  });

  it('accepts at least 20 healthy first-attempt samples below three seconds', async () => {
    const since = new Date('2026-09-01T12:00:00.000Z');
    const list = vi.fn().mockResolvedValue(Array.from({ length: 20 }, (_, index) => ({
      createdAt: new Date(since.getTime() + index * 2_000),
      sentAt: new Date(since.getTime() + index * 2_000 + 1_000 + index * 25),
      attempts: 1
    })));
    const write = vi.fn();

    await expect(runInteractiveLatencyCheck({
      argv: ['--since', since.toISOString(), '--runtime-binding-id', 'runtime-1'],
      store: { list },
      stdout: { write } as never
    })).resolves.toEqual({ samples: 20, p95Ms: 1_450, passed: true });

    expect(list).toHaveBeenCalledWith({
      runtimeBindingId: 'runtime-1',
      since,
      limit: 1_000
    });
    expect(write).toHaveBeenCalledWith(expect.stringContaining('"passed": true'));
  });

  it('refuses insufficient samples and p95 at or above the target', async () => {
    await expect(runInteractiveLatencyCheck({
      argv: ['--since', '2026-09-01T12:00:00.000Z', '--runtime-binding-id', 'runtime-1'],
      store: { list: vi.fn().mockResolvedValue([]) }
    })).rejects.toThrow('Need at least 20');

    const slowRows = Array.from({ length: 20 }, (_, index) => ({
      createdAt: new Date(index * 10_000),
      sentAt: new Date(index * 10_000 + (index === 0 ? 2_000 : 3_000)),
      attempts: 1
    }));
    await expect(runInteractiveLatencyCheck({
      argv: ['--since', '2026-09-01T12:00:00.000Z', '--runtime-binding-id', 'runtime-1'],
      store: { list: vi.fn().mockResolvedValue(slowRows) },
      stdout: { write: vi.fn() } as never
    })).rejects.toThrow('is not below 3000 ms');
  });
});
