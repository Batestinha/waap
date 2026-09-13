import { describe, expect, it } from 'vitest';
import { parseEventsConfig } from '../../../../.cache/official-plugin-tests/community-events/src/config';
import { renderEventTemplate } from '../../../../.cache/official-plugin-tests/community-events/src/flow';
import { eventTemplatePreviewValues, renderEventsTemplatePreview } from '../../../../src/platform/operatorConsole/client/src/builders/eventsTemplatePreview';
import { eventDateTemplateTokens } from '../../../../.cache/official-plugin-tests/community-events/src/templateDates';

describe('Community Events date previews', () => {
  const profile = parseEventsConfig({}).eventProfiles[0]!;
  const template = '{weekday}, {{#if isMultiDay}}de {{/if}}{dd}-{mm}-{yy}{{#if isMultiDay}} até {endDate}{{/if}}{{#if startTime}}, às {hour}h{minute}{{/if}}';

  it.each([
    ['pt-PT', ['seg', 'ter', 'qua', 'qui', 'sex', 'sáb', 'dom']],
    ['en-US', ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']],
    ['de-DE', ['Mon', 'Die', 'Mit', 'Don', 'Fre', 'Sam', 'Son']]
  ] as const)('uses three-letter weekday names in %s', (locale, expected) => {
    expect(Array.from({ length: 7 }, (_, index) => eventDateTemplateTokens(
      new Date(Date.UTC(2026, 9, 19 + index, 12)), 'Europe/Lisbon', locale
    ).weekday)).toEqual(expected);
  });

  it('uses different localized start and end weekdays in multi-day previews', () => {
    const sample = eventTemplatePreviewValues(profile, true, 'pt-PT');
    expect(sample.weekday).toBe('sáb');
    expect(sample.endWeekday).toBe('seg');
    expect(renderEventsTemplatePreview('{weekday} {startDate} → {endWeekday} {endDate}', profile, 'pt-PT'))
      .toContain('sáb 18-07-26 → seg 20-07-26');
  });

  it.each(['en-US', 'pt-PT'])('uses identical date and time samples in the %s preview and real title', (locale) => {
    for (const multiDay of [false, true]) {
      const samples = eventTemplatePreviewValues(profile, multiDay, locale);
      const actual = renderEventTemplate({ template, profile,
        answers: { startDate: '2026-07-18', ...(multiDay ? {} : { startTime: '19:30' }) },
        startsAt: new Date(multiDay ? '2026-07-17T23:00:00Z' : '2026-07-18T18:30:00Z'),
        endsAt: new Date(multiDay ? '2026-07-20T22:30:00Z' : '2026-07-18T22:30:00Z'),
        spanKind: multiDay ? 'multi_day' : 'day_trip', timezone: 'Europe/Lisbon', locale, creatorDisplayName: 'Operator'
      });
      expect(samples.startDate).toBe('18-07-26');
      expect(samples.endDate).toBe(multiDay ? '20-07-26' : '18-07-26');
      expect(renderEventsTemplatePreview(template, profile, locale)).toContain(actual);
      if (multiDay) {
        expect(actual).toContain('de 18-07-26 até 20-07-26');
        expect(actual).not.toContain('às');
      } else expect(actual).toContain('18-07-26, às 19h30');
    }
  });

});
