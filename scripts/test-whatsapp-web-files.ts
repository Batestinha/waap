import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import puppeteer from 'puppeteer';
import { WhatsAppWebFiles } from '../src/platform/operatorConsole/whatsappWebFiles';
import { attachWhatsAppWebClipboard } from '../src/platform/operatorConsole/whatsappWebClipboard';

async function main(): Promise<void> {
const browser = await puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let bridge: WhatsAppWebFiles | undefined;
try {
  const page = await browser.newPage();
  const cdp = await page.createCDPSession();
  await cdp.send('Page.enable');
  bridge = await WhatsAppWebFiles.attach(cdp, () => 'browser-test', () => undefined);
  let copied = '';
  await attachWhatsAppWebClipboard(cdp, text => { copied = text; });
  await page.setRequestInterception(true);
  page.on('request', request => { void request.respond({ status: 200, contentType: 'text/html', body: `<input type="file" accept="text/plain" multiple onchange="document.querySelector('output').textContent=[...this.files].map(f=>f.name).join(',')"><output></output><a download="viewer-download.txt" href="data:text/plain,viewer%20download">Download</a><button id="copy" onclick="navigator.clipboard.writeText('viewer clipboard').catch(()=>{})">Copy</button>` }); });
  await page.goto('https://web.whatsapp.com');
  await page.click('#copy');
  await until(() => copied === 'viewer clipboard');
  await page.click('input');
  await until(() => Boolean(bridge!.status().chooser?.accept));
  const choice = bridge.status().chooser!;
  assert.equal(choice.accept, 'text/plain');
  assert.equal(choice.multiple, true);
  await bridge.upload('browser-test', choice.id, 'viewer-upload.txt', Readable.from(['viewer upload']));
  await bridge.finish('browser-test', choice.id);
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'viewer-upload.txt');
  assert.equal(await page.$eval('input', async node => (node as HTMLInputElement).files![0]!.text()), 'viewer upload');
  await page.click('a');
  await until(() => Boolean(bridge!.status().downloads[0]?.ready));
  const d = bridge.download('browser-test', bridge.status().downloads[0]!.id);
  assert.equal(d.name, 'viewer-download.txt');
  let data = '';
  for await (const chunk of d.body) data += chunk.toString();
  assert.equal(data, 'viewer download');
  const root = path.dirname(path.dirname((d.body as any).path));
  await bridge.close();
  assert.equal(existsSync(root), false);
  console.log('Chromium native Copy, file chooser, attachment content, download and cleanup passed.');
} finally { await browser.close(); await bridge?.close(); }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });

async function until(test: () => boolean): Promise<void> {
  const end = Date.now() + 10000;
  while (!test()) { if (Date.now() > end) throw new Error('Browser file transfer timed out.'); await new Promise(resolve => setTimeout(resolve, 50)); }
}
