import type { TemplateConditionVariable } from './template-predicates';
export function dateTemplateTokens(date: Date, timezone: string, locale = 'en'): Record<string, string> {
  const parts = new Intl.DateTimeFormat(locale || 'en', {
    timeZone: timezone,
    weekday: 'long',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    // Intl's "short" weekdays can still be whole words (notably in pt-PT).
    weekday: Array.from(value('weekday').normalize('NFC')).slice(0, 3).join(''),
    dd: value('day'),
    mm: value('month'),
    yy: value('year'),
    yyyy: new Intl.DateTimeFormat(locale || 'en', { timeZone: timezone, year: 'numeric' }).format(date),
    hour: value('hour'),
    minute: value('minute')
  };
}

export function formatTemplateDate(date: Date, timezone: string, locale = 'en'): string {
  const tokens = dateTemplateTokens(date, timezone, locale);
  return `${tokens.dd}-${tokens.mm}-${tokens.yy}`;
}

export function formatTemplateDateTime(date: Date, timezone: string, locale = 'en'): string {
  const tokens = dateTemplateTokens(date, timezone, locale);
  return `${tokens.weekday}, ${tokens.dd}-${tokens.mm}-${tokens.yy} ${tokens.hour}:${tokens.minute} ${timezone}`;
}

export function dateSpanTemplateValues(input: {
  startsAt: Date;
  endsAt?: Date | undefined;
  spanKind?: string | undefined;
  multiDay?: boolean | undefined;
  timezone: string;
  locale?: string | undefined;
}): Record<string, string> {
  const end = input.endsAt ? dateTemplateTokens(input.endsAt, input.timezone, input.locale) : undefined;
  return {
    ...dateTemplateTokens(input.startsAt, input.timezone, input.locale),
    isMultiDay: input.multiDay ? 'true' : '',
    ...(input.spanKind ? { spanKind: input.spanKind } : {}),
    ...(end && input.endsAt ? {
      ...Object.fromEntries(Object.entries(end).map(([token, value]) => [`end${token[0]!.toUpperCase()}${token.slice(1)}`, value])),
      endsAt: formatTemplateDateTime(input.endsAt, input.timezone, input.locale),
      endDate: formatTemplateDate(input.endsAt, input.timezone, input.locale),
      endTime: `${end.hour}:${end.minute}`
    } : {})
  };
}

export const DATE_SPAN_TEMPLATE_VARIABLES: TemplateConditionVariable[] = [
  { token: 'spanKind', label: 'Duration type', valueType: 'enum', options: [{ value: 'day_trip', label: 'Day trip' }, { value: 'multi_day', label: 'Multiple days' }] },
  { token: 'endsAt', label: 'End date and time' },
  { token: 'endDate', label: 'End date' },
  { token: 'endTime', label: 'End time' },
  { token: 'endWeekday', label: 'End weekday' },
  { token: 'endDd', label: 'End day' },
  { token: 'endMm', label: 'End month' },
  { token: 'endYy', label: 'End 2-digit year' },
  { token: 'endYyyy', label: 'End year' },
  { token: 'endHour', label: 'End hour' },
  { token: 'endMinute', label: 'End minute' }
];

export const DATE_SPAN_CONDITION_VARIABLES: TemplateConditionVariable[] = [
  { token: 'isMultiDay', label: 'More than one day', sampleValue: 'true', valueType: 'boolean', conditionSampleValue: true }
];

export const DATE_SPAN_TEMPLATE_TOKENS = [
  ...DATE_SPAN_TEMPLATE_VARIABLES,
  ...DATE_SPAN_CONDITION_VARIABLES
].map((variable) => variable.token);
