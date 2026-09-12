import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BuilderTokenTemplateInput } from '../components/GuidedBuilder';
import { eventTemplatePreviewScenario, eventTemplatePreviewValues } from './eventsTemplatePreview';

describe('Community Events guided conditional preview', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('renders numeric dates and suppresses start time when the multi-day condition is enabled', () => {
    const profile = { id: 'fixture', label: 'Fixture', startsAtDateQuestionKey: 'startDate', startsAtTimeQuestionKey: 'startTime',
      calendar: {}, group: { titleTemplate: 'Fixture group' }, questions: [
        { key: 'startDate', prompt: 'Date', type: 'date', required: true },
        { key: 'startTime', prompt: 'Time', type: 'time', required: false }
      ] };
    const samples = eventTemplatePreviewValues(profile, false, 'pt-PT');
    const variables = Object.entries(samples).map(([token, sampleValue]) => ({ token, label: token, sampleValue }));
    const template = '{weekday}, {{#if isMultiDay}}de {{/if}}{dd}-{mm}-{yy}{{#if isMultiDay}} até {endDate}{{/if}}{{#if startTime}}, às {hour}h{minute}{{/if}}';
    const html = renderToStaticMarkup(<BuilderTokenTemplateInput
      label="Poll title"
      value={template}
      variables={variables}
      conditionVariables={variables}
      previewForConditions={(conditions) => eventTemplatePreviewScenario(profile, conditions, 'pt-PT')}
      onChange={() => {}}
    />);
    expect(html).toContain('sáb, de 18-07-26 até 20-07-26');
    expect(html).not.toContain('às 00h00');
    expect(eventTemplatePreviewScenario(profile, { isMultiDay: true }, 'pt-PT').unavailableTokens).toEqual(['startTime']);
    expect(eventTemplatePreviewScenario(profile, { isMultiDay: false }, 'pt-PT').values.startTime).toBe('19:30');
  });
});
