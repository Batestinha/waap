import type { Browser } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkContactInfo } from '../src/platform/webCompatibility/chatPanels';

// A stand-in for WhatsApp's contact information drawer. Its sections above the starred row fold a moment after a scroll,
// which moves the row out of view: what the live check met on 12-18.
const fixture = (options: { folds: boolean; covered: boolean }) => `<!doctype html><html><body style="margin:0">
<div id="main"><header><button data-testid="conversation-info-header-button" style="width:200px;height:40px">Chat</button></header>
<footer style="position:fixed;bottom:0;left:0;right:0;height:40px"><div contenteditable="true" role="textbox" style="height:40px"></div></footer></div>
<script>
  const options = ${JSON.stringify(options)};
  document.querySelector('#main header button').addEventListener('click', () => {
    const drawer = document.createElement('div');
    drawer.dataset.testid = 'chat-info-drawer';
    drawer.style.cssText = 'position:fixed;inset:0;background:#fff;display:flex;flex-direction:column';
    drawer.innerHTML = '<header style="height:40px"><button style="width:40px;height:40px">x</button></header>' +
      '<div id="body" style="flex:1;overflow-y:auto;overflow-anchor:none"><div data-testid="contact-info-header" style="height:200px"></div>' +
      '<div id="sections" style="height:2000px"></div><div data-testid="block-starred-messages" style="height:40px">Starred</div>' +
      '<div style="height:1600px"></div></div>' +
      (options.covered ? '<div style="position:absolute;inset:40px 0 0 0;background:#ccc"></div>' : '');
    document.body.append(drawer);
    drawer.querySelector('header button').addEventListener('click', () => drawer.remove());
    let folded = false;
    drawer.querySelector('#body').addEventListener('scroll', () => {
      if (!options.folds || folded) return;
      folded = true;
      // In the same frame as the scroll: before any later look at the row.
      drawer.querySelector('#sections').style.height = '900px';
    });
  });
</script></body></html>`;

let browser: Browser;
beforeAll(async () => {
  const { default: puppeteer } = await import('puppeteer');
  browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}) });
}, 30_000);
afterAll(async () => { await browser?.close(); });

async function contactInfo(options: { folds: boolean; covered: boolean }): Promise<string | undefined> {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(3_000);
    await page.setContent(fixture(options), { waitUntil: 'domcontentloaded' });
    return await checkContactInfo(page).then(() => undefined, (error: Error) => error.message);
  } finally { await page.close(); }
}

describe('contact information stage', () => {
  it('passes when the drawer keeps still', async () => {
    expect(await contactInfo({ folds: false, covered: false })).toBeUndefined();
  }, 30_000);

  it('scrolls back to the row when a section folds after the scroll', async () => {
    expect(await contactInfo({ folds: true, covered: false })).toBeUndefined();
  }, 30_000);

  it('still fails when the row stays covered', async () => {
    expect(await contactInfo({ folds: false, covered: true })).toMatch(/Waiting failed/);
  }, 30_000);
});
