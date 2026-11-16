export type WhatsAppWebLayout = 'auto' | 'phone' | 'desktop';
export interface WhatsAppWebViewport {
  width: number;
  height: number;
  layout?: WhatsAppWebLayout;
}

export const WHATSAPP_WEB_COMPACT_BREAKPOINT = 760;

/** Keep CSS coordinates separate from the high-density screencast's image pixels. */
export function browserViewportForDisplay(display: WhatsAppWebViewport, compactUnavailable = false): {
  width: number; height: number; deviceScaleFactor: number;
} {
  // The window presets choose its shape. Content always reflows at the actual
  // display size; rendering a larger desktop then shrinking it makes text tiny
  // and introduces letterboxing when either dimension reaches a limit.
  return {
    width: Math.round(Math.max(240, Math.min(3840, display.width))),
    height: Math.round(Math.max(160, Math.min(2160, display.height))),
    deviceScaleFactor: !compactUnavailable && display.width <= WHATSAPP_WEB_COMPACT_BREAKPOINT ? 2 : 1
  };
}
