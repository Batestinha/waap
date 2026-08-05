import { describe, expect, it, vi, afterEach } from 'vitest';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { I18nService } from '../../../../src/platform/i18n';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { MockTransportAdapter } from '../../../support/transportTypes';
import { weatherPlugin } from '../../../../src/plugins/official/weather';
import { parseWeatherRequest } from '../../../../src/plugins/official/weather/commands';
import { renderMarineForecast } from '../../../../src/plugins/official/weather/marineForecast';
import {
  WEATHER_QUERY_METHOD,
  WEATHER_SERVICE_ID,
  type WeatherQueryOutput
} from '../../../../src/plugins/official/weather/serviceApi';
import { MemoryPluginDataStore, normalizedMessage } from './testUtils';
import { testMessageActor } from '../../../identityAddressTestDouble';

describe('official.weather', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes one command and one unified query service', () => {
    expect(weatherPlugin.manifest.commands).toEqual(['/weather']);
    expect(weatherPlugin.registerCommands).toBeTypeOf('function');
    expect(weatherPlugin.registerAssistantTools).toBeTypeOf('function');
    expect(weatherPlugin.manifest.services).toEqual([{
      serviceId: WEATHER_SERVICE_ID,
      methods: [{ name: WEATHER_QUERY_METHOD, access: 'read' }]
    }]);
  });

  it('exposes a typed read-only assistant forecast tool with numeric day offsets', async () => {
    const callMock = vi.fn(async (input: PluginServiceCallInput): Promise<WeatherQueryOutput> =>
      forecastQueryOutput((input.input as { selection: { startDay: number; endDay: number } }).selection)
    );
    const { tool, toolContext } = assistantToolHarness({
      call: <Output = unknown>(input: PluginServiceCallInput): Promise<Output> =>
        callMock(input) as Promise<Output>
    });

    expect(tool.descriptor).toMatchObject({
      name: 'official.weather.query',
      pluginId: 'official.weather',
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    });
    expect(tool.inputSchema.safeParse({ location: 'Sintra', endDay: 2 }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ location: 'Sintra', startDay: 5, endDay: 2 }).success).toBe(false);

    const result = await tool.run(toolContext, {
      location: 'São Pedro de Sintra',
      startDay: 1
    });

    expect(result.content).toMatchObject({
      ok: true,
      text: expect.stringContaining('Forecast for Sintra, Portugal')
    });
    expect(callMock).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: WEATHER_SERVICE_ID,
      method: WEATHER_QUERY_METHOD,
      scopeId: 'scope-1',
      actorIdentityId: 'identity:user@c.us',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      input: {
        location: 'São Pedro de Sintra',
        selection: { startDay: 1, endDay: 1 },
        includeMarine: 'auto',
        language: 'en'
      }
    }));
  });

  it('returns the localized weather failure response from the assistant tool', async () => {
    const { tool, toolContext } = assistantToolHarness({
      call: vi.fn().mockRejectedValue(new Error('provider unavailable'))
    });

    await expect(tool.run(toolContext, {
      location: 'Sintra',
      startDay: 1,
      endDay: 1
    })).resolves.toEqual({
      content: {
        ok: false,
        text: 'The weather lookup failed. Check the location and try again.'
      }
    });
  });

  it.each([
    ['/weather cascais', 'cascais', undefined],
    ['/weather cascais 0', 'cascais', { startDay: 0, endDay: 0 }],
    ['/weather sesimbra 2', 'sesimbra', { startDay: 2, endDay: 2 }],
    ['/weather sintra 0-5', 'sintra', { startDay: 0, endDay: 5 }],
    ['/weather "Area 51"', 'Area 51', undefined]
  ])('parses %s', (_command, location, selection) => {
    const rawArgs = _command.replace(/^\/weather\s*/, '');
    expect(parseWeatherRequest(rawArgs)).toEqual({
      ok: true,
      location,
      ...(selection ? { selection } : {})
    });
  });

  it('rejects invalid, reversed, and out-of-range forecast selections', () => {
    expect(parseWeatherRequest('sintra 5-0')).toEqual({ ok: false, reason: 'invalid_selection' });
    expect(parseWeatherRequest('sintra 16')).toEqual({ ok: false, reason: 'invalid_selection' });
    expect(parseWeatherRequest('sintra 0-16')).toEqual({ ok: false, reason: 'invalid_selection' });
  });

  it('routes current, single-day, and range commands through the same query service', async () => {
    const callMock = vi.fn(async (input: PluginServiceCallInput): Promise<WeatherQueryOutput> =>
      input.input && typeof input.input === 'object' && 'selection' in input.input
        ? forecastQueryOutput(input.input.selection as { startDay: number; endDay: number })
        : currentQueryOutput()
    );
    const harness = commandHarness({
      call: <Output = unknown>(input: PluginServiceCallInput): Promise<Output> =>
        callMock(input) as Promise<Output>
    });

    expect((await harness.run('/weather cascais')).response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Weather for Cascais, Portugal')
    });
    await harness.run('/weather sesimbra 2');
    await harness.run('/weather sintra 0-5');

    expect(callMock).toHaveBeenNthCalledWith(1, expect.objectContaining({
      serviceId: WEATHER_SERVICE_ID,
      method: WEATHER_QUERY_METHOD,
      input: expect.objectContaining({
        location: 'cascais',
        includeMarine: false
      })
    }));
    expect(callMock).toHaveBeenNthCalledWith(2, expect.objectContaining({
      input: expect.objectContaining({
        location: 'cascais',
        selection: { startDay: 0, endDay: 0 },
        includeMarine: 'auto',
        metrics: expect.objectContaining({
          temperature: false,
          apparentTemperature: false,
          relativeHumidity: false,
          wind: false,
          precipitation: false,
          weatherCode: false
        })
      })
    }));
    expect(callMock).toHaveBeenNthCalledWith(3, expect.objectContaining({
      input: expect.objectContaining({
        location: 'sesimbra',
        selection: { startDay: 2, endDay: 2 },
        includeMarine: 'auto'
      })
    }));
    expect(callMock).toHaveBeenNthCalledWith(4, expect.objectContaining({
      input: expect.objectContaining({
        location: 'sintra',
        selection: { startDay: 0, endDay: 5 },
        includeMarine: 'auto'
      })
    }));
  });

  it('appends coastal marine output to current weather commands', async () => {
    const callMock = vi.fn(async (input: PluginServiceCallInput): Promise<WeatherQueryOutput> =>
      input.input && typeof input.input === 'object' && 'selection' in input.input
        ? coastalMarineForecastQueryOutput()
        : currentQueryOutput()
    );
    const harness = commandHarness({
      call: <Output = unknown>(input: PluginServiceCallInput): Promise<Output> =>
        callMock(input) as Promise<Output>
    });

    const result = await harness.run('/weather sesimbra');

    expect(result.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Weather for Cascais, Portugal')
    });
    if (!result.response || result.response.kind !== 'text') {
      throw new Error('Expected a text response.');
    }
    expect(result.response.text).toContain('Tide times for Sesimbra, 27-07-2026:');
    expect(result.response.text).toContain('High Tide 02h00 (2.73 m)');
  });

  it('resolves named locations through the geocoder before querying Open-Meteo', async () => {
    const geocode = vi.fn(async (_input: PluginServiceCallInput) => ({
      provider: 'nominatim',
      fetchedAt: '2026-07-27T12:00:00.000Z',
      results: [{
        label: 'Sintra, Portugal',
        name: 'Sintra',
        point: { latitude: 38.8029, longitude: -9.3817 },
        address: { country: 'Portugal', countryCode: 'PT' },
        attribution: { text: 'OpenStreetMap contributors', url: 'https://www.openstreetmap.org/' }
      }]
    }));
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      expect(parsed.searchParams.get('latitude')).toBe('38.8029');
      expect(parsed.searchParams.get('longitude')).toBe('-9.3817');
      expect(parsed.searchParams.get('timezone')).toBe('auto');
      return jsonResponse({
        current: { time: '2026-07-27T12:00', temperature_2m: 25 },
        current_units: { temperature_2m: '°C' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({}, {
      call: <Output = unknown>(input: PluginServiceCallInput): Promise<Output> =>
        geocode(input) as Promise<Output>
    });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({ location: 'Sintra', language: 'pt-PT' }),
      serviceContext()
    ) as WeatherQueryOutput;

    expect(result).toMatchObject({
      kind: 'current',
      report: {
        location: {
          label: 'Sintra, Portugal',
          latitude: 38.8029,
          longitude: -9.3817,
          timezone: 'auto'
        }
      }
    });
    expect(geocode).toHaveBeenCalledWith(expect.objectContaining({
      input: { query: 'Sintra', language: 'pt-PT', limit: 1 }
    }));
  });

  it('requests through the selected end offset and returns only the inclusive range', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(new URL(url).searchParams.get('forecast_days')).toBe('6');
      return jsonResponse({
        daily: {
          time: [
            '2026-07-27',
            '2026-07-28',
            '2026-07-29',
            '2026-07-30',
            '2026-07-31',
            '2026-08-01'
          ],
          temperature_2m_max: [20, 21, 22, 23, 24, 25]
        },
        daily_units: { temperature_2m_max: '°C' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({ cacheTtlSeconds: 0 });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({
        location: lisbonLocation(),
        selection: { startDay: 2, endDay: 5 }
      }),
      serviceContext()
    ) as WeatherQueryOutput;

    expect(result.kind).toBe('forecast');
    expect(result.kind === 'forecast' && result.report.days.map((day) => day.date)).toEqual([
      '2026-07-29',
      '2026-07-30',
      '2026-07-31',
      '2026-08-01'
    ]);
  });

  it('fetches current weather through the unified service and caches responses', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      expect(parsed.searchParams.get('current')).toContain('temperature_2m');
      expect(parsed.searchParams.get('wind_speed_unit')).toBe('mph');
      return jsonResponse({
        current: {
          time: '2026-07-18T12:00',
          temperature_2m: 22.5,
          relative_humidity_2m: 64,
          precipitation: 0,
          weather_code: 1,
          wind_speed_10m: 12,
          wind_direction_10m: 315,
          wind_gusts_10m: 20
        },
        current_units: {
          time: 'iso8601',
          temperature_2m: '°F',
          relative_humidity_2m: '%',
          precipitation: 'inch',
          weather_code: 'wmo code',
          wind_speed_10m: 'mph',
          wind_direction_10m: '°',
          wind_gusts_10m: 'mph'
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({
      units: { temperatureUnit: 'fahrenheit', windSpeedUnit: 'mph', precipitationUnit: 'inch' },
      cacheTtlSeconds: 600
    });

    const input = queryMethod.inputSchema.parse({ location: lisbonLocation() });
    const first = await queryMethod.handler(input, serviceContext()) as WeatherQueryOutput;
    const second = await queryMethod.handler(input, serviceContext()) as WeatherQueryOutput;

    expect(first.kind).toBe('current');
    expect(first.kind === 'current' && first.report.current.temperature2m).toEqual({ value: 22.5, unit: '°F' });
    expect(first.kind === 'current' && first.report.current.windSpeed10m).toEqual({ value: 12, unit: 'mph' });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches daily relative humidity aggregates from Open-Meteo', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const daily = new URL(url).searchParams.get('daily');
      expect(daily).toContain('relative_humidity_2m_max');
      expect(daily).toContain('relative_humidity_2m_min');
      expect(daily).toContain('relative_humidity_2m_mean');
      return jsonResponse({
        daily: {
          time: ['2026-07-26'],
          relative_humidity_2m_max: [82],
          relative_humidity_2m_min: [47],
          relative_humidity_2m_mean: [64]
        },
        daily_units: {
          time: 'iso8601',
          relative_humidity_2m_max: '%',
          relative_humidity_2m_min: '%',
          relative_humidity_2m_mean: '%'
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({
      cacheTtlSeconds: 0,
      metrics: {
        temperature: false,
        apparentTemperature: false,
        relativeHumidity: true,
        wind: false,
        precipitation: false,
        weatherCode: false,
        tide: false,
        wave: false,
        oceanCurrent: false,
        seaSurfaceTemperature: false
      }
    });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({
        location: lisbonLocation(),
        selection: { startDay: 0, endDay: 0 }
      }),
      serviceContext()
    ) as WeatherQueryOutput;

    expect(result.kind).toBe('forecast');
    expect(result.kind === 'forecast' && result.report.days[0]).toMatchObject({
      relativeHumidityMax: { value: 82, unit: '%' },
      relativeHumidityMin: { value: 47, unit: '%' },
      relativeHumidityMean: { value: 64, unit: '%' }
    });
  });

  it('requires service location overrides to be complete and atomic', () => {
    const queryMethod = serviceMethod();

    expect(() => queryMethod.inputSchema.parse({
      location: {
        label: 'Sintra',
        latitude: 38.8029
      }
    })).toThrow();
    expect(queryMethod.inputSchema.parse({
      location: {
        label: 'Sintra',
        latitude: 38.8029,
        longitude: -9.3817,
        timezone: 'Europe/Lisbon'
      }
    })).toMatchObject({
      location: {
        label: 'Sintra',
        latitude: 38.8029,
        longitude: -9.3817,
        timezone: 'Europe/Lisbon'
      }
    });
  });

  it('fetches marine forecasts and renders tide times for service consumers', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'marine-api.open-meteo.com') {
        expect(parsed.searchParams.get('minutely_15')).toBe('sea_level_height_msl');
        expect(parsed.searchParams.get('daily')).toBe(
          'wave_height_max,wave_direction_dominant,wave_period_max'
        );
        expect(parsed.searchParams.get('hourly')).toBe(
          'ocean_current_velocity,ocean_current_direction,sea_surface_temperature'
        );
        expect(parsed.searchParams.get('cell_selection')).toBe('sea');
        return jsonResponse({
          minutely_15: {
            time: [
              '2026-07-27T01:45',
              '2026-07-27T02:00',
              '2026-07-27T02:15',
              '2026-07-27T07:45',
              '2026-07-27T08:00',
              '2026-07-27T08:15',
              '2026-07-27T14:00',
              '2026-07-27T14:15',
              '2026-07-27T14:30',
              '2026-07-27T20:15',
              '2026-07-27T20:30',
              '2026-07-27T20:45'
            ],
            sea_level_height_msl: [2.5, 2.73, 2.6, 1.4, 1.21, 1.3, 2.8, 2.99, 2.8, 1.2, 1.07, 1.2]
          },
          minutely_15_units: {
            sea_level_height_msl: 'm'
          },
          daily: {
            time: ['2026-07-27'],
            wave_height_max: [1.4],
            wave_direction_dominant: [285],
            wave_period_max: [9]
          },
          daily_units: {
            wave_height_max: 'm',
            wave_direction_dominant: '°',
            wave_period_max: 's'
          },
          hourly: {
            time: ['2026-07-27T08:00', '2026-07-27T09:00'],
            ocean_current_velocity: [1.2, 1.8],
            ocean_current_direction: [180, 190],
            sea_surface_temperature: [18.2, 18.7]
          },
          hourly_units: {
            ocean_current_velocity: 'km/h',
            ocean_current_direction: '°',
            sea_surface_temperature: '°C'
          }
        });
      }
      return jsonResponse({
        daily: {
          time: ['2026-07-27'],
          temperature_2m_max: [33.5],
          temperature_2m_min: [18.9]
        },
        daily_units: {
          temperature_2m_max: '°C',
          temperature_2m_min: '°C'
        }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({
      cacheTtlSeconds: 0,
      metrics: {
        temperature: true,
        apparentTemperature: false,
        relativeHumidity: false,
        wind: false,
        precipitation: false,
        weatherCode: false,
        tide: true,
        wave: true,
        oceanCurrent: true,
        seaSurfaceTemperature: true
      }
    });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({
        location: lisbonLocation(),
        selection: { startDay: 0, endDay: 0 },
        includeMarine: true
      }),
      serviceContext()
    ) as WeatherQueryOutput;
    expect(result.kind).toBe('forecast');
    if (result.kind !== 'forecast') {
      throw new Error('Expected forecast weather query output.');
    }
    const report = result.report;
    const i18n = new I18nService();
    i18n.registerDefaultCatalog(
      i18n.getDefaultLocale(),
      weatherPlugin.manifest.messageNamespace,
      weatherPlugin.manifest.defaultMessages
    );
    const marineForecast = renderMarineForecast(report, i18n.translator('en'), 'en');

    expect(report.days[0]?.marine).toMatchObject({
      requested: ['tide', 'wave', 'oceanCurrent', 'seaSurfaceTemperature'],
      unavailable: [],
      tideEvents: [
        { type: 'high', time: '2026-07-27T02:00', height: { value: 2.73, unit: 'm' } },
        { type: 'low', time: '2026-07-27T08:00', height: { value: 1.21, unit: 'm' } },
        { type: 'high', time: '2026-07-27T14:15', height: { value: 2.99, unit: 'm' } },
        { type: 'low', time: '2026-07-27T20:30', height: { value: 1.07, unit: 'm' } }
      ],
      waveHeightMax: { value: 1.4, unit: 'm' },
      oceanCurrentVelocityMax: { value: 1.8, unit: 'km/h' },
      seaSurfaceTemperatureMin: { value: 18.2, unit: '°C' },
      seaSurfaceTemperatureMax: { value: 18.7, unit: '°C' }
    });
    expect(marineForecast).toContain([
      'Tide times for Lisbon, 27-07-2026:',
      'High Tide 02h00 (2.73 m)',
      'Low Tide 08h00 (1.21 m)',
      'High Tide 14h15 (2.99 m)',
      'Low Tide 20h30 (1.07 m)'
    ].join('\n'));
  });

  it('reports requested marine metrics as unavailable without failing the atmospheric forecast', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (new URL(url).hostname === 'marine-api.open-meteo.com') {
        return new Response('{}', { status: 503 });
      }
      return jsonResponse({
        daily: { time: ['2026-07-27'], temperature_2m_max: [30] },
        daily_units: { temperature_2m_max: '°C' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({
      cacheTtlSeconds: 0,
      metrics: { tide: true }
    });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({
        location: lisbonLocation(),
        selection: { startDay: 0, endDay: 0 },
        includeMarine: true
      }),
      serviceContext()
    ) as WeatherQueryOutput;
    expect(result.kind).toBe('forecast');
    if (result.kind !== 'forecast') {
      throw new Error('Expected forecast weather query output.');
    }
    const report = result.report;

    expect(report.days[0]?.marine).toMatchObject({
      requested: ['tide'],
      unavailable: ['tide'],
      tideEvents: []
    });
  });

  it('keeps auto marine forecasts only when the returned sea cell is near the location', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'marine-api.open-meteo.com') {
        return jsonResponse({
          latitude: 38.72,
          longitude: -9.13,
          minutely_15: {
            time: ['2026-07-27T01:45', '2026-07-27T02:00', '2026-07-27T02:15'],
            sea_level_height_msl: [2.5, 2.73, 2.6]
          },
          minutely_15_units: { sea_level_height_msl: 'm' }
        });
      }
      return jsonResponse({
        daily: { time: ['2026-07-27'], temperature_2m_max: [30] },
        daily_units: { temperature_2m_max: '°C' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({
      cacheTtlSeconds: 0,
      metrics: { tide: true }
    });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({
        location: lisbonLocation(),
        selection: { startDay: 0, endDay: 0 },
        includeMarine: 'auto'
      }),
      serviceContext()
    ) as WeatherQueryOutput;

    expect(result.kind).toBe('forecast');
    expect(result.kind === 'forecast' && result.report.days[0]?.marine).toMatchObject({
      requested: ['tide'],
      unavailable: [],
      tideEvents: [{ type: 'high', time: '2026-07-27T02:00', height: { value: 2.73, unit: 'm' } }]
    });
  });

  it('omits auto marine forecasts when the returned sea cell is too far inland', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'marine-api.open-meteo.com') {
        return jsonResponse({
          latitude: 38.72,
          longitude: -9.13,
          minutely_15: {
            time: ['2026-07-27T01:45', '2026-07-27T02:00', '2026-07-27T02:15'],
            sea_level_height_msl: [2.5, 2.73, 2.6]
          },
          minutely_15_units: { sea_level_height_msl: 'm' }
        });
      }
      return jsonResponse({
        daily: { time: ['2026-07-27'], temperature_2m_max: [30] },
        daily_units: { temperature_2m_max: '°C' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryMethod = serviceMethod({
      cacheTtlSeconds: 0,
      metrics: { tide: true }
    });

    const result = await queryMethod.handler(
      queryMethod.inputSchema.parse({
        location: {
          label: 'Evora',
          latitude: 38.5667,
          longitude: -7.9,
          timezone: 'Europe/Lisbon'
        },
        selection: { startDay: 0, endDay: 0 },
        includeMarine: 'auto'
      }),
      serviceContext()
    ) as WeatherQueryOutput;

    expect(result.kind).toBe('forecast');
    expect(result.kind === 'forecast' && result.report.days[0]?.marine).toBeUndefined();
  });

});

function serviceMethod(
  config: Record<string, unknown> = {},
  services?: { call: <Output = unknown>(input: PluginServiceCallInput) => Promise<Output> }
) {
  const registrations = weatherPlugin.registerServices?.({
    pluginId: weatherPlugin.manifest.pluginId,
    manifest: weatherPlugin.manifest,
    config: {} as never,
    logger: {} as never,
    audit: {} as never,
    dataStore: {} as never,
    ephemeralStore: new MemoryPluginEphemeralStore(weatherPlugin.manifest.pluginId),
    queue: {} as never,
    i18n: {} as never,
    ...(services ? { services } : {}),
    configFor: vi.fn(async () => config),
    enabledFor: vi.fn(async () => true),
    platform: { transport: {} as never }
  });
  const method = registrations?.[0]?.methods.find((candidate) => candidate.name === WEATHER_QUERY_METHOD);
  if (!method) {
    throw new Error(`Expected weather service method ${WEATHER_QUERY_METHOD}.`);
  }
  return method;
}

function serviceContext() {
  return {
    callerPluginId: weatherPlugin.manifest.pluginId,
    providerPluginId: weatherPlugin.manifest.pluginId,
    serviceId: WEATHER_SERVICE_ID,
    method: WEATHER_QUERY_METHOD,
    scopeId: 'scope-1',
    actorWid: 'user@c.us'
  };
}

function lisbonLocation() {
  return {
    label: 'Lisbon',
    latitude: 38.7223,
    longitude: -9.1393,
    timezone: 'Europe/Lisbon'
  };
}

function commandHarness(services: { call: <Output = unknown>(input: PluginServiceCallInput) => Promise<Output> }) {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    weatherPlugin.manifest.messageNamespace,
    weatherPlugin.manifest.defaultMessages
  );
  const router = new CommandRouter({
    authorize: vi.fn().mockResolvedValue({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'ASSIST'
    })
  } as never, undefined, false, i18n);
  weatherPlugin.registerCommands?.({
    router,
    permissions: {} as never,
    config: {} as never,
    flowEngine: {} as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    pluginId: weatherPlugin.manifest.pluginId,
    manifest: weatherPlugin.manifest,
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(weatherPlugin.manifest.pluginId),
    services,
    configFor: vi.fn(async () => ({ enabled: true })),
    enabledFor: vi.fn(async () => true),
    setConfig: vi.fn(),
    enqueuePluginJob: vi.fn()
  });
  return {
    async run(body: string) {
      const message = normalizedMessage({
        body,
        chatId: 'group@g.us',
        senderWid: 'user@c.us',
        authorWid: 'user@c.us',
        context: 'group'
      });
      const command = parseCommand(body, []);
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter(),
        actor: testMessageActor('user@c.us')
      });
    }
  };
}

function assistantToolHarness(services: { call: <Output = unknown>(input: PluginServiceCallInput) => Promise<Output> }) {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(
    i18n.getDefaultLocale(),
    weatherPlugin.manifest.messageNamespace,
    weatherPlugin.manifest.defaultMessages
  );
  const tools = weatherPlugin.registerAssistantTools?.({
    router: new CommandRouter(),
    permissions: {} as never,
    config: {} as never,
    flowEngine: {} as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n,
    pluginId: weatherPlugin.manifest.pluginId,
    manifest: weatherPlugin.manifest,
    logger: { warn: vi.fn() } as never,
    services
  } as never) ?? [];
  const tool = tools[0];
  if (!tool) {
    throw new Error('Expected official.weather.query assistant tool.');
  }
  return {
    tool,
    toolContext: {
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      actor: testMessageActor('user@c.us'),
      context: {
        responseLocale: { locale: 'en', source: 'DEFAULT' }
      },
      translate: i18n.translator('en')
    } as never
  };
}

function currentQueryOutput(): WeatherQueryOutput {
  return {
    kind: 'current',
    report: {
      provider: 'open-meteo',
      fetchedAt: '2026-07-27T12:00:00.000Z',
      location: {
        label: 'Cascais, Portugal',
        latitude: 38.6979,
        longitude: -9.4215,
        timezone: 'auto'
      },
      units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
      current: {
        time: '2026-07-27T12:00',
        weatherCode: 0,
        temperature2m: { value: 24, unit: '°C' }
      }
    }
  };
}

function forecastQueryOutput(selection: { startDay: number; endDay: number }): WeatherQueryOutput {
  return {
    kind: 'forecast',
    selection,
    report: {
      provider: 'open-meteo',
      fetchedAt: '2026-07-27T12:00:00.000Z',
      location: {
        label: 'Sintra, Portugal',
        latitude: 38.8029,
        longitude: -9.3817,
        timezone: 'auto'
      },
      units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
      days: [{
        date: '2026-07-27',
        weatherCode: 1,
        temperatureMax: { value: 25, unit: '°C' },
        temperatureMin: { value: 17, unit: '°C' }
      }]
    }
  };
}

function coastalMarineForecastQueryOutput(): WeatherQueryOutput {
  return {
    kind: 'forecast',
    selection: { startDay: 0, endDay: 0 },
    report: {
      provider: 'open-meteo',
      fetchedAt: '2026-07-27T12:00:00.000Z',
      location: {
        label: 'Sesimbra',
        latitude: 38.4445,
        longitude: -9.1015,
        timezone: 'auto'
      },
      units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
      days: [{
        date: '2026-07-27',
        marine: {
          requested: ['tide'],
          unavailable: [],
          tideEvents: [
            { type: 'high', time: '2026-07-27T02:00', height: { value: 2.73, unit: 'm' } }
          ]
        }
      }]
    }
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}
