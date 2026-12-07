import type { Browser, Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { messageMenu, reopenChat } from '../src/platform/webCompatibility/chatPanels';

// A small stand-in for WhatsApp's compact chat: Escape closes an open menu, and closes the chat when no menu is open.
const fixture = (options: { menuClosesOnFocus?: boolean; coverMs?: number; tall?: boolean }) => `<!doctype html><html><body style="margin:0">
<div id="pane-side" style="position:fixed;inset:0;z-index:1;background:#eee">
  <div data-testid="cell-frame-container" style="position:absolute;top:10px;left:10px;width:200px;height:40px">
    <div data-testid="cell-frame-title"><span id="row" title="Fixture group" style="display:block;width:200px;height:40px">Fixture group</span></div>
  </div>
</div>
<script>
  window.stats = { menus: 0, escapesWithoutMenu: 0, reopened: 0 };
  const options = ${JSON.stringify(options)};
  function openChat() {
    const main = document.createElement('div');
    main.id = 'main';
    main.style.cssText = 'position:fixed;inset:0;z-index:2;background:white';
    main.innerHTML = '<header style="position:absolute;top:0;left:0;right:0;height:40px">' +
      '<span data-testid="conversation-info-header-chat-title">Fixture group</span></header>' +
      '<div role="row"><div data-testid="conv-msg-fixture-image">' +
      '<div data-testid="msg-container" style="position:absolute;left:10px;width:150px;' + (options.tall ? 'top:100px;height:440px' : 'top:60px;height:80px') + '">' +
      '<div data-testid="image-thumb" style="width:150px;height:100%;background:#ccc"></div></div></div></div>' +
      '<footer style="position:absolute;bottom:0;left:0;right:0;height:40px">' +
      '<div contenteditable="true" role="textbox" style="height:40px"></div></footer>';
    main.querySelector('[data-testid="msg-container"]').addEventListener('contextmenu', event => {
      event.preventDefault();
      window.stats.menus++;
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.style.cssText = 'position:fixed;top:150px;left:10px;width:150px;z-index:3;background:#fff';
      for (const label of ['Reply', 'Forward', 'Delete']) {
        const item = document.createElement('div');
        item.setAttribute('role', 'menuitem');
        item.tabIndex = -1;
        item.textContent = label;
        item.style.height = '30px';
        menu.append(item);
      }
      if (options.menuClosesOnFocus) menu.lastElementChild.addEventListener('focus', () => menu.remove());
      document.body.append(menu);
    });
    document.body.append(main);
    // Something over the bubble for a moment, outside it (12-07: one live right-click landed on such a span).
    if (options.coverMs) {
      const cover = document.createElement('span');
      cover.style.cssText = 'position:fixed;top:50px;left:0;width:200px;height:100px;z-index:4';
      cover.addEventListener('contextmenu', event => { event.preventDefault(); window.stats.missed = (window.stats.missed || 0) + 1; });
      document.body.append(cover);
      setTimeout(() => cover.remove(), options.coverMs);
    }
  }
  document.getElementById('row').addEventListener('click', () => { if (!document.getElementById('main')) { window.stats.reopened++; openChat(); } });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const menu = document.querySelector('[role="menu"]');
    if (menu) menu.remove();
    else { window.stats.escapesWithoutMenu++; document.getElementById('main')?.remove(); }
  });
  openChat();
</script></body></html>`;

let browser: Browser;

beforeAll(async () => {
  const { default: puppeteer } = await import('puppeteer');
  browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {})
  });
}, 30_000);

afterAll(async () => { await browser?.close(); });

type Stats = { menus: number; escapesWithoutMenu: number; reopened: number; open: boolean };

async function run(options: Parameters<typeof fixture>[0], step: (page: Page) => Promise<void> = messageMenu): Promise<Stats> {
  const page: Page = await browser.newPage();
  try {
    page.setDefaultTimeout(5_000);
    await page.setContent(fixture(options), { waitUntil: 'domcontentloaded' });
    await step(page);
    return await page.evaluate(() => ({ ...(window as unknown as { stats: { menus: number; escapesWithoutMenu: number; reopened: number } }).stats,
      open: !!document.getElementById('main') }));
  } finally {
    await page.close();
  }
}

describe('message context menu stage', () => {
  it('opens and closes the menu at each compact size and leaves the chat open', async () => {
    expect(await run({})).toEqual({ menus: 2, escapesWithoutMenu: 0, reopened: 0, open: true });
  }, 30_000);

  it('waits for the bubble to be reachable and still, and never right-clicks what covers it', async () => {
    expect(await run({ coverMs: 1500 })).toEqual({ menus: 2, escapesWithoutMenu: 0, reopened: 0, open: true });
  }, 30_000);

  it('right-clicks the visible part of a bubble whose centre the composer covers', async () => {
    // The newest image bubble at 240 × 340 (12-07): 454px tall, its centre under the composer at the list's end.
    expect(await run({ tall: true })).toEqual({ menus: 2, escapesWithoutMenu: 0, reopened: 0, open: true });
  }, 30_000);

  it('never sends Escape to a menu that already closed, which would close the chat', async () => {
    expect(await run({ menuClosesOnFocus: true })).toEqual({ menus: 2, escapesWithoutMenu: 0, reopened: 0, open: true });
  }, 30_000);

  it('opens the fixture chat again by its title when it closed, and leaves an open one alone', async () => {
    expect(await run({}, page => reopenChat(page, 'Fixture group'))).toEqual({ menus: 0, escapesWithoutMenu: 0, reopened: 0, open: true });
    expect(await run({}, async page => {
      await page.evaluate(() => document.getElementById('main')?.remove());
      await reopenChat(page, 'Fixture group');
    })).toEqual({ menus: 0, escapesWithoutMenu: 0, reopened: 1, open: true });
  }, 30_000);
});
