import { setTimeout as pause } from 'node:timers/promises';
import type { Browser, Page } from 'puppeteer';
import { Client } from 'whatsapp-web.js';
import { executePrivateProbe, getPrivateProbeHealthReport, installedWhatsappWebJsVersion } from '../transport/privateProbes';
import { WhatsAppWebCompactAdapter, type CompactLayoutHealth } from '../operatorConsole/whatsappWebCompact';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import type { TransportPrivateProbeHealthReport } from '../transport/transportTypes';
import { buildSchema } from './report';
import { checkGroupInfo } from './groupInfo';

export interface ViewportResult {
  build: string | null;
  status: 'passed' | 'failed' | 'unavailable' | 'busy';
  detail: string;
  probeReport?: TransportPrivateProbeHealthReport;
}

// The console viewer is a separate signed-in Web client. Give its test tab the
// same helpers the installed whatsapp-web.js Client loads after authentication.
async function readViewerProbes(page: Page) {
  if (await Client.prototype.getState.call({ pupPage: page }) !== 'CONNECTED') return;
  if (!await page.evaluate(() => Boolean((globalThis as { WWebJS?: unknown }).WWebJS))) {
    const { LoadUtils }: { LoadUtils: () => void } = require('whatsapp-web.js/src/util/Injected/Utils');
    await page.evaluate(LoadUtils);
  }
  return getPrivateProbeHealthReport({ page, sessionReadyState: 'ready', whatsappWebJsVersion: installedWhatsappWebJsVersion() });
}

export async function checkLinkedViewport(input: {
  browser: Browser; phone: string; matchesAccount: (page: Page) => Promise<boolean>; signal: AbortSignal; checkIdleProbes?: boolean;
  groupName?: string | undefined;
}): Promise<ViewportResult> {
  const page = (await input.browser.pages())[0] ?? await input.browser.newPage();
  let build: string | null = null;
  let stage = 'compact layout initialization';
  let matched = false;
  let probes: ViewportResult['probeReport'];
  const result = (status: ViewportResult['status'], detail: string): ViewportResult =>
    ({ build, status, detail, ...(probes ? { probeReport: probes } : {}) });
  let health: CompactLayoutHealth | undefined;
  let adapter: WhatsAppWebCompactAdapter | undefined;
  try {
    page.setDefaultTimeout(15_000);
    const agent = await input.browser.userAgent();
    await page.setUserAgent(agent.replace('HeadlessChrome/', 'Chrome/'));
    await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
    adapter = await WhatsAppWebCompactAdapter.install(page, value => { health = value; });
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const deadline = Date.now() + 45_000;
    while (!matched && Date.now() < deadline) {
      input.signal.throwIfAborted();
      matched = await input.matchesAccount(page);
      if (!matched) await pause(1000, undefined, { signal: input.signal });
    }
    if (!matched) return result('unavailable', 'Open WhatsApp Web for the test account and verify its linked identity.');
    stage = 'phone chat list';
    const ready = await page.waitForFunction(() => {
      const side = document.querySelector('[data-wabp-part="side"]')?.getBoundingClientRect();
      return document.documentElement.dataset.wabpCompact === 'ready' && side && Math.abs(side.width - innerWidth) <= 2;
    }, { timeout: 60_000 }).then(() => true, () => false);
    // Identity can be restored before the Web bundle or the user's chat list has loaded.
    const version = buildSchema.safeParse(await executePrivateProbe(page, 'session.webVersion.read').catch(() => null));
    build = version.success ? version.data : null;
    if (input.checkIdleProbes) probes = await readViewerProbes(page).catch(() => undefined);
    if (!ready || health?.state !== 'ready' || !health.navAvailable) {
      const pending = await page.evaluate(() => {
        if (document.querySelector('[data-wabp-login], [data-ref] canvas, [data-testid="qrcode"]')) return 'link';
        if (!document.querySelector('#side, #pane-side, #main') && document.querySelector('progress, [role="progressbar"]')) return 'sync';
        return null;
      });
      if (pending) return result('unavailable', pending === 'sync' ?
        'WhatsApp Web is still loading or syncing the chat list in this viewer.' : 'Relink this account in its WhatsApp Web viewer.');
      throw new Error(stage);
    }
    if (input.groupName) {
      stage = 'opening Group info, checking compact controls, and returning to the fixture group';
      await checkGroupInfo(page, input.groupName);
    }
    // The dedicated account's self-chat exercises the composer without sending or reading messages.
    stage = 'self-chat composer';
    await page.goto('https://web.whatsapp.com/send?phone=' + input.phone, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    for (const size of [{ width: 390, height: 740 }, { width: 1280, height: 720 }]) {
      stage = 'composer and panels at ' + size.width + ' × ' + size.height;
      await page.setViewport(browserViewportForDisplay(size));
      await page.waitForFunction(() => {
        const main = document.querySelector('#main')?.getBoundingClientRect();
        const composer = document.querySelector('#main footer [contenteditable="true"]')?.getBoundingClientRect();
        const side = document.querySelector('#side')?.getBoundingClientRect();
        if (!main || !composer || !side || !composer.height || !composer.width) return false;
        const panelsFit = innerWidth <= 760 ? Math.abs(main.width - innerWidth) <= 2 :
          side.width > 0 && main.left >= side.right - 2 && main.width > 0;
        return panelsFit && composer.top >= 0 && composer.bottom <= innerHeight + 2 &&
          composer.left >= 0 && composer.right <= innerWidth + 2;
      });
    }
    return result('passed', '');
  } catch {
    input.signal.throwIfAborted();
    return result(matched ? 'failed' : 'unavailable', matched ? stage : 'The linked test browser could not be opened or verified.');
  } finally {
    adapter?.close();
  }
}
