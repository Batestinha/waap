import { timezoneForPoint } from '../../../../.cache/official-plugin-tests/geocoder/src/timezone';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assistantCoverageIssues } from '../../../../src/platform/nlAssistant';
import { historicalManifest } from '../../../fixtures/historicalHost';
import type { PluginServiceCallContext } from '../../../../.cache/official-plugin-tests/geocoder/node_modules/@wabs/plugin-sdk/dist/services';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { geocoderPlugin } from '../../../../.cache/official-plugin-tests/geocoder/src';
import { mapLinks } from '../../../../.cache/official-plugin-tests/geocoder/src/service';
import {
  GEOCODER_GEOCODE_METHOD,
  GEOCODER_REVERSE_GEOCODE_METHOD,
  type GeocodeOutput,
  type ReverseGeocodeOutput,
  geocodeInputSchema,
  mapLinksInputSchema
} from '../../../../.cache/official-plugin-tests/geocoder/src/serviceApi';

describe('official.geocoder', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [38.7223, -9.1393, 'Europe/Lisbon'],
    [41.1579, -8.6291, 'Europe/Lisbon'],
    [32.6669, -16.9241, 'Atlantic/Madeira'],
    [37.7412, -25.6756, 'Atlantic/Azores'],
    [35.6762, 139.6503, 'Asia/Tokyo']
  ] as const)('infers %s,%s as %s without a country or timezone choice', (latitude, longitude, timezone) => {
    expect(timezoneForPoint({ latitude, longitude })).toEqual({ timezone, candidates: [timezone] });
  });

  it('is a service-only plugin with a strict public contract', () => {
    expect(geocoderPlugin.manifest.commands).toEqual([]);
    expect(geocoderPlugin.manifest.eventSubscriptions).toEqual([]);
    expect(geocoderPlugin.manifest.backgroundJobs).toEqual([]);
    expect(geocoderPlugin).not.toHaveProperty('registerCommands');
    expect(geocoderPlugin).not.toHaveProperty('registerHooks');
    expect(geocoderPlugin).not.toHaveProperty('registerAssistantTools');
    expect(assistantCoverageIssues({
      commands: [],
      manifests: [historicalManifest(geocoderPlugin.manifest)],
      requirePluginMetadata: true
    })).toEqual([]);

    expect(() => geocodeInputSchema.parse({
      query: 'Lisbon',
      restrictToBounds: true
    })).toThrow('bounds are required');
    expect(() => geocodeInputSchema.parse({
      query: 'Lisbon',
      extra: true
    })).toThrow();
  });

  it('normalizes forward geocoding results and caches them per scope and provider configuration', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('q')).toBe('Praia da Ursa');
      expect(url.searchParams.get('accept-language')).toBe('pt-PT');
      expect(url.searchParams.get('countrycodes')).toBe('pt');
      expect(url.searchParams.get('format')).toBe('geocodejson');
      return jsonResponse(nominatimResponse([nominatimFeature()]));
    });
    vi.stubGlobal('fetch', fetchMock);
    const store = new MemoryPluginEphemeralStore(geocoderPlugin.manifest.pluginId);
    const method = serviceMethod(GEOCODER_GEOCODE_METHOD, store);
    const parsedInput = method.inputSchema.parse({
      query: 'Praia da Ursa',
      countryCodes: ['pt']
    });

    const first = await method.handler(parsedInput, serviceContext('scope-1')) as GeocodeOutput;
    const second = await method.handler(parsedInput, serviceContext('scope-1')) as GeocodeOutput;
    const otherScope = await method.handler(parsedInput, serviceContext('scope-2')) as GeocodeOutput;

    expect(first).toMatchObject({
      provider: 'nominatim',
      results: [{
        label: 'Praia da Ursa, Sintra, Portugal',
        name: 'Praia da Ursa',
        timezone: 'Europe/Lisbon',
        point: {
          latitude: 38.7904,
          longitude: -9.4923
        },
        address: {
          locality: 'Colares',
          city: 'Sintra',
          country: 'Portugal',
          countryCode: 'PT'
        },
        boundingBox: {
          south: 38.78,
          west: -9.5,
          north: 38.8,
          east: -9.48
        },
        providerRef: 'node:123',
        attribution: {
          url: 'https://www.openstreetmap.org/copyright'
        }
      }]
    });
    expect(second).toEqual(first);
    expect(otherScope.results).toEqual(first.results);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches reverse-geocoding misses and supports actor-free service calls', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(nominatimResponse([])));
    vi.stubGlobal('fetch', fetchMock);
    const store = new MemoryPluginEphemeralStore(geocoderPlugin.manifest.pluginId);
    const method = serviceMethod(GEOCODER_REVERSE_GEOCODE_METHOD, store);
    const input = method.inputSchema.parse({
      latitude: 38.7904,
      longitude: -9.4923
    });

    const first = await method.handler(input, serviceContext('scope-1', false)) as ReverseGeocodeOutput;
    const second = await method.handler(input, serviceContext('scope-1', false)) as ReverseGeocodeOutput;

    expect(first).toMatchObject({ provider: 'nominatim', place: null });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates cancellation without calling the provider', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const store = new MemoryPluginEphemeralStore(geocoderPlugin.manifest.pluginId);
    const method = serviceMethod(GEOCODER_REVERSE_GEOCODE_METHOD, store);
    const controller = new AbortController();
    controller.abort();

    await expect(method.handler(method.inputSchema.parse({
      latitude: 38.7904,
      longitude: -9.4923
    }), {
      ...serviceContext('scope-1'),
      signal: controller.signal
    })).rejects.toThrow('aborted');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('builds deterministic map links without a provider request', () => {
    const links = mapLinks(mapLinksInputSchema.parse({
      latitude: 38.7904,
      longitude: -9.4923,
      label: 'Praia da Ursa',
      zoom: 16
    }));

    expect(links.openStreetMapUrl).toContain('mlat=38.7904');
    expect(links.openStreetMapUrl).toContain('#map=16/38.7904/-9.4923');
    expect(links.geoUri).toBe('geo:38.7904,-9.4923?q=38.7904%2C-9.4923(Praia%20da%20Ursa)');
  });
});

function serviceMethod(
  methodName: string,
  ephemeralStore: MemoryPluginEphemeralStore
) {
  const registrations = geocoderPlugin.registerServices?.({
    pluginId: geocoderPlugin.manifest.pluginId,
    manifest: geocoderPlugin.manifest,
    ephemeralStore,
    configFor: vi.fn(async () => ({
      defaultLanguage: 'pt-PT',
      cache: {
        successTtlSeconds: 86_400,
        reverseTtlSeconds: 604_800,
        notFoundTtlSeconds: 300
      },
      rateLimit: { minimumIntervalMs: 0 },
      providerSettings: {
        nominatim: {
          baseUrl: 'https://nominatim.example.test',
          userAgent: 'GeocoderTest/1.0',
          contactEmail: ''
        }
      }
    })),
    enabledFor: vi.fn(async () => true)
  });
  const method = registrations?.[0]?.methods.find((candidate) => candidate.name === methodName);
  if (!method) {
    throw new Error(`Expected geocoder service method ${methodName}.`);
  }
  return method;
}

function serviceContext(
  scopeId: string,
  includeActor = true
): PluginServiceCallContext {
  return {
    callerPluginId: 'consumer.plugin',
    providerPluginId: geocoderPlugin.manifest.pluginId,
    serviceId: 'official.geocoder.v1',
    method: GEOCODER_GEOCODE_METHOD,
    scopeId,
    ...(includeActor ? { actorWid: 'user@c.us' } : {})
  };
}

function nominatimResponse(features: unknown[]) {
  return {
    type: 'FeatureCollection',
    geocoding: {
      version: '0.1.0',
      attribution: 'Data © OpenStreetMap contributors, ODbL 1.0'
    },
    features
  };
}

function nominatimFeature() {
  return {
    type: 'Feature',
    properties: {
      geocoding: {
        place_id: 987,
        osm_type: 'node',
        osm_id: 123,
        osm_key: 'natural',
        osm_value: 'beach',
        type: 'beach',
        label: 'Praia da Ursa, Sintra, Portugal',
        name: 'Praia da Ursa',
        locality: 'Colares',
        city: 'Sintra',
        country: 'Portugal',
        country_code: 'pt'
      }
    },
    geometry: {
      type: 'Point',
      coordinates: [-9.4923, 38.7904]
    },
    bbox: [-9.5, 38.78, -9.48, 38.8]
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}
