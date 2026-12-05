import { describe, expect, it } from 'vitest';
import { isWhatsappWebFeatureProviderNavigationRace } from '../src/runtime/accountRuntime/webFeatureProviderErrors';

function failure(message: string, frame: string): Error {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at CdpPage.exposeFunction (/app/node_modules/puppeteer-core/lib/cjs/puppeteer/cdp/Page.js:1)\n    at async ${frame}`;
  return error;
}

describe('isWhatsappWebFeatureProviderNavigationRace', () => {
  const inject = 'Client.inject (/app/node_modules/whatsapp-web.js/src/Client.js:196:21)';
  const binding = "Failed to add page binding with name onQRChangedEvent: window['onQRChangedEvent'] already exists!";

  it('keeps the runtime up when a logout navigation re-injects a binding Puppeteer still holds', () => {
    expect(isWhatsappWebFeatureProviderNavigationRace(failure(binding, inject))).toBe(true);
    expect(isWhatsappWebFeatureProviderNavigationRace(failure('Execution context was destroyed, most likely because of a navigation.', inject))).toBe(true);
  });

  it('still exits for the same messages from anywhere else and for other whatsapp-web.js failures', () => {
    expect(isWhatsappWebFeatureProviderNavigationRace(failure(binding, 'probe (/app/dist/src/platform/transport/privateProbe.js:1:1)'))).toBe(false);
    expect(isWhatsappWebFeatureProviderNavigationRace(failure('Protocol error: Target closed', inject))).toBe(false);
    expect(isWhatsappWebFeatureProviderNavigationRace('Execution context was destroyed')).toBe(false);
  });
});
