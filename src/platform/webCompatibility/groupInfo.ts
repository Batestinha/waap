import type { Page } from 'puppeteer';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import { atCompactSizes, checkControl, closeWhatsNew, compactSizes } from './panelControls';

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
  setStage?.('opening Group info');
  const infoButton = '#main header [data-testid="conversation-info-header-button"]';
  await page.waitForFunction(selector => {
    const button = document.querySelector(selector);
    if (!button) return false;
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }, {}, infoButton);
  await page.locator(infoButton).click();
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
