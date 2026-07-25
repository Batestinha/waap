import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WHATSAPP_WEB_USER_AGENT,
  createPuppeteerOptions,
  normalizePairingPhoneNumber,
  resolveWhatsappWebUserAgent
} from '../src/platform/transport/clientFactory';

describe('WhatsApp client factory', () => {
  it('accepts formatted international pairing phone numbers', () => {
    expect(normalizePairingPhoneNumber('+351 912 345 678')).toBe('351912345678');
    expect(normalizePairingPhoneNumber('+1 (202) 555-0108')).toBe('12025550108');
  });

  it('passes configured Chromium executable and args to Puppeteer', () => {
    expect(createPuppeteerOptions({
      PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium',
      PUPPETEER_ARGS: ['--no-sandbox', '--disable-dev-shm-usage']
    })).toEqual({
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
  });

  it('uses a modern WhatsApp Web user agent by default', () => {
    expect(resolveWhatsappWebUserAgent({ WA_WEB_USER_AGENT: '' })).toBe(DEFAULT_WHATSAPP_WEB_USER_AGENT);
    expect(DEFAULT_WHATSAPP_WEB_USER_AGENT).toContain('Chrome/150.');
  });

  it('uses the configured WhatsApp Web user agent when provided', () => {
    expect(resolveWhatsappWebUserAgent({
      WA_WEB_USER_AGENT: 'Mozilla/5.0 custom browser'
    })).toBe('Mozilla/5.0 custom browser');
  });
});
