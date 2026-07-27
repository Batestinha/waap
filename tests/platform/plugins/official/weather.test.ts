import { describe, expect, it, vi, afterEach } from 'vitest';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { I18nService } from '../../../../src/platform/i18n';
import type { PluginServiceCallInput } from '../../../../src/platform/pluginRuntime/pluginServices';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { MockTransportAdapter } from '../../../../src/platform/transport/transportTypes';
import { weatherPlugin } from '../../../../src/plugins/official/weather';
import {
  WEATHER_CURRENT_METHOD,
  WEATHER_FORECAST_METHOD,
  WEATHER_MARINE_METHOD,
  WEATHER_SERVICE_ID,
  type WeatherCurrentOutput,
  type WeatherForecastOutput,
  type WeatherMarineOutput
} from '../../../../src/plugins/official/weather/serviceApi';
import { MemoryPluginDataStore, normalizedMessage } from './testUtils';

describe('official.weather', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches current and marine weather through the service and caches responses', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'marine-api.open-meteo.com') {
        expect(parsed.searchParams.get('current')).toContain('sea_level_height_msl');
        return jsonResponse({
          current: {
            time: '2026-07-18T12:15',
            sea_level_height_msl: 1.2,
            wave_height: 0.8,
            wave_direction: 270,
            wave_period: 8,
            ocean_current_velocity: 2.4,
            ocean_current_direction: 180,
            sea_surface_temperature: 18.3
          },
          current_units: {
            time: 'iso8601',
            sea_level_height_msl: 'm',
            wave_height: 'm',
            wave_direction: '°',
            wave_period: 's',
            ocean_current_velocity: 'km/h',
            ocean_current_direction: '°',
            sea_surface_temperature: '°C'
          }
        });
      }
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
    const currentMethod = serviceMethod(WEATHER_CURRENT_METHOD, {
      units: { temperatureUnit: 'fahrenheit', windSpeedUnit: 'mph', precipitationUnit: 'inch' },
      metrics: { tide: true, wave: true, oceanCurrent: true, seaSurfaceTemperature: true },
      cacheTtlSeconds: 600
    });

    const first = await currentMethod.handler(currentMethod.inputSchema.parse({}), serviceContext()) as WeatherCurrentOutput;
    const second = await currentMethod.handler(currentMethod.inputSchema.parse({}), serviceContext()) as WeatherCurrentOutput;

    expect(first.current.temperature2m).toEqual({ value: 22.5, unit: '°F' });
    expect(first.current.windSpeed10m).toEqual({ value: 12, unit: 'mph' });
    expect(first.marine?.seaLevelHeightMsl).toEqual({ value: 1.2, unit: 'm' });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
    const forecastMethod = serviceMethod(WEATHER_FORECAST_METHOD, {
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

    const report = await forecastMethod.handler(
      forecastMethod.inputSchema.parse({ days: 1 }),
      serviceContext()
    ) as WeatherForecastOutput;

    expect(report.days[0]).toMatchObject({
      relativeHumidityMax: { value: 82, unit: '%' },
      relativeHumidityMin: { value: 47, unit: '%' },
      relativeHumidityMean: { value: 64, unit: '%' }
    });
  });

  it('renders weather commands through the service caller', async () => {
    const callMock = vi.fn(async (input: PluginServiceCallInput) => {
      if (input.method === WEATHER_CURRENT_METHOD) {
        return currentOutput();
      }
      if (input.method === WEATHER_FORECAST_METHOD) {
        return forecastOutput();
      }
      if (input.method === WEATHER_MARINE_METHOD) {
        return marineOutput();
      }
      throw new Error(`Unexpected weather method: ${input.method}`);
    });
    const harness = commandHarness({
      call: <Output = unknown>(input: PluginServiceCallInput): Promise<Output> =>
        callMock(input) as Promise<Output>
    });

    const current = await harness.run('/weather');
    expect(current.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Weather for Lisbon')
    });

    const forecast = await harness.run('/weather forecast 2');
    expect(forecast.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Forecast for Lisbon')
    });
    expect(callMock).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: WEATHER_SERVICE_ID,
      method: WEATHER_FORECAST_METHOD,
      scopeId: 'scope-1',
      input: { days: 2 }
    }));

    const marine = await harness.run('/weather marine');
    expect(marine.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Marine weather for Lisbon')
    });
  });
});

function serviceMethod(methodName: string, config: Record<string, unknown> = {}) {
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
    configFor: vi.fn(async () => config),
    enabledFor: vi.fn(async () => true),
    platform: { transport: {} as never }
  });
  const method = registrations?.[0]?.methods.find((candidate) => candidate.name === methodName);
  if (!method) {
    throw new Error(`Expected weather service method ${methodName}.`);
  }
  return method;
}

function serviceContext() {
  return {
    callerPluginId: weatherPlugin.manifest.pluginId,
    providerPluginId: weatherPlugin.manifest.pluginId,
    serviceId: WEATHER_SERVICE_ID,
    method: WEATHER_CURRENT_METHOD,
    scopeId: 'scope-1',
    actorWid: 'user@c.us'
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
      const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter(),
        actor: { wid: 'user@c.us', aliases: ['user@c.us'], fromMe: false }
      });
    }
  };
}

function currentOutput(): WeatherCurrentOutput {
  return {
    provider: 'open-meteo',
    fetchedAt: '2026-07-18T12:00:00.000Z',
    location: { label: 'Lisbon', latitude: 38.7223, longitude: -9.1393, timezone: 'Europe/Lisbon' },
    units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
    current: {
      time: '2026-07-18T12:00',
      temperature2m: { value: 23, unit: '°C' },
      relativeHumidity2m: { value: 65, unit: '%' },
      windSpeed10m: { value: 14, unit: 'km/h' }
    }
  };
}

function forecastOutput(): WeatherForecastOutput {
  return {
    provider: 'open-meteo',
    fetchedAt: '2026-07-18T12:00:00.000Z',
    location: { label: 'Lisbon', latitude: 38.7223, longitude: -9.1393, timezone: 'Europe/Lisbon' },
    units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
    days: [{
      date: '2026-07-18',
      temperatureMax: { value: 28, unit: '°C' },
      temperatureMin: { value: 18, unit: '°C' },
      relativeHumidityMax: { value: 82, unit: '%' },
      relativeHumidityMin: { value: 47, unit: '%' },
      relativeHumidityMean: { value: 64, unit: '%' },
      precipitationSum: { value: 0, unit: 'mm' }
    }]
  };
}

function marineOutput(): WeatherMarineOutput {
  return {
    provider: 'open-meteo',
    fetchedAt: '2026-07-18T12:00:00.000Z',
    location: { label: 'Lisbon', latitude: 38.7223, longitude: -9.1393, timezone: 'Europe/Lisbon' },
    units: { temperatureUnit: 'celsius', windSpeedUnit: 'kmh', precipitationUnit: 'mm' },
    marine: {
      time: '2026-07-18T12:15',
      seaLevelHeightMsl: { value: 1.2, unit: 'm' },
      waveHeight: { value: 0.8, unit: 'm' }
    }
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}
