import { describe, expect, it } from 'vitest';
import { whatsAppWebLauncherVisible, whatsAppWebPagePath } from './WhatsAppWebOverlay';

const visible = (pathname: string, overlayEnabled: boolean, search = '', open = false) => whatsAppWebLauncherVisible({ pathname, search, overlayEnabled, open });

describe('WhatsApp Web floating launcher', () => {
  it('shows on every page except Chats when the overlay is enabled', () => {
    expect(visible('/operator-console/overview', true)).toBe(true);
    expect(visible('/settings/archive', true)).toBe(true);
    expect(visible('/whatsapp/archive', true)).toBe(false);
    expect(visible('/whatsapp/archive/', true)).toBe(false);
    expect(visible('/whatsapp/archive', true, '', true)).toBe(true);
  });

  it('shows only on the account WhatsApp Web tab when the overlay is disabled', () => {
    expect(visible('/operator-console/overview', false)).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', false, '?tab=connection')).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', false, '?account=a&tab=web')).toBe(true);
    expect(visible('/platform/whatsapp-web', false)).toBe(true);
  });

  it('opens the full page through the route alias for the current bot', () => {
    expect(whatsAppWebPagePath('bot-wa-1')).toBe('/platform/whatsapp-web?runtimeBindingId=bot-wa-1');
  });
});
