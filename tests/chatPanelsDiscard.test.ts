import type { Browser } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { discardAttachmentPreview, fixtureLocales } from '../src/platform/webCompatibility/chatPanels';

// A stand-in for WhatsApp's attachment editor. Escape asks before discarding; with the question open, it cancels it.
const fixture = (options: { missed: number; asks: boolean; label: string }) => `<!doctype html><html><body style="margin:0">
<div id="main"><footer style="position:fixed;bottom:0;left:0;right:0;height:40px"><div contenteditable="true" role="textbox" style="height:40px"></div></footer></div>
<div id="editor" style="position:fixed;inset:0;background:#222"></div>
<script>
  const options = ${JSON.stringify(options)};
  window.stats = { presses: 0, discarded: 0, cancelled: 0 };
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (++window.stats.presses <= options.missed) return;
    const open = document.getElementById('question');
    if (open) { window.stats.cancelled++; open.remove(); return; }
    const editor = document.getElementById('editor');
    if (!options.asks) { editor?.remove(); return; }
    const question = document.createElement('div');
    question.id = 'question';
    question.style.cssText = 'position:fixed;top:100px;left:40px;width:200px;height:80px;background:#fff';
    const button = document.createElement('button');
    button.textContent = options.label;
    button.addEventListener('click', () => { window.stats.discarded++; question.remove(); editor.remove(); });
    question.append(button);
    document.body.append(question);
  });
</script></body></html>`;

const arabic = fixtureLocales.find(locale => locale.locale === 'ar_AR')!;
let browser: Browser;
beforeAll(async () => {
  const { default: puppeteer } = await import('puppeteer');
  browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}) });
}, 30_000);
afterAll(async () => { await browser?.close(); });

async function discard(options: { missed: number; asks: boolean }) {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(2_000);
    await page.setContent(fixture({ ...options, label: arabic.discard }), { waitUntil: 'domcontentloaded' });
    const error = await discardAttachmentPreview(page, '#editor', arabic, 400).then(() => undefined, (failure: Error) => failure.message);
    return { ...(await page.evaluate(() => (window as unknown as { stats: Record<string, number> }).stats)), error };
  } finally { await page.close(); }
}

describe('attachment discard stage', () => {
  it('confirms once, with one Escape, when WhatsApp hears the first one', async () => {
    expect(await discard({ missed: 0, asks: true })).toEqual({ presses: 1, discarded: 1, cancelled: 0, error: undefined });
    expect(await discard({ missed: 0, asks: false })).toEqual({ presses: 1, discarded: 0, cancelled: 0, error: undefined });
  }, 30_000);

  it('presses Escape again when WhatsApp missed it', async () => {
    expect(await discard({ missed: 1, asks: true })).toEqual({ presses: 2, discarded: 1, cancelled: 0, error: undefined });
  }, 30_000);

  it('still fails when Escape never works', async () => {
    const result = await discard({ missed: 9, asks: true });
    expect(result).toMatchObject({ presses: 3, discarded: 0 });
    expect(result.error).toMatch(/neither closed the attachment editor/);
  }, 30_000);
});
