// Run from /app: node tests/fixtures/crew-console-shots.cjs <outdir>. Offline: every request is answered locally.
const fs = require('node:fs'), path = require('node:path');
const puppeteer = require('puppeteer');
const out = process.argv[2] || '/out/shots';
fs.mkdirSync(out, { recursive: true });
const root = fs.mkdtempSync('/tmp/chats-shots-');
require('esbuild').buildSync({ entryPoints: ['tests/fixtures/chats-composer-shots.tsx'], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': process.env.SHOTS_DEV ? '"development"' : '"production"' }, sourcemap: process.env.SHOTS_DEV ? 'inline' : false, outfile: path.join(root, 'client.js'), logLevel: 'error', loader: { '.svg': 'dataurl', '.png': 'dataurl' } });
const bundledCss = fs.existsSync(path.join(root, 'client.css')) ? fs.readFileSync(path.join(root, 'client.css'), 'utf8') : '';
fs.writeFileSync(path.join(root, 'client.css'), fs.readFileSync('node_modules/antd/dist/reset.css', 'utf8') + bundledCss + fs.readFileSync('src/platform/operatorConsole/client/src/styles.css', 'utf8'));
fs.writeFileSync(path.join(root, 'client-fixture.js'), '');
fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/client.css"><div id="root"></div><script src="/client-fixture.js"></script><script src="/client.js"></script>');
const W = encodeURIComponent;
const shots = [
  ['01-chats-list', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000],
  ['02-group-open-send-as', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000],
  ['03-selector-crew-mode', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000, '.operator-context-picker'],
  ['04-settings-group', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings', 1440, 1100],
  ['05-settings-bots-and-profiles', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=bots', 1440, 1000],
  ['06-settings-community', '/chats?runtimeBindingId=mara&chatId=' + W('walk-root@g.us') + '&panel=settings&info=community', 1440, 1200],
  ['07-person-settings-bots', '/chats?runtimeBindingId=mara&chatId=' + W('351910000412@s.whatsapp.net') + '&panel=settings&info=bots', 1440, 1000],
  ['08-sort-menu', '/chats?runtimeBindingId=mara&inbox=list&sort=az', 1440, 1000, '.chat-list-toolbar button'],
  ['09-filters-people', '/chats?runtimeBindingId=mara&inbox=list&filter=people', 1440, 1000, '.chat-list-toolbar button:nth-of-type(2)'],
  ['10-selector-account-mode', '/platform/language?runtimeBindingId=gil', 1440, 800, '.operator-context-picker'],
  ['11-worker-link-normalised', '/chats?runtimeBindingId=gil&chatId=' + W('351910000222@s.whatsapp.net'), 1440, 1000],
  ['12-old-communities-link', '/crew/communities?runtimeBindingId=mara&unitId=u-walk', 1440, 1200],
  ['13-mobile-list', '/chats?runtimeBindingId=mara&inbox=list', 412, 915]
];
(async () => {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'], userDataDir: path.join(root, 'profile'),
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}) });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message + (process.env.SHOTS_DEV ? '\n' + (e.stack || '').split('\n').slice(0, 8).join('\n') : '')));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await page.setRequestInterception(true);
    page.on('request', r => {
      const url = new URL(r.url());
      const asset = ['/client.js', '/client-fixture.js', '/client.css'].includes(url.pathname);
      if (url.hostname !== '127.0.0.1') return r.respond({ status: 404, body: '' });
      const file = path.join(root, asset ? url.pathname : 'index.html');
      r.respond({ status: 200, contentType: asset ? (url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript') : 'text/html', body: fs.readFileSync(file) });
    });
    for (const [name, url, width, height, click] of shots.filter(shot => !process.env.SHOTS_ONLY || shot[0].startsWith(process.env.SHOTS_ONLY))) {
      await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 768, hasTouch: width < 768 });
      await page.goto('http://127.0.0.1:18765' + url, { waitUntil: 'networkidle0' });
      await new Promise(resolve => setTimeout(resolve, 900));
      if (click) { await page.click(click).catch(e => errors.push(name + ': click ' + e.message)); await new Promise(resolve => setTimeout(resolve, 600)); }
      await page.screenshot({ path: path.join(out, name + '.png'), fullPage: true });
      console.log('shot ' + name + ' -> ' + page.url().replace('http://127.0.0.1:18765', ''));
    }
  } finally { await browser.close(); }
  if (errors.length) console.log('PAGE ERRORS:\n' + [...new Set(errors)].join('\n'));
})().catch(error => { console.error(error); process.exit(1); });
