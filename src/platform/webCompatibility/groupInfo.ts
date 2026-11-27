import type { Page } from 'puppeteer';
import { browserViewportForDisplay } from '../operatorConsole/whatsappWebViewport';
import { atCompactSizes, checkControl, compactSizes } from './panelControls';

/** Follow the native controls of the configured fixture chat. Record geometry only. */
export async function checkGroupInfo(page: Page, groupName: string, search = false): Promise<void> {
  const title = await page.evaluate(name => '[title="' + CSS.escape(name) + '"]', groupName);
  const row = '#pane-side ' + title;
  if (search || !await page.$(row)) {
    const searchBox = '#side input[type="text"], #side [contenteditable="true"][role="textbox"], #side [contenteditable="true"][role="searchbox"]';
    await page.locator(searchBox).fill(groupName);
    await page.waitForSelector(row, { visible: true });
    if (search) await atCompactSizes(page, async () => {
      await checkControl(page, searchBox);
      await checkControl(page, row);
    });
  }
  if (await page.$$eval(row, entries => entries.length) !== 1) throw new Error('Ambiguous compatibility group');
  const waitForGroup = () => page.waitForFunction(name =>
    document.querySelector('#main header [data-testid="conversation-info-header-chat-title"]')?.textContent === name,
  {}, groupName);
  await page.locator(row).click();
  await waitForGroup();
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
  await page.waitForSelector(drawer + ' [data-testid="media-gallery"]', { visible: true });
  for (const size of compactSizes) {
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
  await page.locator(drawer + ' header button').click();
  await page.waitForSelector(drawer + ' [data-testid="group-info-drawer-body"]', { hidden: true });
  await waitForGroup();
}
