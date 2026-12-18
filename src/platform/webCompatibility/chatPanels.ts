import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { ElementHandle, Page } from 'puppeteer';
import { runtimeBrowsers } from '../operatorConsole/whatsappWebRuntime';
import { atCompactSizes, checkControl, control, fits, steadyClick, waitForDismissal } from './panelControls';
import { saveViewerEvidence, watchPageSignals } from './viewerEvidence';
import { checkBusinessAttachments, checkBusinessContactInfo } from './businessTools';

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

const chatTitle = '#main header [data-testid="conversation-info-header-chat-title"]';

/**
 * Open the fixture chat again if it closed. At compact sizes an Escape that reaches no menu closes the chat itself
 * (12-06, Test Bot 1: the next size then found no conversation). The search that opened the chat still lists its row.
 */
export async function reopenChat(page: Page, title: string): Promise<void> {
  if (await page.$eval(chatTitle, (node, title) => node.textContent === title, title).catch(() => false)) return;
  const row = await page.evaluate(name =>
    '#pane-side [data-testid="cell-frame-container"] [data-testid="cell-frame-title"] [title="' + CSS.escape(name) + '"]', title);
  await page.locator(row).click();
  await page.waitForFunction((selector, title) => document.querySelector(selector)?.textContent === title, {}, chatTitle, title);
}

export async function messageMenu(page: Page): Promise<void> {
  const menu = '[role="menu"]:has([role="menuitem"])';
  const title = await page.$eval(chatTitle, node => node.textContent ?? '');
  await atCompactSizes(page, async () => {
    await reopenChat(page, title);
    // Use the fixture image when mounted. WhatsApp virtualizes older messages,
    // so a recent bubble also exercises the native menu in a busy fixture chat.
    const message = await page.waitForFunction(() => {
      const bubbles = Array.from(document.querySelectorAll('#main [data-testid="msg-container"]'));
      return bubbles.reverse().find(n => n.querySelector('[data-testid="image-thumb"]')) ?? bubbles[0] ?? false;
    });
    const bubble = message.asElement() as ElementHandle<Element>;
    let row: string | null;
    try {
      await bubble.scrollIntoView();
      row = await bubble.evaluate(n => n.closest('[data-testid^="conv-msg-"]')?.getAttribute('data-testid') ?? null);
    } finally { await bubble.dispose(); }
    // Once the bubble holds still, and only if the click reaches it (12-07: one right-click landed on something
    // over the bubble and no menu opened).
    if (!row || !/^conv-msg-[\w-]+$/.test(row)) throw new Error('Message row unavailable');
    await steadyClick(page, { selector: '#main [data-testid="' + row + '"] [data-testid="msg-container"]', button: 'right', visiblePart: true });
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
      // Only an open menu may receive Escape: without one, WhatsApp closes the chat.
      if (await page.$(menu)) await page.keyboard.press('Escape');
    } finally { await Promise.all(actions.map(action => action.dispose())); }
    if (!await page.waitForSelector(menu, { hidden: true, timeout: 1000 }).then(() => true, () => false)) {
      // WhatsApp can leave its click-away backdrop mounted after dismissing
      // the reaction strip with Escape. Tap its plain margin, away from actions.
      const point = await page.evaluate(() => {
        // Prefer the strip the compact layout keeps free below a tall menu.
        for (const y of [innerHeight - 4, 4, 70]) for (const x of [3, innerWidth - 3, innerWidth / 2]) {
          const hit = document.elementFromPoint(x, y);
          // An ancestor of the menu is part of its popover, not the backdrop.
          if (hit && !hit.querySelector('[role=menu]') && !hit.closest('[role=menu], button, a, [role=button], [contenteditable=true]')) return { x, y };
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

/** WhatsApp Web closes its expressions panel about half a second after any window resize. */
const RESIZE_SETTLE_MS = 1_000;

async function stickers(page: Page): Promise<void> {
  const panel = '[data-testid="expressions-panel"]';
  const tab = panel + ' [data-testid="expressions-btn-sticker"]';
  // Open the panel at each size. Resizing it while open races WhatsApp's own dismissal.
  await atCompactSizes(page, async () => {
    await pause(RESIZE_SETTLE_MS);
    await checkControl(page, '#main footer button', true, 'wds-ic-sticker-smiley');
    await checkControl(page, tab, true);
    await fits(page, panel);
    await checkControl(page, tab + '[aria-selected="true"]');
    await checkControl(page, panel + ' [data-testid="sticker-store"]');
    // Without an open panel, Escape can close the chat instead.
    if (!await page.$(panel)) throw new Error('Sticker panel closed before it was dismissed');
    await page.keyboard.press('Escape');
    await waitForDismissal(page, panel);
  });
}

/**
 * WhatsApp can miss an Escape while the editor settles after a size change (12-18, ar_AR: the editor stayed open and
 * no confirmation appeared for 30 s). Escape also closes an open confirmation, so it is pressed again only after a
 * wait that found neither the confirmation nor the closed editor.
 */
export async function discardAttachmentPreview(page: Page, editor: string, locale: FixtureLocale, retryMs = 8_000): Promise<void> {
  for (let presses = 1; ; presses++) {
    await page.keyboard.press('Escape');
    try { return await confirmDiscard(page, editor, locale, presses < 3 ? { timeout: retryMs } : {}); }
    catch (error) { if (presses >= 3 || !(error instanceof DiscardNotOffered)) throw error; }
  }
}

class DiscardNotOffered extends Error {}

async function confirmDiscard(page: Page, editor: string, locale: FixtureLocale, options: { timeout?: number }): Promise<void> {
  const outcome = await page.waitForFunction((selector, discard) => {
    if (!document.querySelector(selector)?.getClientRects().length) return true;
    const buttonSelector = 'button, [role="button"]';
    const labels = Array.from(document.querySelectorAll<HTMLElement>(buttonSelector + ', span, div'))
      .filter(node => (node.innerText ?? node.textContent ?? '').trim() === discard && node.getClientRects().length > 0);
    // The confirmation may be a custom popup without dialog semantics. Match its visible action
    // exactly, including when a span supplies the caption for a custom button.
    const controls = new Set(labels.flatMap(node => {
      const control = node.closest(buttonSelector) ?? node;
      if (control.matches(':disabled, [aria-disabled="true"]')) return [];
      if (control === node && !node.matches(buttonSelector) &&
          (node.children.length > 0 || getComputedStyle(node).cursor !== 'pointer')) return [];
      const rect = control.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return hit && control.contains(hit) ? [control] : [];
    }));
    return controls.size === 1 ? controls.values().next().value : false;
  }, options, editor, locale.discard).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new DiscardNotOffered('Escape neither closed the attachment editor nor offered to discard it', { cause: error });
    }
    throw error;
  });
  const control = outcome.asElement() as ElementHandle<Element> | null;
  try { await control?.click(); }
  finally { await outcome.dispose(); }
  await waitForDismissal(page, editor);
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
      await saveViewerEvidence(page, 'attachment', { signals: [...watch.signals] }).catch(() => undefined);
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
    await discardAttachmentPreview(page, editor, locale);
  } finally {
    watch.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function checkChatPanels(page: Page, locale: FixtureLocale, stage: (s: string) => void, business = false): Promise<void> {
  stage('message context menu'); await messageMenu(page);
  stage('conversation search'); await conversationSearch(page);
  stage('poll composer'); await poll(page);
  if (business) { stage('Business attachments'); await checkBusinessAttachments(page); }
  stage('sticker picker'); await stickers(page);
  stage('attachment preview'); await attachmentPreview(page, locale, stage);
}

export async function checkContactInfo(page: Page, business = false): Promise<void> {
  await checkControl(page, '#main header [data-testid="conversation-info-header-button"]', true);
  const drawer = '[data-testid="chat-info-drawer"]:has([data-testid="contact-info-header"])';
  await atCompactSizes(page, async () => {
    await fits(page, drawer);
    await checkControl(page, drawer + ' header button');
    const starred = drawer + ' [data-testid="block-starred-messages"]';
    await page.$eval(starred, n => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await checkControl(page, starred);
    if (business) await checkBusinessContactInfo(page, drawer);
  });
  await checkControl(page, drawer + ' header button', true);
  await waitForDismissal(page, drawer);
}
