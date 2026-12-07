import { setTimeout as pause } from 'node:timers/promises';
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

/** How long a reload may take to replace the document, and how often to look. */
export const documentTiming = { settleMs: 2_000, readMs: 20_000, pollMs: 500 };

/**
 * The current document's `performance.timeOrigin`, or null when none could be read within `readMs`.
 * A read fails while WhatsApp replaces the document ("Execution context was destroyed"), so it waits
 * for the next document rather than taking the failure for the old one.
 */
async function documentOrigin(page: Page, signal: AbortSignal, timing: typeof documentTiming): Promise<number | null> {
  const deadline = Date.now() + timing.readMs;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await page.evaluate(() => performance.timeOrigin);
    } catch {
      if (Date.now() >= deadline) return null;
      await pause(timing.pollMs, undefined, { signal });
    }
  }
}

/**
 * Opens `url` in a new renderer process. A renderer keeps the memory of every WhatsApp Web document it replaced
 * (12-07: 200–280 MB more on each reload, until the journey's renderer reached 1.8 GB and was killed at the
 * viewer's 2 GiB limit in its third language). Leaving for about:blank first ends that renderer, and the next
 * document starts in a new one.
 */
export async function openInNewRenderer(page: Page, url: string): Promise<void> {
  await page.goto('about:blank', { timeout: 30_000 });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
}

/**
 * Restart a native journey only when WhatsApp replaced its document while running it. A failed control in the
 * same document remains a regression. WhatsApp can reload more than once after a language change (12-06, ar_AR:
 * twice within a few seconds), and a reload may still be starting when a step fails, so the document gets a
 * moment to settle before it is compared.
 */
export async function checkLocalizedDocument(page: Page, url: string, signal: AbortSignal, run: () => Promise<void>,
  timing = documentTiming): Promise<void> {
  await openInNewRenderer(page, url);
  for (let attempt = 0; ; attempt++) {
    const started = await documentOrigin(page, signal, timing);
    try {
      await run();
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= 3) throw error;
      if (timing.settleMs) await pause(timing.settleMs, undefined, { signal });
      const current = await documentOrigin(page, signal, timing);
      if (current === null || current === started) throw error;
      // The replacement home document already contains the localized chat list.
      // A deep link must be reopened to guarantee the same self-chat. So must a
      // journey that stopped inside a chat: the compact layout hides the chat list
      // there, and the search text would be typed into the message box.
      if (new URL(url).pathname === '/send' || await page.$('#main').catch(() => null)) await openInNewRenderer(page, url);
    }
  }
}
