import type { Page } from 'puppeteer';
import type { FixtureLocale } from './chatPanels';

/** WhatsApp removes its locale query parameters after startup and can reload the
 * document. Request the same native translation on those navigations as well. */
export async function localizedNavigation(page: Page) {
  const session = await page.createCDPSession();
  let selected: FixtureLocale | undefined;
  session.on('Fetch.requestPaused', event => {
    const url = new URL(event.request.url);
    if (selected && url.origin === 'https://web.whatsapp.com' && ['/', '/send', '/send/'].includes(url.pathname)) {
      url.searchParams.set('locale', selected.locale);
      url.searchParams.set('lang', selected.language);
    }
    void session.send('Fetch.continueRequest', { requestId: event.requestId, url: url.href }).catch(() => undefined);
  });
  try {
    await page.setBypassServiceWorker(true);
    await session.send('Fetch.enable', { patterns: [{ urlPattern: 'https://web.whatsapp.com/*', resourceType: 'Document' }] });
    return { select(locale: FixtureLocale) { selected = locale; }, close: () => session.detach().catch(() => undefined) };
  } catch (error) {
    await session.detach().catch(() => undefined);
    throw error;
  }
}
