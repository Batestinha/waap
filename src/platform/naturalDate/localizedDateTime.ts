import type { ParsedResult } from 'chrono-node';
import { chronoParserForLocale } from './chronoLocale';

const STRICT_LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/;
const STRICT_LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const PORTUGUESE_WEEKDAY_INDEX: Record<string, number> = {
  domingo: 0,
  segunda: 1,
  terca: 2,
  quarta: 3,
  quinta: 4,
  sexta: 5,
  sabado: 6
};

export interface LocalizedDateParts {
  year: number;
  month: number;
  day: number;
}

export interface LocalizedDateTimeParseOptions {
  timezone: string;
  locale: string;
  now?: Date | undefined;
}

export type LocalizedDateTimeParseResult =
  | {
      status: 'ok';
      raw: string;
      date: Date;
      hadExplicitTime: true;
    }
  | {
      status: 'missing_time';
      raw: string;
      date: LocalizedDateParts;
    }
  | {
      status: 'invalid';
      reason: 'empty' | 'unrecognized' | 'unsupported_locale';
    };

/**
 * Parses an absolute or natural-language date/time without applying a domain
 * horizon. Inputs without an explicit offset are interpreted in `timezone`.
 */
export function parseLocalizedDateTimeInput(
  input: string,
  options: LocalizedDateTimeParseOptions
): LocalizedDateTimeParseResult {
  const raw = input.trim();
  const now = options.now ?? new Date();
  if (!raw) {
    return { status: 'invalid', reason: 'empty' };
  }

  const strictDate = parseStrictDateTime(raw, options);
  if (strictDate.status !== 'invalid' || strictDate.reason !== 'unrecognized') {
    return strictDate;
  }

  const portugueseRelative = parsePortugueseRelativeDateTime(raw, options, now);
  if (
    portugueseRelative.status !== 'invalid'
    || portugueseRelative.reason !== 'unrecognized'
  ) {
    return portugueseRelative;
  }

  const portugueseWeekday = parsePortugueseUpcomingWeekdayDateTime(raw, options, now);
  if (portugueseWeekday.status !== 'invalid' || portugueseWeekday.reason !== 'unrecognized') {
    return portugueseWeekday;
  }

  const parser = chronoParserForLocale(options.locale);
  if (!parser) {
    return { status: 'invalid', reason: 'unsupported_locale' };
  }
  const referenceTimezone = timezoneOffsetMinutes(now, options.timezone);
  if (referenceTimezone === undefined) {
    return { status: 'invalid', reason: 'unrecognized' };
  }
  const result = parser.parse(normalizeNaturalInputForLocale(raw, options.locale), {
    instant: now,
    timezone: referenceTimezone
  }, {
    forwardDate: true
  })[0];
  return result
    ? chronoResultToLocalizedResult(result, raw, options)
    : { status: 'invalid', reason: 'unrecognized' };
}

function parseStrictDateTime(
  raw: string,
  options: LocalizedDateTimeParseOptions
): LocalizedDateTimeParseResult {
  if (ISO_WITH_ZONE.test(raw)) {
    const date = validDate(new Date(raw));
    return date
      ? { status: 'ok', raw, date, hadExplicitTime: true }
      : { status: 'invalid', reason: 'unrecognized' };
  }

  const localDateTime = raw.match(STRICT_LOCAL_DATE_TIME);
  if (localDateTime) {
    const [, year, month, day, hour, minute] = localDateTime;
    const date = zonedDateTimeToUtc({
      year: Number(year),
      month: Number(month),
      day: Number(day),
      hour: Number(hour),
      minute: Number(minute),
      timezone: options.timezone
    });
    return date
      ? { status: 'ok', raw, date, hadExplicitTime: true }
      : { status: 'invalid', reason: 'unrecognized' };
  }

  const localDate = raw.match(STRICT_LOCAL_DATE);
  if (localDate) {
    const date = {
      year: Number(localDate[1]),
      month: Number(localDate[2]),
      day: Number(localDate[3])
    };
    return validLocalDateParts(date)
      ? { status: 'missing_time', raw, date }
      : { status: 'invalid', reason: 'unrecognized' };
  }

  return { status: 'invalid', reason: 'unrecognized' };
}

function parsePortugueseRelativeDateTime(
  raw: string,
  options: LocalizedDateTimeParseOptions,
  now: Date
): LocalizedDateTimeParseResult {
  if (localeLanguage(options.locale) !== 'pt') {
    return { status: 'invalid', reason: 'unrecognized' };
  }
  const match = normalizePortugueseMatchText(raw).match(
    /\b(?:daqui\s+a|dentro\s+de|em)\s+(\d{1,3})\s+(minutos?|horas?|dias?|semanas?)(?:\s*(?:as|a|ao)?\s*(\d{1,2})(?::|h)?(\d{2})?)?\b/i
  );
  if (!match) {
    return { status: 'invalid', reason: 'unrecognized' };
  }
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase() ?? '';
  const hourText = match[3];
  const minuteText = match[4];
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return { status: 'invalid', reason: 'unrecognized' };
  }

  if (unit.startsWith('minuto')) {
    return {
      status: 'ok',
      raw,
      date: new Date(now.getTime() + amount * 60_000),
      hadExplicitTime: true
    };
  }
  if (unit.startsWith('hora')) {
    return {
      status: 'ok',
      raw,
      date: new Date(now.getTime() + amount * 3_600_000),
      hadExplicitTime: true
    };
  }

  const nowLocal = localDateTimeParts(now, options.timezone);
  if (!nowLocal) {
    return { status: 'invalid', reason: 'unrecognized' };
  }
  const days = unit.startsWith('semana') ? amount * 7 : amount;
  const targetDate = datePartsPlusDays(nowLocal, days);
  if (hourText === undefined) {
    return { status: 'missing_time', raw, date: targetDate };
  }
  const time = parseNumericTime(hourText, minuteText ?? '00');
  const date = time
    ? zonedDateTimeToUtc({ ...targetDate, ...time, timezone: options.timezone })
    : undefined;
  return date
    ? { status: 'ok', raw, date, hadExplicitTime: true }
    : { status: 'invalid', reason: 'unrecognized' };
}

function parsePortugueseUpcomingWeekdayDateTime(
  raw: string,
  options: LocalizedDateTimeParseOptions,
  now: Date
): LocalizedDateTimeParseResult {
  if (localeLanguage(options.locale) !== 'pt') {
    return { status: 'invalid', reason: 'unrecognized' };
  }

  const normalized = normalizePortugueseMatchText(raw);
  const weekday = '(domingo|segunda(?:[-\\s]+feira)?|terca(?:[-\\s]+feira)?|quarta(?:[-\\s]+feira)?|quinta(?:[-\\s]+feira)?|sexta(?:[-\\s]+feira)?|sabado)';
  const match = normalized.match(new RegExp(
    `^(?:(?:no|na)\\s+)?proxim[oa]\\s+${weekday}(?:\\s+(?:(?:as|a|ao)\\s*(\\d{1,2})(?:(?::|h)(\\d{2}))?|(\\d{1,2})(?::|h)(\\d{2})?))?$`,
    'i'
  ));
  if (!match) {
    return { status: 'invalid', reason: 'unrecognized' };
  }

  const weekdayRoot = match[1]?.split(/[-\s]+/)[0] ?? '';
  const targetWeekday = PORTUGUESE_WEEKDAY_INDEX[weekdayRoot];
  const nowLocal = localDateTimeParts(now, options.timezone);
  if (targetWeekday === undefined || !nowLocal) {
    return { status: 'invalid', reason: 'unrecognized' };
  }
  const currentWeekday = new Date(
    Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day, 12)
  ).getUTCDay();
  const targetDate = datePartsPlusDays(
    nowLocal,
    (targetWeekday - currentWeekday + 7) % 7 || 7
  );
  const hourText = match[2] ?? match[4];
  if (hourText === undefined) {
    return { status: 'missing_time', raw, date: targetDate };
  }
  const time = parseNumericTime(hourText, match[3] ?? match[5] ?? '00');
  const date = time
    ? zonedDateTimeToUtc({ ...targetDate, ...time, timezone: options.timezone })
    : undefined;
  return date
    ? { status: 'ok', raw, date, hadExplicitTime: true }
    : { status: 'invalid', reason: 'unrecognized' };
}

function chronoResultToLocalizedResult(
  result: ParsedResult,
  raw: string,
  options: LocalizedDateTimeParseOptions
): LocalizedDateTimeParseResult {
  const start = result.start;
  const dateParts = {
    year: start.get('year') ?? 0,
    month: start.get('month') ?? 0,
    day: start.get('day') ?? 0
  };
  if (!start.isCertain('hour') || !start.isCertain('minute')) {
    return validLocalDateParts(dateParts)
      ? { status: 'missing_time', raw, date: dateParts }
      : { status: 'invalid', reason: 'unrecognized' };
  }
  const hour = start.get('hour');
  const minute = start.get('minute');
  const date = hour !== null && minute !== null
    ? zonedDateTimeToUtc({ ...dateParts, hour, minute, timezone: options.timezone })
    : undefined;
  return date
    ? { status: 'ok', raw, date, hadExplicitTime: true }
    : { status: 'invalid', reason: 'unrecognized' };
}

function normalizeNaturalInputForLocale(input: string, locale: string): string {
  if (localeLanguage(locale) !== 'pt') {
    return input;
  }
  return input
    .replace(/\b(\d{1,2})h(\d{2})\b/gi, '$1:$2')
    .replace(/\b(\d{1,2})h\b/gi, '$1:00')
    .replace(/\bamanha\b/gi, 'amanhã')
    .replace(/\bproxima\b/gi, 'próxima')
    .replace(/\bproximo\b/gi, 'próximo')
    .replace(/\bterca\b/gi, 'terça')
    .replace(/\bsabado\b/gi, 'sábado')
    .replace(/\bas\b(?=\s*\d{1,2}(?::|h)?\d{0,2})/gi, 'às');
}

function normalizePortugueseMatchText(input: string): string {
  return normalizeNaturalInputForLocale(input, 'pt')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function localeLanguage(locale: string): string {
  return locale.trim().split('-')[0]?.toLowerCase() || 'en';
}

function datePartsPlusDays(parts: LocalizedDateParts, days: number): LocalizedDateParts {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate()
  };
}

function parseNumericTime(
  hourText: string,
  minuteText: string
): { hour: number; minute: number } | undefined {
  const hour = Number(hourText);
  const minute = Number(minuteText);
  return Number.isSafeInteger(hour)
    && Number.isSafeInteger(minute)
    && hour >= 0 && hour <= 23
    && minute >= 0 && minute <= 59
    ? { hour, minute }
    : undefined;
}

function validLocalDateParts(parts: LocalizedDateParts): boolean {
  const canonical = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12));
  return Number.isSafeInteger(parts.year)
    && canonical.getUTCFullYear() === parts.year
    && canonical.getUTCMonth() + 1 === parts.month
    && canonical.getUTCDate() === parts.day;
}

function zonedDateTimeToUtc(input: LocalizedDateParts & {
  hour: number;
  minute: number;
  timezone: string;
}): Date | undefined {
  if (
    !validLocalDateParts(input)
    || !Number.isSafeInteger(input.hour)
    || !Number.isSafeInteger(input.minute)
    || input.hour < 0 || input.hour > 23
    || input.minute < 0 || input.minute > 59
  ) {
    return undefined;
  }
  const requestedUtc = Date.UTC(
    input.year,
    input.month - 1,
    input.day,
    input.hour,
    input.minute
  );
  let utcMs = requestedUtc;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const offset = timeZoneOffsetMs(new Date(utcMs), input.timezone);
    if (offset === undefined) {
      return undefined;
    }
    utcMs = requestedUtc - offset;
  }
  const date = validDate(new Date(utcMs));
  const roundTrip = date ? localDateTimeParts(date, input.timezone) : undefined;
  return roundTrip
    && roundTrip.year === input.year
    && roundTrip.month === input.month
    && roundTrip.day === input.day
    && roundTrip.hour === input.hour
    && roundTrip.minute === input.minute
    ? date
    : undefined;
}

function timezoneOffsetMinutes(date: Date, timezone: string): number | undefined {
  const offset = timeZoneOffsetMs(date, timezone);
  return offset === undefined ? undefined : offset / 60_000;
}

function timeZoneOffsetMs(date: Date, timezone: string): number | undefined {
  const parts = localDateTimeParts(date, timezone, true);
  if (!parts || parts.second === undefined) {
    return undefined;
  }
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  ) - (date.getTime() - date.getMilliseconds());
}

function localDateTimeParts(
  date: Date,
  timezone: string,
  includeSecond = false
): (LocalizedDateParts & { hour: number; minute: number; second?: number }) | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(includeSecond ? { second: '2-digit' as const } : {})
    }).formatToParts(date);
    const value = (type: string) => parts.find((part) => part.type === type)?.value;
    return {
      year: Number(value('year')),
      month: Number(value('month')),
      day: Number(value('day')),
      hour: Number(value('hour')),
      minute: Number(value('minute')),
      ...(includeSecond ? { second: Number(value('second')) } : {})
    };
  } catch {
    return undefined;
  }
}

function validDate(date: Date): Date | undefined {
  return Number.isFinite(date.getTime()) ? date : undefined;
}
