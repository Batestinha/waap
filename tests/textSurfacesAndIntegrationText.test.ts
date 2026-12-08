import { describe, expect, it } from 'vitest';
import {
  WHATSAPP_TEXT_SURFACES, fitWhatsAppText, isWhatsAppTextSurface, whatsAppTextFits, whatsAppTextLength, whatsAppTextLimit
} from '../packages/plugin-sdk/src/text-surfaces';
import { WHATSAPP_POLL_MAX_OPTION_CODEPOINTS, WHATSAPP_POLL_MAX_TITLE_CODEPOINTS } from '../packages/plugin-sdk/src/poll-contract';
import {
  integrationTextValuesInputSchema, integrationTextVariables, pluginTextVariableSetSchema, readIntegrationTextValues
} from '../packages/plugin-sdk/src/integration-text';
import { PluginServiceNotInvokedError, type PluginServiceCallInput } from '../packages/plugin-sdk/src/services';
import { pluginServiceDeclarationSchema } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { pluginTextVariableSets, type IntegrationManifest } from '../src/platform/pluginRuntime/manager/pluginIntegrationSettings';
import { pluginOperatorConsoleMetadataSchema } from '../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata';

const forecast = {
  id: 'official.weather.forecast', label: 'Forecast for the place and day', context: 'place-day' as const, method: 'textValues',
  variables: [
    { token: 'weatherSummary', label: 'Forecast', sampleValue: 'Sunny, 18–28 °C' },
    { token: 'temperatureMax', label: 'High temperature', sampleValue: '28 °C' }
  ]
};
const weatherService = {
  serviceId: 'official.weather.v2',
  methods: [{ name: 'present', access: 'read' as const }, { name: 'textValues', access: 'read' as const }],
  textVariableSets: [forecast]
};
const place = { kind: 'place-day' as const, place: { label: 'Sintra', latitude: 38.8, longitude: -9.39, timezone: 'Europe/Lisbon' }, day: '2026-12-12' };

describe('WhatsApp text surfaces', () => {
  it('keeps one table of limits, the poll contract included', () => {
    expect(whatsAppTextLimit('group-name')).toBe(100);
    expect(whatsAppTextLimit('group-description')).toBe(2048);
    expect(whatsAppTextLimit('caption')).toBe(1024);
    expect(WHATSAPP_TEXT_SURFACES['poll-question'].maxCodepoints).toBe(WHATSAPP_POLL_MAX_TITLE_CODEPOINTS);
    expect(WHATSAPP_TEXT_SURFACES['poll-option'].maxCodepoints).toBe(WHATSAPP_POLL_MAX_OPTION_CODEPOINTS);
    expect(isWhatsAppTextSurface('group-name')).toBe(true);
    expect(isWhatsAppTextSurface('subject')).toBe(false);
  });

  it('counts code points as WhatsApp does', () => {
    expect(whatsAppTextLength('Olá')).toBe(3);
    expect(whatsAppTextLength('👍🏽')).toBe(2);
    expect(whatsAppTextFits('x'.repeat(100), 'group-name')).toBe(true);
    expect(whatsAppTextFits('x'.repeat(101), 'group-name')).toBe(false);
  });

  it('fits a text to the surface without splitting an emoji, and leaves a fitting text alone', () => {
    expect(fitWhatsAppText('Caminhada em Sintra', 'group-name')).toBe('Caminhada em Sintra');
    const long = 'Caminhada '.repeat(15);
    const fitted = fitWhatsAppText(long, 'group-name');
    expect(whatsAppTextLength(fitted)).toBeLessThanOrEqual(100);
    expect(fitted.endsWith('…')).toBe(true);
    expect(fitted).not.toMatch(/\s…$/u);
    const family = '👨‍👩‍👧';
    const emoji = fitWhatsAppText('a'.repeat(95) + family + 'b'.repeat(10), 100);
    expect(emoji.includes('‍') ? emoji.includes(family) : true).toBe(true);
    expect(whatsAppTextLength(emoji)).toBeLessThanOrEqual(100);
    expect(() => fitWhatsAppText('x', 0)).toThrow(RangeError);
  });
});

describe('integration text variable sets', () => {
  it('declares a set on a read method of its service and refuses other declarations', () => {
    expect(pluginTextVariableSetSchema.safeParse(forecast).success).toBe(true);
    expect(pluginServiceDeclarationSchema.safeParse(weatherService).success).toBe(true);
    const mutation = { ...weatherService, methods: [{ name: 'present', access: 'read' }, { name: 'textValues', access: 'mutation' }] };
    expect(pluginServiceDeclarationSchema.safeParse(mutation).success).toBe(false);
    const missing = { ...weatherService, textVariableSets: [{ ...forecast, method: 'absent' }] };
    expect(pluginServiceDeclarationSchema.safeParse(missing).success).toBe(false);
    const duplicate = { ...forecast, variables: [forecast.variables[0], forecast.variables[0]] };
    expect(pluginTextVariableSetSchema.safeParse(duplicate).success).toBe(false);
  });

  it('offers a declared peer’s sets, with whether the peer is enabled, and only to its declared consumers', () => {
    const manifests = new Map<string, IntegrationManifest>([
      ['official.event-manager', { name: 'Event Manager', version: '0.46.0', integrations: [{ pluginId: 'official.weather', versionRange: '>=0.8.0', description: 'weather' }] }],
      ['official.weather', { name: 'Weather', version: '0.8.0', services: [weatherService] }],
      ['official.bot-news', { name: 'Bot News', version: '0.8.0' }]
    ]);
    const offers = pluginTextVariableSets({ pluginId: 'official.event-manager', manifests, enabledPluginIds: new Set(['official.weather']) });
    expect(offers).toMatchObject([{ id: 'official.weather.forecast', providerPluginId: 'official.weather', providerName: 'Weather',
      serviceId: 'official.weather.v2', method: 'textValues', available: true }]);
    expect(offers[0]!.variables.every(variable => variable.optional === true)).toBe(true);
    expect(pluginTextVariableSets({ pluginId: 'official.event-manager', manifests, enabledPluginIds: new Set() })[0]!.available).toBe(false);
    expect(pluginTextVariableSets({ pluginId: 'official.bot-news', manifests, enabledPluginIds: new Set(['official.weather']) })).toEqual([]);
    const old = new Map(manifests); old.set('official.weather', { name: 'Weather', version: '0.7.5', services: [weatherService] });
    expect(pluginTextVariableSets({ pluginId: 'official.event-manager', manifests: old, enabledPluginIds: new Set(['official.weather']) })).toEqual([]);
    expect(integrationTextVariables(forecast).every(variable => variable.optional)).toBe(true);
  });

  it('asks the provider only for the set’s tokens the text uses, and never throws', async () => {
    const calls: PluginServiceCallInput[] = [];
    const services = { call: async <T>(input: PluginServiceCallInput) => { calls.push(input); return { values: { weatherSummary: 'Sol', other: 'x' }, validUntil: '2026-12-12T06:00:00Z' } as T; } };
    const result = await readIntegrationTextValues(services, { serviceId: 'official.weather.v2', method: 'textValues', setId: forecast.id,
      scopeId: 'scope-1', context: place, tokens: ['weatherSummary', 'eventId', 'temperatureMax'], setTokens: ['weatherSummary', 'temperatureMax'], language: 'pt-PT', actorIdentityId: 'identity-1', groupId: 'group-1' });
    expect(result).toEqual({ values: { weatherSummary: 'Sol' }, validUntil: '2026-12-12T06:00:00Z' });
    expect(calls[0]).toMatchObject({ serviceId: 'official.weather.v2', method: 'textValues', scopeId: 'scope-1', actorIdentityId: 'identity-1', groupId: 'group-1' });
    expect(calls[0]!.input).toEqual({ setId: forecast.id, context: place, tokens: ['weatherSummary', 'temperatureMax'], language: 'pt-PT' });
    expect(integrationTextValuesInputSchema.safeParse(calls[0]!.input).success).toBe(true);
    const off = { call: async () => { throw new PluginServiceNotInvokedError('official.weather is disabled'); } };
    expect(await readIntegrationTextValues(off, { serviceId: 'official.weather.v2', method: 'textValues', setId: forecast.id, scopeId: 's', context: place, tokens: ['weatherSummary'] }))
      .toEqual({ values: {}, unavailable: 'provider-unavailable' });
    const unused = await readIntegrationTextValues(services, { serviceId: 'official.weather.v2', method: 'textValues', setId: forecast.id, scopeId: 's', context: place, tokens: ['eventId'], setTokens: ['weatherSummary'] });
    expect(unused).toEqual({ values: {}, unavailable: 'not-used' });
    expect(calls).toHaveLength(1);
    const bad = { call: async <T>() => ({ values: { weatherSummary: { nested: true } } }) as T };
    expect((await readIntegrationTextValues(bad, { serviceId: 'official.weather.v2', method: 'textValues', setId: forecast.id, scopeId: 's', context: place, tokens: ['weatherSummary'] })).unavailable)
      .toBe('provider-unavailable');
  });
});

describe('text controls name their surface and the sets they offer', () => {
  const control = (ui: Record<string, unknown>) => ({
    path: 'groupDescription', label: 'Group description', description: 'The group description.', order: 1,
    schema: { type: 'string' }, ui: { widget: 'text', helpText: 'The group description.', ...ui }
  });
  const parse = (ui: Record<string, unknown>) => pluginOperatorConsoleMetadataSchema.safeParse({ configPaths: ['groupDescription'], controls: [control(ui)] });
  it('accepts a surface and sets on a conditional-values-v2 text, and refuses sets on the older dialects', () => {
    const variables = [{ token: 'scope', label: 'Community' }];
    const v2 = { templateDialect: 'conditional-values-v2', templateVariables: variables, templateConditionVariables: variables, templateEmptyResult: 'suppress' };
    expect(parse({ ...v2, textSurface: 'group-description', templateIntegrationSets: ['official.weather.forecast'] }).success).toBe(true);
    expect(parse({ templateDialect: 'token-substitution-v1', templateVariables: variables, templateIntegrationSets: ['official.weather.forecast'] }).success).toBe(false);
    expect(parse({ ...v2, textSurface: 'group-subject' }).success).toBe(false);
    expect(parse({ textSurface: 'group-name' }).success).toBe(true);
  });
});
