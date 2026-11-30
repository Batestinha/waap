import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPuppeteerOptions, normalizePairingPhoneNumber } from '../src/platform/transport/clientFactory';
import { chromiumEnvironment } from '../src/platform/transport/chromiumEnvironment';

describe('WhatsApp client factory', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('accepts formatted international pairing phone numbers', () => {
    expect(normalizePairingPhoneNumber('+351 912 345 678')).toBe('351912345678');
    expect(normalizePairingPhoneNumber('+1 (202) 555-0108')).toBe('12025550108');
  });

  it('passes configured Chromium executable and args to Puppeteer', () => {
    vi.stubEnv('LD_PRELOAD', '');
    expect(createPuppeteerOptions({
      PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium',
      PUPPETEER_ARGS: ['--no-sandbox', '--disable-dev-shm-usage']
    })).toEqual({
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
  });

  it('isolates the production Node allocator from Chromium without changing the parent environment', () => {
    vi.stubEnv('LD_PRELOAD', 'libjemalloc.so.2');
    vi.stubEnv('MALLOC_CONF', 'background_thread:true,narenas:2');
    const options = createPuppeteerOptions({ PUPPETEER_ARGS: [], PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium' });
    const environment = options.env as NodeJS.ProcessEnv;
    expect(environment.LD_PRELOAD).toBeUndefined();
    expect(environment.MALLOC_CONF).toBeUndefined();
    expect(environment.PATH).toBe(process.env.PATH);
    expect(process.env.LD_PRELOAD).toBe('libjemalloc.so.2');
    expect(process.env.MALLOC_CONF).toBe('background_thread:true,narenas:2');
    expect(options.args).toBeUndefined();
  });

  it('preserves unrelated preloads, configuration and Chromium isolation', () => {
    const source = { LD_PRELOAD: '/opt/security.so:/usr/lib/libjemalloc.so.2 /opt/telemetry.so', MALLOC_CONF: 'narenas:2', PATH: '/usr/bin' };
    expect(chromiumEnvironment(source)).toEqual({ LD_PRELOAD: '/opt/security.so:/opt/telemetry.so', PATH: '/usr/bin' });
    expect(source.LD_PRELOAD).toContain('libjemalloc');
    expect(chromiumEnvironment({ LD_PRELOAD: '/opt/security.so', MALLOC_CONF: 'unchanged' })).toBeUndefined();
    expect(chromiumEnvironment({})).toBeUndefined();
  });
});
