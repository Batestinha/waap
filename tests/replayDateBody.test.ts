import { describe, expect, it } from 'vitest';
import { parseReplayDate } from '../src/platform/chatArchive/replayDate';

describe('archive replay date boundaries', () => {
  it('includes the entire final UTC day, even across a month boundary', () => {
    expect(parseReplayDate('2026-11-30', '--since')).toBe('2026-11-30T00:00:00.000Z');
    expect(parseReplayDate('2026-11-30', '--until')).toBe('2026-12-01T00:00:00.000Z');
    expect(parseReplayDate('2026-11-30T10:00:00+01:00', '--until')).toBe('2026-11-30T09:00:00.000Z');
  });
  it.each(['', '2026-02-29', 'not-a-date'])('rejects invalid dates (%s)', value => {
    expect(() => parseReplayDate(value, '--until')).toThrow('--until');
  });
});
