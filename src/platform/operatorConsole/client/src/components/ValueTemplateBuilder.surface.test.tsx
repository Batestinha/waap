import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { matchPalette, ValueTemplateBuilder } from './ValueTemplateBuilder';
import { ConfiguredTextContext } from './ConfiguredTextContext';
import { SchemaValueInput } from './SchemaForm';
import type { PluginTextVariableSetOffer } from '../../../../pluginRuntime/manager/pluginIntegrationSettings';

const forecast: PluginTextVariableSetOffer = {
  id: 'official.weather.forecast', label: 'Forecast for the place and day', context: 'place-day', providerPluginId: 'official.weather',
  providerName: 'Weather', serviceId: 'official.weather.v2', method: 'textValues', available: true,
  variables: [{ token: 'weatherSummary', label: 'Forecast', sampleValue: 'Sunny, 18–28 °C', optional: true }]
};
const own = [{ token: 'place', label: 'Where?', sampleValue: 'Sintra' }];
const render = (element: React.ReactElement, sets: PluginTextVariableSetOffer[] = [forecast]) => renderToStaticMarkup(
  <ConfiguredTextContext.Provider value={{ config: {}, controls: [], communityLocale: 'en', target: '', drafts: new Map(), save: async () => {}, textVariableSets: sets }}>
    {element}
  </ConfiguredTextContext.Provider>
);

describe('text builders know the WhatsApp surface and other plugins’ variables', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('counts the rendered preview, not the template, against the surface', () => {
    const html = render(<ValueTemplateBuilder label="Group name" value="Walk in {place}" variables={own} surface="group-name" onChange={() => {}} />);
    expect(html).toContain('Walk in Sintra');
    expect(html).toContain('14 / 100 characters · WhatsApp group name');
    expect(html).not.toContain('Template needs attention');
  });

  it('warns when sample values run past the limit, and refuses words that can never fit', () => {
    const long = [{ token: 'place', label: 'Where?', sampleValue: 'S'.repeat(120) }];
    const warned = render(<ValueTemplateBuilder label="Group name" value="Walk in {place}" variables={long} surface="group-name" onChange={() => {}} />);
    expect(warned).toContain('Longer than a WhatsApp group name allows with these sample values');
    expect(warned).not.toContain('Template needs attention');
    const refused = render(<ValueTemplateBuilder label="Group name" value={`${'W'.repeat(101)} {place}`} variables={own} surface="group-name" onChange={() => {}} />);
    expect(refused).toContain('Template needs attention');
    expect(refused).toContain('its own words take 102 characters before any field is filled in');
  });

  it('offers a peer’s set under the peer’s name and accepts its tokens', () => {
    const html = render(<ValueTemplateBuilder label="Group description" value="{{#if available(weatherSummary)}}Forecast: {weatherSummary}{{/if}}"
      variables={own} integrationSets={['official.weather.forecast']} surface="group-description" onChange={() => {}} />);
    expect(html).toContain('From Weather: Forecast for the place and day');
    expect(html).toContain('{weatherSummary}');
    expect(html).not.toContain('Template needs attention');
    expect(html).toContain('Forecast: Sunny, 18–28 °C');
    const off = render(<ValueTemplateBuilder label="Group description" value="{weatherSummary}" variables={own}
      integrationSets={['official.weather.forecast']} onChange={() => {}} />, [{ ...forecast, available: false }]);
    expect(off).toContain('Weather is off here, so these stay empty until it is on');
    const notOffered = render(<ValueTemplateBuilder label="Group description" value="{weatherSummary}" variables={own} onChange={() => {}} />);
    expect(notOffered).toContain('Template needs attention');
  });

  it('keeps a long list of fields behind "Insert a field" (12-09), and a short one in view', () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ token: `field${index}`, label: `Field ${index}`, sampleValue: 'x' }));
    const folded = render(<ValueTemplateBuilder label="Group name" value="{field0}" variables={many} onChange={() => {}} />);
    expect(folded).toContain('Insert a field (9)');
    expect(folded).not.toContain('guided-token-button');
    expect(folded).toContain('Add condition');
    const short = render(<ValueTemplateBuilder label="Group name" value="{field0}" variables={many.slice(0, 8)} onChange={() => {}} />);
    expect(short).not.toContain('Insert a field');
    expect(short).toContain('{field7}');
  });

  it('renders nested conditions with editable text runs inside both outcomes', () => {
    const source = '{{#if available(place)}}One {{#if available(start)}}at {start}{{else}}without a time{{/if}}{{else}}No place{{/if}}';
    const html = render(<ValueTemplateBuilder label="Group name" value={source}
      variables={[...own, { token: 'start', label: 'Start time', optional: true }]} onChange={() => {}} />);
    expect(html.match(/<details[^>]+template-condition-block/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Else"');
    expect(html).toContain('aria-label="Then"');
    expect(html).toContain('Edit source');
    expect(html).not.toContain('template-condition-chip');
  });

  it('counts a plain text setting with its surface', () => {
    const html = renderToStaticMarkup(<SchemaValueInput schema={{ type: 'string' }} ui={{ widget: 'text', helpText: 'Name', textSurface: 'group-name' }}
      value="Welcome" onChange={() => {}} onCommit={() => {}} />);
    expect(html).toContain('7 / 100');
  });
});

it('finds the current gym fields by catalog name and keeps earlier fields accessible by exact token', () => {
  const source = [{ source: '', variables: [
    { token: 'rockdbName', label: 'Climbing gym name', group: 'This choice · RockDB · Climbing gyms' },
    { token: 'rockdbAddress', label: 'Address', group: 'This choice · RockDB · Climbing gyms' },
    { token: 'climbingGym__rockdbSubdivisionName', label: 'Subdivision name', group: 'Earlier answer · Subdivisions' }
  ] }];
  expect([...matchPalette('gym', source)]).toEqual(['rockdbName', 'rockdbAddress']);
  expect([...matchPalette('climbingGym__rockdbSubdivisionName', source)]).toEqual(['climbingGym__rockdbSubdivisionName']);
});
