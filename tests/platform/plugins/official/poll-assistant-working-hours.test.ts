import { describe, expect, it } from 'vitest';
import {
  isWithinPollAssistantWorkingHours,
  nextPollAssistantWorkingHoursOpening,
  pollAssistantAutomationPolicySnapshotSchema,
  pollAssistantWorkingHoursSchema,
  pollAssistantPolicyNotBefore
} from '../../../../.cache/official-plugin-tests/poll-assistant/src/workingHours';

describe('Poll Assistant automation working hours', () => {
  it('supports default overnight windows without extending past their following-day end', () => {
    const schedule = pollAssistantWorkingHoursSchema.parse({});

    expect(isWithinPollAssistantWorkingHours(
      new Date('2026-01-10T00:30:00.000Z'),
      'Europe/Lisbon',
      schedule
    )).toBe(true);
    expect(isWithinPollAssistantWorkingHours(
      new Date('2026-01-10T01:00:00.000Z'),
      'Europe/Lisbon',
      schedule
    )).toBe(false);
    expect(nextPollAssistantWorkingHoursOpening(
      new Date('2026-01-10T01:00:00.000Z'),
      'Europe/Lisbon',
      schedule
    ).toISOString()).toBe('2026-01-10T12:00:00.000Z');
  });

  it('evaluates multiple weekly windows in the configured timezone across DST', () => {
    const schedule = pollAssistantWorkingHoursSchema.parse({
      windows: [
        { days: [0], start: '01:30', end: '03:00' },
        { days: [1, 3], start: '16:00', end: '18:00' }
      ]
    });

    expect(nextPollAssistantWorkingHoursOpening(
      new Date('2026-03-29T00:45:00.000Z'),
      'Europe/Lisbon',
      schedule
    ).toISOString()).toBe('2026-03-29T01:00:00.000Z');
    expect(isWithinPollAssistantWorkingHours(
      new Date('2026-10-25T01:40:00.000Z'),
      'Europe/Lisbon',
      schedule
    )).toBe(true);
  });

  it('keeps caller bypass in the immutable policy snapshot', () => {
    const enforced = pollAssistantAutomationPolicySnapshotSchema.parse({
      timezone: 'Europe/Lisbon',
      workingHours: { windows: [{ days: [1], start: '12:00', end: '13:00' }] },
      bypassWorkingHours: false
    });
    const bypassed = pollAssistantAutomationPolicySnapshotSchema.parse({
      ...enforced,
      bypassWorkingHours: true
    });
    const instant = new Date('2026-08-10T09:00:00.000Z');

    expect(pollAssistantPolicyNotBefore(instant, enforced).toISOString())
      .toBe('2026-08-10T11:00:00.000Z');
    expect(pollAssistantPolicyNotBefore(instant, bypassed)).toBe(instant);
  });
});
