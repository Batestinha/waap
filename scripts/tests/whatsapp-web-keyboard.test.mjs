import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer';
import { whatsAppWebKeyPayload } from '../../dist/src/platform/operatorConsole/whatsappWebKeyboard.js';

test('remote key events perform selection, deletion, navigation and focus in Chromium', { timeout: 30_000 }, async () => {
  const browser = await puppeteer.launch({ executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
    headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'] });
  try {
    const page = await browser.newPage();
    await page.goto('data:text/html,<input id="field" value="wrong phone"><input id="next">');
    await page.focus('#field');
    const cdp = await page.createCDPSession();
    const key = async (key, code, modifiers = 0) => {
      for (const type of ['down', 'up']) await cdp.send('Input.dispatchKeyEvent', whatsAppWebKeyPayload({ type, key, code, modifiers }));
    };
    await key('a', 'KeyA', 2);
    assert.deepEqual(await page.$eval('#field', e => [e.selectionStart, e.selectionEnd]), [0, 11]);
    await key('Backspace', 'Backspace');
    assert.equal(await page.$eval('#field', e => e.value), '');
    await cdp.send('Input.insertText', { text: '123' });
    await key('ArrowLeft', 'ArrowLeft');
    await key('Delete', 'Delete');
    assert.equal(await page.$eval('#field', e => e.value), '12');
    await key('Tab', 'Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'next');
  } finally { await browser.close(); }
});
