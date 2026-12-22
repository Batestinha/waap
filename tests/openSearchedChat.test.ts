import type { Browser, Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSearchedChat } from '../src/platform/webCompatibility/groupInfo';

// Search results whose row ignores its first clicks (a click that lands while the list still moves), and a chat
// that can open late. Opening the chat covers the results, as the compact layout does.
const fixture = (ignored: number, delayed = false) => `<!doctype html><html><body style="margin:0">
<div id="pane-side"><div data-testid="cell-frame-container" style="position:absolute;top:100px;left:10px;width:300px;height:60px">
  <div data-testid="cell-frame-title"><span id="row" title="Fixture group" style="display:block;height:60px">Fixture group</span></div>
</div></div>
<script>
  window.clicks = 0;
  document.getElementById('row').addEventListener('click', () => {
    if (++window.clicks <= ${ignored}) return;
    const showChat = () => {
      if (document.getElementById('main')) return;
      const main = document.createElement('div');
      main.id = 'main';
      main.style.cssText = 'position:fixed;inset:0;background:white;z-index:2';
      main.innerHTML = '<header><span data-testid="conversation-info-header-chat-title">Fixture group</span></header>';
      document.body.append(main);
      document.getElementById('pane-side').style.display = 'none';
    };
    if (!${delayed}) showChat();
    else if (window.clicks === 1) window.addEventListener('release-chat', showChat, { once: true });
  });
</script></body></html>`;

const row = '#pane-side [data-testid="cell-frame-container"] [data-testid="cell-frame-title"] [title="Fixture group"]';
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

async function open(ignored: number, delayed = false): Promise<{ clicks: number; error?: string }> {
  const page: Page = await browser.newPage();
  try {
    page.setDefaultTimeout(2_000);
    await page.setContent(fixture(ignored, delayed), { waitUntil: 'domcontentloaded' });
    const retryWaitMs = 300;
    let waits = 0;
    const opened = async (timeout?: number) => {
      // Release the first click's pending response in the second wait. The
      // intervening 1 ms check must still see the list, even on a busy runner.
      if (delayed && timeout === retryWaitMs && ++waits === 2) {
        await page.evaluate(() => window.dispatchEvent(new Event('release-chat')));
      }
      return page.waitForFunction(() =>
        document.querySelector('#main header [data-testid="conversation-info-header-chat-title"]')?.textContent === 'Fixture group',
      { ...(timeout ? { timeout } : {}) });
    };
    const error = await openSearchedChat(page, row, opened, retryWaitMs).then(() => undefined, (e: Error) => e.message);
    return { clicks: await page.evaluate(() => (window as unknown as { clicks: number }).clicks), ...(error ? { error } : {}) };
  } finally {
    await page.close();
  }
}

describe('openSearchedChat', () => {
  it('opens the chat with one click when the click lands', async () => {
    expect(await open(0)).toEqual({ clicks: 1 });
  }, 30_000);

  it('clicks again when a click opened nothing, at most three times', async () => {
    expect(await open(1)).toEqual({ clicks: 2 });
    expect(await open(2)).toEqual({ clicks: 3 });
    const never = await open(5);
    expect(never.clicks).toBe(3);
    expect(never.error).toMatch(/Waiting failed/);
  }, 30_000);

  it('passes for a chat that opens only after the first wait, with one more click', async () => {
    expect(await open(0, true)).toEqual({ clicks: 2 });
  }, 30_000);
});
