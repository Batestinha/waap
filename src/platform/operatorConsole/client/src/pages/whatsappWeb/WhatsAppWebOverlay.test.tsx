import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeOverlayState, resizeOverlayFromCorner, whatsAppWebLauncherPlacement, whatsAppWebLauncherVisible, whatsAppWebPagePath, type OverlayState } from './WhatsAppWebOverlay';

const visible = (pathname: string, overlayEnabled: boolean, search = '', open = false) => whatsAppWebLauncherVisible({ pathname, search, overlayEnabled, open });

describe('WhatsApp Web floating launcher', () => {
  it('shows on every page, Chats included, when the overlay is enabled', () => {
    expect(visible('/operator-console/overview', true)).toBe(true);
    expect(visible('/settings/archive', true)).toBe(true);
    expect(visible('/whatsapp/archive', true)).toBe(true);
    expect(visible('/whatsapp/archive/', true)).toBe(true);
  });

  it('sits above the composer on Chats', () => {
    expect(whatsAppWebLauncherPlacement('/whatsapp/archive')).toBe('chats');
    expect(whatsAppWebLauncherPlacement('/whatsapp/archive/')).toBe('chats');
    expect(whatsAppWebLauncherPlacement('/settings/archive')).toBe('default');
  });

  it('omits the launcher only on the dedicated viewer when enabled', () => {
    expect(visible('/platform/whatsapp-accounts-providers', true, '?account=a&tab=web')).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers/', true, '?tab=web')).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', true, '?account=a&tab=linked&device=web')).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', true, '?account=a&tab=primary&device=web')).toBe(true);
    expect(visible('/platform/whatsapp-web', true)).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', true, '?tab=connection')).toBe(true);
    expect(visible('/platform/whatsapp-accounts-providers', true, '?tab=runtime')).toBe(true);
  });

  it('honors the overlay setting and preserves an existing floating window', () => {
    expect(visible('/operator-console/overview', false)).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', false, '?tab=connection')).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', false, '?account=a&tab=web')).toBe(false);
    expect(visible('/platform/whatsapp-web', false)).toBe(false);
    expect(visible('/operator-console/overview', false, '', true)).toBe(true);
  });

  it('opens the full page through the route alias for the current bot', () => {
    expect(whatsAppWebPagePath('bot-wa-1')).toBe('/platform/whatsapp-web?runtimeBindingId=bot-wa-1');
  });
});

describe('resizing the floating window from any corner', () => {
  const globalWindow = globalThis as unknown as { window?: unknown };
  beforeEach(() => { globalWindow.window = { innerWidth: 1600, innerHeight: 1000 }; });
  afterEach(() => { delete globalWindow.window; });
  // Window size includes the title bar, padding and borders.
  const origin: OverlayState = { x: 400, y: 300, width: 658, height: 430, minimized: false };
  const right = (state: OverlayState) => state.x + state.width;
  const bottom = (state: OverlayState) => state.y + state.height;

  it('keeps the opposite corner fixed while resizing each axis independently', () => {
    const se = resizeOverlayFromCorner(origin, 'se', 160, 0);
    expect(se).toMatchObject({ x: 400, y: 300, width: 818 });
    expect(se.height).toBe(origin.height);
    const nw = resizeOverlayFromCorner(origin, 'nw', -160, 0);
    expect([right(nw), bottom(nw), nw.width]).toEqual([right(origin), bottom(origin), 818]);
    const ne = resizeOverlayFromCorner(origin, 'ne', 160, 0);
    expect([ne.x, bottom(ne), ne.width]).toEqual([origin.x, bottom(origin), 818]);
    const sw = resizeOverlayFromCorner(origin, 'sw', 0, 90);
    expect([right(sw), sw.y]).toEqual([right(origin), origin.y]);
    expect(sw.width).toBe(origin.width);
    expect(sw.height).toBe(origin.height + 90);
  });

  it('shrinks no smaller than the minimum and stops at the viewport edge', () => {
    expect(resizeOverlayFromCorner(origin, 'nw', 300, 300)).toMatchObject({ width: 658, height: 430, x: 400, y: 300 });
    const grown = resizeOverlayFromCorner(origin, 'nw', -2000, -2000);
    expect(grown.x).toBeGreaterThanOrEqual(8);
    expect(grown.y).toBeGreaterThanOrEqual(8);
    expect([right(grown), bottom(grown)]).toEqual([right(origin), bottom(origin)]);
  });

  it('resizes phone windows freely while keeping each opposite corner fixed', () => {
    const phone: OverlayState = {x:400,y:100,width:398,height:700,minimized:false,layout:'phone'};
    for (const corner of ['nw','ne','sw','se'] as const) {
      const resized = resizeOverlayFromCorner(phone, corner, corner.endsWith('e') ? 50 : -50, corner.startsWith('s') ? 80 : -80);
      expect(resized.width).toBe(448);
      expect(resized.height).toBe(780);
      expect(corner.endsWith('e') ? resized.x : right(resized)).toBe(corner.endsWith('e') ? phone.x : right(phone));
      expect(corner.startsWith('s') ? resized.y : bottom(resized)).toBe(corner.startsWith('s') ? phone.y : bottom(phone));
    }
  });
  it.each([[320, 600], [390, 844], [740, 360]])('fits both presets and minimized windows inside a %s × %s screen', (width, height) => {
    globalWindow.window = { innerWidth: width, innerHeight: height };
    for (const layout of ['phone', 'desktop'] as const) {
      const fitted = normalizeOverlayState({...origin, width: 1920, height: 1080, layout});
      expect(fitted.width).toBeLessThanOrEqual(width - 16);
      expect(fitted.height).toBeLessThanOrEqual(height - 16);
      expect(fitted.x + fitted.width).toBeLessThanOrEqual(width - 8);
      expect(fitted.y + fitted.height).toBeLessThanOrEqual(height - 8);
      const minimized = normalizeOverlayState({...fitted, minimized: true, x: 2000});
      expect(minimized.x + Math.min(320, width - 16)).toBeLessThanOrEqual(width - 8);
    }
  });

});
