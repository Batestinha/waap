// Run from the repository root with node tests/whatsappWebRestore.browser.mjs.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import puppeteer from 'puppeteer';

const bundle = await build({
  bundle: true, preserveSymlinks: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { createRoot } from 'react-dom/client';
    import { MemoryRouter } from 'react-router-dom';
    import { WhatsAppRemoteViewer } from './src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppRemoteViewer';
    const root = createRoot(document.querySelector('main'));
    window.renderViewer = paused => root.render(<MemoryRouter><WhatsAppRemoteViewer surface="overlay"
      whatsAppSessionId="fixture" defaultMode="view_only" paused={paused} compact /></MemoryRouter>);
  ` }
});
const browser = await puppeteer.launch();
try {
  for (const display of ['web', 'primary-device']) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => console.error(error));
    await page.setRequestInterception(true);
    page.on('request', request => request.respond({ contentType: 'text/html',
      body: '<main></main><style>.whatsapp-web-frame-shell {width:600px;height:620px}</style>' }));
    await page.goto('https://localhost/');
    await page.evaluate(display => {
      window.EventSource = class extends EventTarget {
        constructor() {
          super();
          const send = (type, data) => this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
          queueMicrotask(() => {
            send('connection', { credential: 'fixture' });
            send('status', { running: true, display, identityStatus: 'matched', deviceState: 'shown', mediaAvailable: true });
          });
        }
        close() {}
      };
      window.offers = 0;
      window.fetch = async (path, init) => {
        if (path.endsWith('/media/sessions')) {
          window.offers++;
          return new Promise(() => {});
        }
        if (path.endsWith('/input')) {
          const input = JSON.parse(init.body);
          if (!input.visible) window.hiddenOnServer = true;
          else if (window.hiddenOnServer) {
            await new Promise(resolve => { window.confirmVisible = resolve; });
            window.hiddenOnServer = false;
          }
        }
        return Response.json({ accepted: true });
      };
    }, display);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => window.renderViewer(false));
    await page.waitForFunction(() => window.offers === 1);
    await page.evaluate(() => window.renderViewer(true));
    await page.waitForFunction(() => window.hiddenOnServer);
    await page.evaluate(() => window.renderViewer(false));
    await page.waitForFunction(() => !!window.confirmVisible);
    assert.equal(await page.evaluate(() => window.offers), 1, display + ' requested media before confirmation');
    await page.evaluate(() => window.confirmVisible());
    await page.waitForFunction(() => window.offers === 2);
    await page.close();
  }
} finally {
  await browser.close();
}
