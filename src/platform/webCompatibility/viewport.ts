import { setTimeout as pause } from 'node:timers/promises';
import type { Browser, Dialog, Page } from 'puppeteer';
import { getPrivateProbeHealthReport, installedWhatsappWebJsVersion } from '../transport/privateProbes';
import { WhatsAppWebCompactAdapter, type CompactLayoutHealth } from '../operatorConsole/whatsappWebCompact';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import type { TransportPrivateProbeHealthReport } from '../transport/transportTypes';
import { readWhatsAppWebVersion } from '../transport/whatsappWebVersion';
import { buildSchema } from './report';
import { checkGroupInfo, checkOpenChatFits } from './groupInfo';
import { checkChatPanels, checkContactInfo, checkLanguage, fixtureLocales, viewerUrl } from './chatPanels';
import { navigationTimeoutDetail, saveViewerEvidence, watchPageSignals } from './viewerEvidence';
import { linkCodeIssue } from '../operatorConsole/whatsappWebLinkCode';
import { checkLocalizedDocument, localizedNavigation } from './viewerLanguage';
import { checkBusinessTools, readWhatsAppApp, type WhatsAppApp } from './businessTools';
import { closeWhatsNew } from './panelControls';

/** Above the journey's longest single wait (60 s), or the protocol ends a wait before its own timeout does. */
export const viewportProtocolTimeoutMs = 75_000;

export interface ViewportResult {
  build: string | null;
  status: 'passed' | 'failed' | 'unavailable' | 'busy';
  detail: string;
  languages?: string[];
  probeReport?: TransportPrivateProbeHealthReport;
  /** Why the viewer's probe results were not counted, when it ran different probe code than the console. */
  probeNote?: string;
  /** What WhatsApp Web lacks for linking a workspace with a code (the primary device's workspace links), when it lacks something. */
  linkCodeIssue?: string | undefined;
  /** The app the account is registered in; a WhatsApp Business account also runs the Business tools journey. */
  app?: WhatsAppApp | undefined;
  /** How many of WhatsApp's answers were 429 during the journey: WhatsApp rate-limited the account's Web session. */
  rateLimited?: number | undefined;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300);

// The console viewer is a separate signed-in Web client. Give its test tab the
// same helpers the installed whatsapp-web.js Client loads after authentication.
async function readViewerProbes(page: Page) {
  // whatsapp-web.js Client.getState() (1.34.8), without the Client: the viewer engine bundles
  // only the injected helpers.
  const state = await page.evaluate(() => (globalThis as unknown as { require: (name: string) => { Socket?: { state?: unknown } } })
    .require('WAWebSocketModel').Socket?.state ?? null);
  if (state !== 'CONNECTED') return;
  if (!await page.evaluate(() => Boolean((globalThis as { WWebJS?: unknown }).WWebJS))) {
    const { LoadUtils }: { LoadUtils: () => void } = require('whatsapp-web.js/src/util/Injected/Utils');
    await page.evaluate(LoadUtils);
  }
  return getPrivateProbeHealthReport({ page, sessionReadyState: 'ready', whatsappWebJsVersion: installedWhatsappWebJsVersion() });
}

/**
 * The account's app: what its Web client reports, else whether the navigation rail offers Business Tools (only
 * WhatsApp Business has it), so a renamed upstream module cannot quietly turn the Business checks off.
 */
async function whatsAppApp(page: Page): Promise<WhatsAppApp> {
  const reported = await readWhatsAppApp(page);
  if (reported) return reported;
  const tools = await page.evaluate(() => Array.from(document.querySelectorAll('[data-wabp-part="nav"] button'))
    .some(n => ['ic-store', 'ic-store-filled'].includes(n.querySelector('svg title')?.textContent ?? ''))).catch(() => false);
  return tools ? 'business' : 'personal';
}

export async function checkLinkedViewport(input: {
  browser: Browser; phone: string; matchesAccount: (page: Page) => Promise<boolean>; signal: AbortSignal; checkIdleProbes?: boolean;
  groupName?: string | undefined;
}): Promise<ViewportResult> {
  const page = (await input.browser.pages())[0] ?? await input.browser.newPage();
  // Page errors and failed requests for the whole journey, saved with the screenshot if a step fails.
  const watch = watchPageSignals(page);
  // The native editor can retain a beforeunload guard after its discard sheet
  // closes. The fixture owns this tab and explicitly navigates between locales.
  const leaveDraft = (dialog: Dialog) => {
    void (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
  };
  let build: string | null = null;
  let stage = 'compact layout initialization';
  let matched = false;
  let probes: ViewportResult['probeReport'];
  let linkCode: string | null = null;
  let app: WhatsAppApp | null = null;
  const languages: string[] = [];
  const result = (status: ViewportResult['status'], detail: string): ViewportResult =>
    ({ build, status, detail, languages, ...(probes ? { probeReport: probes } : {}), ...(linkCode ? { linkCodeIssue: linkCode.slice(0, 300) } : {}),
      ...(app ? { app } : {}), ...(watch.rateLimits ? { rateLimited: watch.rateLimits } : {}) });
  let health: CompactLayoutHealth | undefined;
  let adapter: WhatsAppWebCompactAdapter | undefined;
  let navigation: Awaited<ReturnType<typeof localizedNavigation>> | undefined;
  const verifyIdentity = async (timeout: number): Promise<boolean> => {
    const deadline = Date.now() + timeout;
    do {
      input.signal.throwIfAborted();
      if (await input.matchesAccount(page)) return true;
      await pause(500, undefined, { signal: input.signal });
    } while (Date.now() < deadline);
    return false;
  };
  try {
    // The viewer runs at a 2-CPU cap; on 11-30 it was throttled for ~27 s across both fixtures' journeys, and
    // waits at the 15 s default failed at different stages (attachment decoding, sticker picker).
    page.setDefaultTimeout(30_000);
    const agent = await input.browser.userAgent();
    await page.setUserAgent(agent.replace('HeadlessChrome/', 'Chrome/'));
    await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
    adapter = await WhatsAppWebCompactAdapter.install(page, value => { health = value; });
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    matched = await verifyIdentity(45_000);
    if (!matched) return result('unavailable', 'Open WhatsApp Web for the test account and verify its linked identity.');
    stage = 'mobile chat list';
    const ready = await page.waitForFunction(() => {
      const side = document.querySelector('[data-wabp-part="side"]')?.getBoundingClientRect();
      return document.documentElement.dataset.wabpCompact === 'ready' && side && Math.abs(side.width - innerWidth) <= 2;
    }, { timeout: 60_000 }).then(() => true, () => false);
    // Identity can be restored before the Web bundle or the user's chat list has loaded.
    const version = buildSchema.safeParse(await readWhatsAppWebVersion(page).catch(() => null));
    build = version.success ? version.data : null;
    if (input.checkIdleProbes) probes = await readViewerProbes(page).catch(() => undefined);
    // Checked, never called: the link a primary device makes for a logged-out workspace depends on it.
    linkCode = await linkCodeIssue(page).catch(() => null);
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
    app = await whatsAppApp(page);
    if (input.groupName) {
      page.on('dialog', leaveDraft);
      navigation = await localizedNavigation(page);
    }
    for (const locale of input.groupName ? fixtureLocales : [undefined]) {
      const setStage = (name: string) => { stage = locale ? locale.locale + ' · ' + name : name; };
      input.signal.throwIfAborted();
      await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
      if (locale && input.groupName) {
        setStage('localized chat list');
        navigation!.select(locale);
        const group = input.groupName;
        await checkLocalizedDocument(page, viewerUrl(locale), input.signal, async () => {
          setStage('localized chat list');
          await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
          await checkLanguage(page, locale);
          if (!await verifyIdentity(15_000)) throw new Error(stage);
          if (app === 'business') {
            await closeWhatsNew(page);
            await checkBusinessTools(page, adapter!, setStage);
            await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
          }
          await checkGroupInfo(page, group, setStage);
          await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
          await checkChatPanels(page, locale, setStage, app === 'business');
          await checkLanguage(page, locale);
        });
      }
      setStage('self-chat composer');
      const url = locale ? viewerUrl(locale, input.phone) : 'https://web.whatsapp.com/send?phone=' + input.phone;
      const checkSelfChat = async () => {
        for (const size of [{ width: 390, height: 740 }, { width: 1280, height: 720 }]) {
          setStage('self-chat composer at ' + size.width + ' × ' + size.height);
          await page.setViewport(browserViewportForDisplay(size));
          await page.waitForFunction(() => {
            const main = document.querySelector('#main')?.getBoundingClientRect();
            const composer = document.querySelector('#main footer [contenteditable="true"]')?.getBoundingClientRect();
            const side = document.querySelector('#side')?.getBoundingClientRect();
            if (!main || !composer || !side || !composer.height || !composer.width) return false;
            const panelsFit = innerWidth <= 760 ? Math.abs(main.width - innerWidth) <= 2 :
              side.width > 0 && main.width > 0 && (main.left >= side.right - 2 || side.left >= main.right - 2);
            return panelsFit && composer.top >= 0 && composer.bottom <= innerHeight + 2 &&
              composer.left >= 0 && composer.right <= innerWidth + 2;
          });
        }
        await checkOpenChatFits(page, 'self chat', setStage);
        if (locale) {
          setStage('contact information');
          if (!await verifyIdentity(15_000)) throw new Error(stage);
          await page.setViewport(browserViewportForDisplay({ width: 390, height: 740 }));
          await checkContactInfo(page, app === 'business');
          await checkLanguage(page, locale);
        }
      };
      if (locale) {
        await checkLocalizedDocument(page, url, input.signal, checkSelfChat);
        languages.push(locale.locale);
      } else {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await checkSelfChat();
      }
    }
    return result('passed', '');
  } catch (error) {
    input.signal.throwIfAborted();
    if (matched) {
      // The report keeps only the step name; keep what the page showed when that step failed.
      await saveViewerEvidence(page, 'stage', {
        stage,
        error: errorText(error),
        ...(error instanceof Error && error.cause ? { cause: errorText(error.cause) } : {}),
        signals: [...watch.signals]
      }).catch(() => undefined);
    }
    const timeout = navigationTimeoutDetail(stage, errorText(error));
    if (timeout) return result('unavailable', timeout);
    return result(matched ? 'failed' : 'unavailable', matched ? stage : 'The linked test browser could not be opened or verified.');
  } finally {
    watch.stop();
    if (input.groupName) page.off('dialog', leaveDraft);
    await navigation?.close();
    adapter?.close();
  }
}
