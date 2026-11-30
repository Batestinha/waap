import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ConsoleMessage, ElementHandle, HTTPRequest, Page } from 'puppeteer';
import { runtimeBrowsers } from '../operatorConsole/whatsappWebRuntime';
import { atCompactSizes, checkControl, control, fits, waitForDismissal } from './panelControls';

export const fixtureLocales = [
  { language: 'en', locale: 'en_GB', all: 'All', discard: 'Discard' },
  { language: 'pt', locale: 'pt_PT', all: 'Tudo', discard: 'Descartar' },
  { language: 'es', locale: 'es_ES', all: 'Todos', discard: 'Descartar' },
  { language: 'ar', locale: 'ar_AR', all: 'الكل', discard: 'تجاهل' }
] as const;
export type FixtureLocale = (typeof fixtureLocales)[number];

export function viewerUrl(locale: FixtureLocale, phone?: string): string {
  const url = new URL(phone ? '/send' : '/', 'https://web.whatsapp.com');
  if (phone) url.searchParams.set('phone', phone);
  url.searchParams.set('locale', locale.locale);
  url.searchParams.set('lang', locale.language);
  return url.href;
}

// Verify a translated WhatsApp control as well as the document language. A
// localized HTML shell can still load an English application from the worker.
export async function checkLanguage(page: Page, locale: FixtureLocale): Promise<void> {
  await page.waitForFunction(({ language, all }) =>
    document.documentElement.lang.split('-')[0] === language &&
    document.documentElement.dir === (language === 'ar' ? 'rtl' : 'ltr') &&
    Array.from(document.querySelectorAll('#side [data-testid="chat_list_filters_row"] [data-testid="filter-button"]')).some(n => n.textContent?.trim() === all),
  {}, locale);
}

async function messageMenu(page: Page): Promise<void> {
  const menu = '[role="menu"]:has([role="menuitem"])';
  await atCompactSizes(page, async () => {
    // Use the fixture image when mounted. WhatsApp virtualizes older messages,
    // so a recent bubble also exercises the native menu in a busy fixture chat.
    const message = await page.waitForFunction(() => {
      const bubbles = Array.from(document.querySelectorAll('#main [data-testid="msg-container"]'));
      return bubbles.reverse().find(n => n.querySelector('[data-testid="image-thumb"]')) ?? bubbles[0] ?? false;
    });
    const bubble = message.asElement() as ElementHandle<Element>;
    try {
      await bubble.scrollIntoView();
      await bubble.click({ button: 'right' });
    } finally { await bubble.dispose(); }
    await fits(page, menu);
    await checkControl(page, menu + ' [role="menuitem"]');
    const actions = await page.$$(menu + ' [role="menuitem"]');
    try {
      const last = actions.at(-1)!;
      await last.evaluate(n => n.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
      await page.waitForFunction(n => {
        const r = n.getBoundingClientRect();
        return n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }, {}, last);
      await last.focus();
      await page.keyboard.press('Escape');
    } finally { await Promise.all(actions.map(action => action.dispose())); }
    if (!await page.waitForSelector(menu, { hidden: true, timeout: 1000 }).then(() => true, () => false)) {
      // WhatsApp can leave its click-away backdrop mounted after dismissing
      // the reaction strip with Escape. Tap its plain margin, away from actions.
      const point = await page.evaluate(() => {
        for (const y of [4, 70, innerHeight - 4]) for (const x of [3, innerWidth - 3, innerWidth / 2]) {
          const hit = document.elementFromPoint(x, y);
          if (hit && !hit.closest('[role=menu], button, a, [role=button], [contenteditable=true]')) return { x, y };
        }
        return null;
      });
      if (!point) throw new Error('Message menu backdrop unavailable');
      await page.mouse.click(point.x, point.y);
    }
    await waitForDismissal(page, menu);
  });
}

async function conversationSearch(page: Page): Promise<void> {
  await checkControl(page, '#main header button', true, 'ic-search');
  const drawer = '[data-wabp-part="drawer"]:has(header):has(input[role="textbox"])';
  const field = drawer + ' input[role="textbox"]';
  await atCompactSizes(page, async () => {
    await fits(page, drawer);
    await checkControl(page, field);
    await checkControl(page, drawer + ' header button', false, 'ic-close');
  });
  await page.locator(field).fill('wabp-panel-fixture');
  await page.locator(field).fill('');
  await checkControl(page, drawer + ' header button', true, 'ic-close');
  await waitForDismissal(page, drawer);
}

async function openAttachment(page: Page): Promise<void> {
  await checkControl(page, '#main footer button', true, 'ic-attach-file');
}

async function poll(page: Page): Promise<void> {
  await openAttachment(page);
  await checkControl(page, '[role="menuitem"]', true, 'wds-ic-poll');
  const modal = '[data-testid="poll-creation-modal"]';
  const question = '[data-testid="poll-question-input"]';
  await atCompactSizes(page, async () => {
    await fits(page, modal);
    for (const selector of [question, '[data-testid="poll-option-input-0"]', '[role="switch"]']) {
      const item = await page.waitForSelector(modal + ' ' + selector);
      if (!item) throw new Error('Poll control missing');
      await item.evaluate(n => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await item.dispose();
      await checkControl(page, modal + ' ' + selector);
    }
  });
  await checkControl(page, modal + ' button', true, 'ic-close');
  await waitForDismissal(page, modal);
}

async function stickers(page: Page): Promise<void> {
  await checkControl(page, '#main footer button', true, 'wds-ic-sticker-smiley');
  const panel = '[data-testid="expressions-panel"]';
  const tab = panel + ' [data-testid="expressions-btn-sticker"]';
  await checkControl(page, tab, true);
  await atCompactSizes(page, async () => {
    await fits(page, panel);
    await checkControl(page, tab + '[aria-selected="true"]');
    await checkControl(page, panel + ' [data-testid="sticker-store"]');
  });
  await page.keyboard.press('Escape');
  await waitForDismissal(page, panel);
}

/** A screenshot of a failed attachment preview, kept in the console's HOME volume (latest 10). */
async function saveAttachmentEvidence(page: Page, signals: string[]): Promise<void> {
  const dir = path.join(process.env.HOME || tmpdir(), 'compat-evidence');
  await mkdir(dir, { recursive: true });
  const name = 'attachment-' + new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(dir, name + '.json'), JSON.stringify({ url: page.url().split('?')[0], signals }, null, 2));
  await page.screenshot({ path: path.join(dir, name + '.png') });
  const kept = (await readdir(dir)).filter(entry => entry.startsWith('attachment-')).sort();
  for (const old of kept.slice(0, -20)) await rm(path.join(dir, old), { force: true });
}

/** Console errors, page errors and failed requests while the attachment preview opens (no query strings). */
function watchPageSignals(page: Page): { signals: string[]; stop: () => void } {
  const signals: string[] = [];
  const note = (kind: string, text: string) => {
    signals.push(kind + ': ' + text.replace(/\s+/g, ' ').trim().slice(0, 200));
    if (signals.length > 40) signals.shift();
  };
  const withoutQuery = (url: string) => { try { const parsed = new URL(url); return parsed.origin + parsed.pathname.slice(0, 100); } catch { return url.split('?')[0]!.slice(0, 120); } };
  const onConsole = (message: ConsoleMessage) => { if (message.type() === 'error' || message.type() === 'warn') note('console.' + message.type(), message.text()); };
  const onPageError = (error: unknown) => note('pageerror', error instanceof Error ? error.message : String(error));
  const onRequestFailed = (request: HTTPRequest) => note('requestfailed', withoutQuery(request.url()) + ' ' + (request.failure()?.errorText ?? ''));
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onRequestFailed);
  return { signals, stop: () => { page.off('console', onConsole); page.off('pageerror', onPageError); page.off('requestfailed', onRequestFailed); } };
}

/** The preview decodes a 32×24 PNG; under host load the remote viewer can need longer than the page's 15 s default. */
const ATTACHMENT_DECODE_TIMEOUT_MS = 30_000;

async function attachmentPreview(page: Page, locale: FixtureLocale, stage: (name: string) => void): Promise<void> {
  // A remote Chromium file chooser resolves paths in its own container.
  const files = runtimeBrowsers.get(page.browser())?.files ?? tmpdir();
  const dir = await mkdtemp(path.join(files, 'wabp-preview-'));
  const watch = watchPageSignals(page);
  try {
    const file = path.join(dir, 'fixture.png');
    await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJElEQVR4nGOQi1pKU8QwasGoBaMWjFowasGoBaMWjFowNCwAAOvKVy5LtIxwAAAAAElFTkSuQmCC', 'base64'));
    stage('attachment file chooser');
    await openAttachment(page);
    const photos = await control(page, '[role="menuitem"]', 'ic-filter-filled');
    try {
      const [chooser] = await Promise.all([page.waitForFileChooser(), photos.click()]);
      await chooser.accept([file]);
    } finally { await photos.dispose(); }
    const editor = '[data-testid="drawer-middle"]:has([data-testid="media-editor-canvas"])';
    const canvas = editor + ' [data-testid="media-editor-canvas"]';
    stage('attachment image decoding');
    try {
      await page.waitForFunction(selector => {
        const img = document.querySelector(selector + ' img') as HTMLImageElement | null;
        return img?.complete && img.naturalWidth > 0;
      }, { timeout: ATTACHMENT_DECODE_TIMEOUT_MS }, canvas);
    } catch (error) {
      // The report keeps only the stage, so name what the editor held when the preview did not decode.
      stage('attachment image decoding · ' + await page.evaluate((editorSelector, canvasSelector) => {
        const img = document.querySelector(canvasSelector + ' img') as HTMLImageElement | null;
        const notices = Array.from(document.querySelectorAll('[role="dialog"], [role="alert"], [data-animate-modal-popup]'))
          .map(node => (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean);
        return [
          'editor ' + (document.querySelector(editorSelector) ? 'open' : 'missing'),
          'canvas ' + (document.querySelector(canvasSelector) ? 'present' : 'missing'),
          'img ' + (img ? (img.complete ? 'complete' : 'loading') + ' ' + img.naturalWidth + 'x' + img.naturalHeight : 'none'),
          'canvas elements ' + document.querySelectorAll(canvasSelector + ' canvas').length,
          ...(notices.length ? ['notices: ' + notices.join(' | ')] : [])
        ].join(', ');
      }, editor, canvas).catch(() => 'editor state unreadable')
        + (watch.signals.length ? ' · last page signals: ' + watch.signals.slice(-3).join(' ; ') : ' · no page errors or failed requests'));
      await saveAttachmentEvidence(page, [...watch.signals]).catch(() => undefined);
      throw error;
    }
    await atCompactSizes(page, async () => {
      stage('attachment preview controls');
      await fits(page, editor);
      await checkControl(page, canvas + ' img');
      await checkControl(page, editor + ' [data-testid="media-caption-input-container"][contenteditable=true]');
      await checkControl(page, editor + ' button,' + editor + ' [role=button]', false, 'ic-send-filled');
    });
    stage('attachment discard');
    await page.keyboard.press('Escape');
    // WhatsApp can replace the confirmation button during its opening animation.
    // Resolve its exact accessible name at click time, scoped to the discard sheet.
    await page.locator('[role="dialog"] ::-p-aria([name="' + locale.discard + '"][role="button"])').click();
    await waitForDismissal(page, editor);
  } finally {
    watch.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function checkChatPanels(page: Page, locale: FixtureLocale, stage: (s: string) => void): Promise<void> {
  stage('message context menu'); await messageMenu(page);
  stage('conversation search'); await conversationSearch(page);
  stage('poll composer'); await poll(page);
  stage('sticker picker'); await stickers(page);
  stage('attachment preview'); await attachmentPreview(page, locale, stage);
}

export async function checkContactInfo(page: Page): Promise<void> {
  await checkControl(page, '#main header [data-testid="conversation-info-header-button"]', true);
  const drawer = '[data-testid="chat-info-drawer"]:has([data-testid="contact-info-header"])';
  await atCompactSizes(page, async () => {
    await fits(page, drawer);
    await checkControl(page, drawer + ' header button');
    const starred = drawer + ' [data-testid="block-starred-messages"]';
    await page.$eval(starred, n => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await checkControl(page, starred);
  });
  await checkControl(page, drawer + ' header button', true);
  await waitForDismissal(page, drawer);
}
