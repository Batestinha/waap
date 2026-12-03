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

/** Restart a native journey only when WhatsApp replaced its document while
 * running it. A failed control in the same document remains a regression. */
export async function checkLocalizedDocument(page: Page, url: string, signal: AbortSignal, run: () => Promise<void>): Promise<void> {
  const origin = () => page.evaluate(() => performance.timeOrigin);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  for (let attempt = 0; ; attempt++) {
    const started = await origin();
    try {
      await run();
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= 2 || await origin().catch(() => started) === started) throw error;
      // The replacement home document already contains the localized chat list.
      // A deep link must be reopened to guarantee the same self-chat. So must a
      // journey that stopped inside a chat: the compact layout hides the chat list
      // there, and the search text would be typed into the message box.
      if (new URL(url).pathname === '/send' || await page.$('#main').catch(() => null)) {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      }
    }
  }
}
