import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer';
import { createPuppeteerOptions } from '../../dist/src/platform/transport/clientFactory.js';

test('WhatsApp Chromium starts with the production Node allocator configured', { timeout: 30_000 }, async () => {
  const previous = { LD_PRELOAD: process.env.LD_PRELOAD, MALLOC_CONF: process.env.MALLOC_CONF };
  let browser;
  try {
    process.env.LD_PRELOAD = 'libjemalloc.so.2';
    process.env.MALLOC_CONF = 'background_thread:true,narenas:2';
    const options = createPuppeteerOptions({
      PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
      PUPPETEER_ARGS: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-background-networking']
    });
    assert.equal(options.env.LD_PRELOAD, undefined);
    assert.equal(options.args.includes('--single-process'), false);
    browser = await puppeteer.launch(options);
    const [page] = await browser.pages();
    assert.ok(page, 'Chromium must expose an initial page instead of timing out');
    await page.setContent('<input id="value" value="browser ready">');
    assert.equal(await page.$eval('#value', element => element.value), 'browser ready');
    assert.equal(process.env.LD_PRELOAD, 'libjemalloc.so.2');
  } finally {
    if (browser) await browser.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
