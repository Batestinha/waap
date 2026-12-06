import type { AppConfig } from '../config/runtimeConfig';
import { chromiumEnvironment } from './chromiumEnvironment';

export function createPuppeteerOptions(config: Pick<AppConfig, 'PUPPETEER_ARGS' | 'PUPPETEER_EXECUTABLE_PATH'>): Record<string, unknown> {
  const options: Record<string, unknown> = {
    headless: true,
    // The runtime's shutdown() closes the client and its browser in order. Puppeteer's own signal handlers would
    // kill Chromium at the first SIGTERM, before the drain, and leave a stale profile lock.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false
  };
  const environment = chromiumEnvironment();
  if (environment) options.env = environment;
  if (config.PUPPETEER_EXECUTABLE_PATH) {
    options.executablePath = config.PUPPETEER_EXECUTABLE_PATH;
  }
  if (config.PUPPETEER_ARGS && config.PUPPETEER_ARGS.length > 0) {
    options.args = config.PUPPETEER_ARGS;
  }
  return options;
}

export function normalizePairingPhoneNumber(raw: string): string {
  return raw.replace(/\D/g, '');
}
