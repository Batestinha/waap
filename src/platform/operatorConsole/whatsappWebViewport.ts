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
  if (!compactUnavailable && display.layout !== 'desktop' && (display.layout === 'phone' || display.width <= WHATSAPP_WEB_COMPACT_BREAKPOINT)) {
    return {
      width: Math.round(Math.max(320, Math.min(WHATSAPP_WEB_COMPACT_BREAKPOINT, display.width))),
      height: Math.round(Math.max(240, Math.min(2160, display.height))),
      deviceScaleFactor: 2
    };
  }
  const scale = Math.min(1, display.width / 1280, display.height / 720) || 1;
  return {
    width: Math.max(1280, Math.min(3840, Math.round(display.width / scale))),
    height: Math.max(720, Math.min(2160, Math.round(display.height / scale))),
    deviceScaleFactor: 1
  };
}
