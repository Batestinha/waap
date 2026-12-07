import type { Page } from 'puppeteer';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import { atCompactSizes, checkControl, closeWhatsNew, compactSizes, steadyClick } from './panelControls';

/**
 * Click a chat in the search results until it opens, at most three times. The results can still re-lay out as the
 * row is clicked (12-06 ar_AR: the row moved from 279 to 205 px while the list settled), and a click that lands
 * beside it opens nothing. A chat that never opens still fails, after the last click's full wait.
 */
export async function openSearchedChat(page: Page, row: string, opened: (timeout?: number) => Promise<unknown>,
  retryWaitMs = 8_000): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    // A slow chat may have opened just after the previous wait; the compact layout then hides the results.
    if (attempt > 1 && await opened(1).then(() => true, () => false)) return;
    await page.locator(row).click();
    if (attempt === 3) {
      await opened();
      return;
    }
    if (await opened(retryWaitMs).then(() => true, () => false)) return;
  }
}

/**
 * The open chat at the compact sizes: its name shows beside the header's buttons, each button is inside the pane and
 * takes a click there, no message bubble or reply-button label leaves the pane, and a bubble never covers its
 * sender's picture, and a message's hover actions are inside the pane. On 12-07 a WhatsApp Business header left its
 * title 9px at phone width, 336px bubbles (an image, reply buttons) left the pane past both edges, and React and
 * Forward appeared past the pane's edge.
 */
export async function checkOpenChatFits(page: Page, chat: string, setStage?: (name: string) => void): Promise<void> {
  for (const size of compactSizes) {
    setStage?.(chat + ' at ' + size.width + ' × ' + size.height);
    await page.setViewport(browserViewportForDisplay(size));
    await waitWithReason(page, openChatProblem, 'Open chat');
    await checkHoverActions(page);
  }
  await page.setViewport(browserViewportForDisplay(compactSizes[0]));
}

/** Wait until `problem` (page code) finds nothing wrong; on timeout, fail with the problem it names. */
async function waitWithReason(page: Page, problem: (explain: boolean) => string | boolean, label: string): Promise<void> {
  await page.waitForFunction(problem, {}, false).catch(async (error: Error) => {
    const reason = await page.evaluate(problem, true).catch(() => '');
    throw new Error(reason ? label + ': ' + String(reason) : error.message);
  });
}

// Page code: with explain false, whether the open chat fits; with explain true, the first thing that does not, or ''.
// Geometry, test ids and roles only, never text. No named functions inside: tsx wraps a named function, even an
// arrow assigned to a const, in a __name helper the page lacks, so the helpers are taken from array literals.
const openChatProblem = (explain: boolean): string | boolean => {
  const done = ([(problem: string) => explain ? problem : problem === ''] as const)[0];
  const what = ([(el: Element | null | undefined) => !el ? 'nothing' : el.tagName.toLowerCase() +
    (el.getAttribute('data-testid') ? '[' + el.getAttribute('data-testid') + ']' : '') +
    (el.getAttribute('role') ? '{' + el.getAttribute('role') + '}' : '')] as const)[0];
  const box = ([(r: DOMRect) => [r.x, r.y, r.width, r.height].map(Math.round).join(',')] as const)[0];
  const pane = document.querySelector('#main')?.getBoundingClientRect();
  const header = document.querySelector('#main header');
  const title = header?.querySelector('[data-testid="conversation-info-header-chat-title"]');
  if (!pane || !header || !(title instanceof HTMLElement)) return done('no open chat with a header and a name');
  const name = title.getBoundingClientRect();
  const buttons = Array.from(header.querySelectorAll('button, [role="button"]'))
    .filter(el => !el.closest('[data-testid="conversation-info-header"]') && el.getBoundingClientRect().width > 0);
  const boxes: [string, DOMRect][] = [['the name', name],
    ...buttons.map((el, i): [string, DOMRect] => ['header button ' + i + ' ' + what(el), el.getBoundingClientRect()]),
    ...Array.from(document.querySelectorAll('#main [data-testid="msg-container"]'))
      .map((el, i): [string, DOMRect] => ['bubble ' + i, el.getBoundingClientRect()]).filter(([, r]) => r.width > 0)];
  for (const [label, r] of boxes) {
    if (!(r.width > 0 && r.left >= pane.left - 1 && r.right <= pane.right + 1)) return done(label + ' at ' + box(r) + ' leaves the pane ' + box(pane));
  }
  // The whole name or enough of it to read, not covered by the buttons. scrollWidth is rounded: a name drawn
  // 90.59px wide has 91 (the live viewer's dark theme, 12-07), so allow the same pixel as the bounds above.
  if (name.width + 1 < Math.min(96, title.scrollWidth)) return done('the name shows ' + Math.round(name.width) + ' of ' + title.scrollWidth + 'px');
  const nameHit = document.elementFromPoint(name.x + Math.min(name.width / 2, 24), name.y + name.height / 2);
  if (!title.closest('[data-testid="conversation-info-header"]')?.contains(nameHit)) return done('the name is covered by ' + what(nameHit));
  if (!buttons.length) return done('no header buttons');
  for (const [i, el] of buttons.entries()) {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (!el.contains(hit)) return done('header button ' + i + ' ' + what(el) + ' at ' + box(r) + ' is covered by ' + what(hit));
  }
  for (const el of Array.from(document.querySelectorAll('#main [data-testid="msg-container"] button'))) {
    if (Array.from(el.querySelectorAll('svg title')).some(icon => icon.textContent === 'ic-reply') && el.scrollWidth > el.clientWidth + 1) {
      return done('a reply button is clipped: ' + el.scrollWidth + ' of ' + el.clientWidth + 'px');
    }
  }
  for (const el of Array.from(document.querySelectorAll('#main [data-testid="group-chat-profile-picture"]'))) {
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    // Only the pictures in view can be hit; the others scrolled away.
    if (r.width === 0 || y < pane.top || y > pane.bottom) continue;
    const hit = document.elementFromPoint(x, y);
    if (!el.contains(hit) && hit?.closest('[data-testid="msg-container"]')) return done('a sender picture at ' + box(r) + ' is covered by a bubble');
  }
  return done('');
};

/** A message's hover actions (React, Forward) sit beside its bubble: past the edge of a phone-width pane, unless the
 * adapter moves them in (12-07). Hover the newest bubble in view; a chat that shows no such actions is not checked. */
async function checkHoverActions(page: Page): Promise<void> {
  const point = await page.evaluate(() => {
    const top = document.querySelector('#main header')?.getBoundingClientRect().bottom ?? 0;
    const bottom = document.querySelector('#main footer')?.getBoundingClientRect().top ?? innerHeight;
    for (const bubble of Array.from(document.querySelectorAll('#main [data-testid="msg-container"]')).reverse()) {
      const r = bubble.getBoundingClientRect();
      const x = r.x + r.width / 2, y = Math.min(Math.max(r.y + r.height / 2, top + 12), bottom - 12);
      if (r.width > 0 && r.bottom > top + 12 && r.top < bottom - 12 && bubble.contains(document.elementFromPoint(x, y))) return { x, y, top };
    }
    return null;
  });
  if (!point) return;
  await page.mouse.move(point.x, point.y);
  const shown = await page.waitForFunction(() => Array.from(document.querySelectorAll('#main [data-testid="reaction-entry-point"]'))
    .some(el => el.getBoundingClientRect().width > 0), { timeout: 3000 }).then(() => true, () => false);
  if (shown) await waitWithReason(page, hoverProblem, 'Hover actions');
  // Leave the hover, onto the list's leading edge just below the header.
  await page.mouse.move(2, point.top + 2);
}

// Page code, as openChatProblem: each React button shown must be inside the pane, below the header, and take a click.
const hoverProblem = (explain: boolean): string | boolean => {
  const done = ([(problem: string) => explain ? problem : problem === ''] as const)[0];
  const what = ([(el: Element | null | undefined) => !el ? 'nothing' : el.tagName.toLowerCase() +
    (el.getAttribute('data-testid') ? '[' + el.getAttribute('data-testid') + ']' : '') +
    (el.getAttribute('role') ? '{' + el.getAttribute('role') + '}' : '')] as const)[0];
  const pane = document.querySelector('#main')?.getBoundingClientRect();
  const top = document.querySelector('#main header')?.getBoundingClientRect().bottom ?? 0;
  if (!pane) return done('no open chat');
  for (const el of Array.from(document.querySelectorAll('#main [data-testid="reaction-entry-point"]'))) {
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    const at = [r.x, r.y, r.width, r.height].map(Math.round).join(',');
    if (r.left < pane.left - 1 || r.right > pane.right + 1 || r.top < top - 1) {
      return done('React at ' + at + ' is outside the pane below the header (' + Math.round(pane.left) + '-' + Math.round(pane.right) + ', from ' + Math.round(top) + ')');
    }
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (!el.contains(hit)) {
      const style = getComputedStyle(el);
      return done('React at ' + at + ' is covered by ' + what(hit) + ' (visibility ' + style.visibility + ', pointer-events ' + style.pointerEvents + ')');
    }
  }
  return done('');
};

/** Follow the native controls of the configured fixture chat. Record geometry only. */
export async function checkGroupInfo(page: Page, groupName: string, setStage?: (name: string) => void): Promise<void> {
  const title = await page.evaluate(name => '[title="' + CSS.escape(name) + '"]', groupName);
  // Search also lists individual matching messages with the same chat title.
  const row = '#pane-side [data-testid="cell-frame-container"] [data-testid="cell-frame-title"] ' + title;
  setStage?.('chat list search');
  await closeWhatsNew(page);
  if (setStage || !await page.$(row)) {
    const searchBox = '#side input[type="text"], #side [contenteditable="true"][role="textbox"], #side [contenteditable="true"][role="searchbox"]';
    await page.locator(searchBox).fill(groupName);
    await page.waitForSelector(row, { visible: true });
    if (setStage) await atCompactSizes(page, async () => {
      await checkControl(page, searchBox);
      await checkControl(page, row);
    });
  }
  setStage?.('opening the fixture group');
  if (await page.$$eval(row, entries => entries.length) !== 1) throw new Error('Ambiguous compatibility group');
  const waitForGroup = (timeout?: number) => page.waitForFunction(name =>
    document.querySelector('#main header [data-testid="conversation-info-header-chat-title"]')?.textContent === name,
  { ...(timeout ? { timeout } : {}) }, groupName);
  await openSearchedChat(page, row, waitForGroup);
  await checkOpenChatFits(page, 'fixture group', setStage);
  setStage?.('opening Group info');
  await steadyClick(page, { selector: '#main header [data-testid="conversation-info-header-button"]' });
  const drawer = '[data-testid="chat-info-drawer"]';
  await page.waitForSelector(drawer + ' [data-testid="group-info-drawer-body"]', { visible: true });
  setStage?.('Group info media gallery');
  // WhatsApp can defer mounting shared thumbnails until the media section
  // reaches the drawer's scrollport, especially after a localized reload.
  const media = await page.waitForSelector(drawer + ' [data-testid="block-media-links-docs"]', { visible: true });
  if (!media) throw new Error('Group media section unavailable');
  await media.evaluate(n => n.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await media.dispose();
  await page.waitForSelector(drawer + ' [data-testid="media-gallery"]', { visible: true, timeout: 30_000 });
  for (const size of compactSizes) {
    setStage?.('Group info at ' + size.width + ' × ' + size.height);
    await page.setViewport(browserViewportForDisplay(size));
    await page.waitForFunction(selector => {
      const pane = document.querySelector(selector);
      const bounds = pane?.getBoundingClientRect();
      const header = pane?.querySelector('header')?.getBoundingClientRect();
      const close = pane?.querySelector('header button');
      const button = close?.getBoundingClientRect();
      const gallery = pane?.querySelector('[data-testid="media-gallery"]');
      const card = pane?.querySelector('[data-testid="group-info-top-card-subtitle"]')?.parentElement;
      const controls = Array.from(card?.querySelectorAll('button') ?? []).filter(el => el.offsetWidth > 0);
      return bounds && Math.abs(bounds.left) <= 2 && Math.abs(bounds.right - innerWidth) <= 2 &&
        Math.abs(bounds.top) <= 2 && Math.abs(bounds.bottom - innerHeight) <= 2 &&
        header && Math.abs(header.top) <= 2 && header.width >= innerWidth - 2 &&
        gallery && !gallery.closest('[data-wabp-part="dialog"], [data-wabp-part="dialog-host"]') && button && close &&
        close.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)) &&
        controls.length > 0 && controls.every(el => {
          const rect = el.getBoundingClientRect();
          return rect.left >= -1 && rect.right <= innerWidth + 1;
        });
    }, {}, drawer);
    const action = await page.waitForSelector(drawer + ' [data-testid="block-starred-messages"]', { visible: true });
    if (!action) throw new Error('Group info action unavailable');
    await action.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForFunction(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }, {}, action);
  }
  setStage?.('closing Group info');
  await page.locator(drawer + ' header button').click();
  await page.waitForSelector(drawer + ' [data-testid="group-info-drawer-body"]', { hidden: true });
  await waitForGroup();
}
