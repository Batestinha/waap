export type Recurrence = 'once' | 'daily' | 'weekly';

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface ParsedScheduleTime {
  recurrence: Recurrence;
  nextRunAt: Date;
  dayOfWeek?: Weekday | undefined;
  timeOfDay?: string | undefined;
}

export function parseOneOffDate(input: string, now = new Date()): Date | undefined {
  const trimmed = input.trim();
  if (!trimmed) {
    return undefined;
  }
  const iso = Date.parse(trimmed);
  if (Number.isFinite(iso)) {
    const date = new Date(iso);
    return date.getTime() > now.getTime() ? date : undefined;
  }
  const local = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
  if (!local) {
    return undefined;
  }
  const [, year, month, day, hour, minute] = local;
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  return Number.isFinite(date.getTime()) && date.getTime() > now.getTime() ? date : undefined;
}

export function parseTimeOfDay(input: string): string | undefined {
  const match = input.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? `${match[1]}:${match[2]}` : undefined;
}

export function parseWeekday(input: string): Weekday | undefined {
  const normalized = input.trim().slice(0, 3).toLowerCase();
  return (WEEKDAYS as readonly string[]).includes(normalized) ? normalized as Weekday : undefined;
}

export function nextDailyRun(timeOfDay: string, after = new Date()): Date {
  const [hour, minute] = timeOfDay.split(':').map(Number) as [number, number];
  const next = new Date(after);
  next.setSeconds(0, 0);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= after.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}

export function nextWeeklyRun(dayOfWeek: Weekday, timeOfDay: string, after = new Date()): Date {
  const [hour, minute] = timeOfDay.split(':').map(Number) as [number, number];
  const targetDay = WEEKDAYS.indexOf(dayOfWeek);
  const next = new Date(after);
  next.setSeconds(0, 0);
  next.setHours(hour, minute, 0, 0);
  const daysAhead = (targetDay - next.getDay() + 7) % 7;
  next.setDate(next.getDate() + daysAhead);
  if (next.getTime() <= after.getTime()) {
    next.setDate(next.getDate() + 7);
  }
  return next;
}

export function parseScheduleSpec(args: string[], now = new Date()): { parsed?: ParsedScheduleTime; messageStart: number; error?: string } {
  const recurrence = args[0];
  if (recurrence === 'once') {
    const isoDate = parseOneOffDate(args[1] ?? '', now);
    if (isoDate) {
      return { parsed: { recurrence: 'once', nextRunAt: isoDate }, messageStart: 2 };
    }
    const localDate = parseOneOffDate(`${args[1] ?? ''} ${args[2] ?? ''}`, now);
    if (localDate) {
      return { parsed: { recurrence: 'once', nextRunAt: localDate }, messageStart: 3 };
    }
    return { messageStart: 1, error: 'Usage: once <ISO-or-local-time> <message>' };
  }
  if (recurrence === 'daily') {
    const timeOfDay = parseTimeOfDay(args[1] ?? '');
    return timeOfDay
      ? { parsed: { recurrence: 'daily', nextRunAt: nextDailyRun(timeOfDay, now), timeOfDay }, messageStart: 2 }
      : { messageStart: 1, error: 'Usage: daily <HH:mm> <message>' };
  }
  if (recurrence === 'weekly') {
    const dayOfWeek = parseWeekday(args[1] ?? '');
    const timeOfDay = parseTimeOfDay(args[2] ?? '');
    return dayOfWeek && timeOfDay
      ? { parsed: { recurrence: 'weekly', nextRunAt: nextWeeklyRun(dayOfWeek, timeOfDay, now), dayOfWeek, timeOfDay }, messageStart: 3 }
      : { messageStart: 1, error: 'Usage: weekly <day> <HH:mm> <message>' };
  }
  return { messageStart: 0, error: 'Usage: once|daily|weekly ...' };
}

export function computeNextRun(input: {
  recurrence: Recurrence;
  dayOfWeek?: Weekday | undefined;
  timeOfDay?: string | undefined;
}, after = new Date()): Date | undefined {
  if (input.recurrence === 'once') {
    return undefined;
  }
  if (input.recurrence === 'daily' && input.timeOfDay) {
    return nextDailyRun(input.timeOfDay, after);
  }
  if (input.recurrence === 'weekly' && input.dayOfWeek && input.timeOfDay) {
    return nextWeeklyRun(input.dayOfWeek, input.timeOfDay, after);
  }
  return undefined;
}
