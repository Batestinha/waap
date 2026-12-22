import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { remoteReturn, normalizeOverlayState, readBubbleReturn, resizeOverlayFromCorner, whatsAppWebLauncherPlacement, whatsAppWebLauncherVisible, whatsAppWebPagePath, type OverlayState } from './WhatsAppWebOverlay';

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

  it('omits the launcher only on WhatsApp Remote workspace, which has the viewers', () => {
    expect(visible('/native-ui', true)).toBe(false);
    expect(visible('/native-ui/', true, '?runtimeBindingId=b&from=bubble')).toBe(false);
    expect(visible('/platform/whatsapp-web', true)).toBe(false);
    // The account's WhatsApp Web tab shows health and controls now, not a viewer.
    expect(visible('/platform/whatsapp-accounts-providers', true, '?account=a&tab=linked&device=web')).toBe(true);
    expect(visible('/platform/whatsapp-accounts-providers', true, '?tab=connection')).toBe(true);
  });

  it('honors the overlay setting and preserves an existing floating window', () => {
    expect(visible('/operator-console/overview', false)).toBe(false);
    expect(visible('/platform/whatsapp-accounts-providers', false, '?tab=connection')).toBe(false);
    expect(visible('/native-ui', false)).toBe(false);
    expect(visible('/operator-console/overview', false, '', true)).toBe(true);
    expect(visible('/native-ui', true, '', true)).toBe(true);
  });

  it('opens WhatsApp Remote workspace for the current bot, at a place and with the way back', () => {
    expect(whatsAppWebPagePath('bot-wa-1')).toBe('/native-ui?runtimeBindingId=bot-wa-1');
    expect(whatsAppWebPagePath('bot-wa-1', { place: 'web', fromBubble: true })).toBe('/native-ui?runtimeBindingId=bot-wa-1&place=web&from=bubble');
  });
});

describe('the way back from WhatsApp Remote workspace', () => {
  const store = new Map<string, string>();
  const globalWindow = globalThis as unknown as { window?: unknown };
  beforeEach(() => { store.clear(); globalWindow.window = { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } }; });
  afterEach(() => { delete globalWindow.window; });

  it('reads the saved page and window, and refuses anything that is not a console path', () => {
    const overlay: OverlayState = { x: 900, y: 120, width: 420, height: 700, minimized: true, layout: 'phone' };
    store.set('operator-console.native-ui.bubble-return.v1', JSON.stringify({ path: '/chats?chatId=1', label: 'Chats', overlay, runtimeBindingId: 'b' }));
    expect(readBubbleReturn()).toEqual({ path: '/chats?chatId=1', label: 'Chats', overlay, runtimeBindingId: 'b' });
    store.set('operator-console.native-ui.bubble-return.v1', JSON.stringify({ path: '/chats?chatId=1', label: 'Chats', overlay, runtimeBindingId: 'b', place: 'web' }));
    expect(readBubbleReturn()?.place).toBe('web');
    store.set('operator-console.native-ui.bubble-return.v1', JSON.stringify({ path: '/chats?chatId=1', label: 'Chats', overlay, runtimeBindingId: 'b', place: 'unknown' }));
    expect(readBubbleReturn()?.place).toBeUndefined();
    store.set('operator-console.native-ui.bubble-return.v1', JSON.stringify({ path: 'https://elsewhere.example/', label: 'x', overlay, runtimeBindingId: 'b' }));
    expect(readBubbleReturn()).toBeNull();
    store.set('operator-console.native-ui.bubble-return.v1', JSON.stringify({ path: '//elsewhere.example/', label: 'x', overlay, runtimeBindingId: 'b' }));
    expect(readBubbleReturn()).toBeNull();
    store.set('operator-console.native-ui.bubble-return.v1', 'not json');
    expect(readBubbleReturn()).toBeNull();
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

it('returns from fullscreen with the new bot and mode and keeps the original page and geometry', () => {
  const back = { path: '/chats?runtimeBindingId=mara&as=mara', label: 'Chats', runtimeBindingId: 'mara',
    overlay: { x: 20, y: 30, width: 420, height: 660, minimized: false }, place: 'web' as const };
  expect(remoteReturn(back, 'gil', 'primary-device')).toEqual({ ...back, runtimeBindingId: 'gil', place: 'primary-device' });
  expect(back.runtimeBindingId).toBe('mara');
});
