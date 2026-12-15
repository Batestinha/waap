import type { ThemeConfig } from '@m3/ui';

/**
 * The console's colour scheme. Colours live in one place: the UI kit palette
 * vendor/m3-ui/src/palettes/wabp-console.css, which maps the --m-* variables of styles.css to the kit's roles.
 * Light or dark follows <html data-theme>, set before first paint by index.html and then by the kit's SkinProvider
 * (12-14 skins), so no algorithm is pinned here.
 */
export const consoleTheme: ThemeConfig = {};
