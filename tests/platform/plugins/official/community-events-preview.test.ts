import { describe, expect, it } from 'vitest';
import { parseEventsConfig } from '../../../../src/plugins/official/community-events/config';
import { renderEventTemplate } from '../../../../src/plugins/official/community-events/flow';
import { eventTemplatePreviewValues, renderEventsTemplatePreview } from '../../../../src/platform/operatorConsole/client/src/builders/eventsTemplatePreview';

describe('Community Events date previews', () => {
  const profile = parseEventsConfig({}).eventProfiles[0]!;
  const template = '{weekday}, {{#if isMultiDay}}de {{/if}}{dd}-{mm}-{yy}{{#if isMultiDay}} até {endDate}{{/if}}{{#if startTime}}, às {hour}h{minute}{{/if}}';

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
