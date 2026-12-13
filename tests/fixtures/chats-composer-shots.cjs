// Run from the repository root: node tests/fixtures/chats-composer-shots.cjs <outdir>. All requests are answered locally.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const puppeteer = require('puppeteer');
const out = process.argv[2] || '/out/shots';
fs.mkdirSync(out, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chats-shots-'));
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
  ['03-crew-bar-all-crews', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000, ['.crew-bar-all']],
  ['04-settings-group', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings', 1440, 1250],
  ['05-settings-bots-and-profiles', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=bots', 1440, 1000],
  ['06-settings-community', '/chats?runtimeBindingId=mara&chatId=' + W('walk-root@g.us') + '&panel=settings', 1440, 1250],
  ['07-person-settings-bots', '/chats?runtimeBindingId=mara&chatId=' + W('351910000412@s.whatsapp.net') + '&panel=settings&info=bots', 1440, 1000],
  ['08-sort-menu', '/chats?runtimeBindingId=mara&inbox=list&sort=az', 1440, 1000, ['.chat-list-toolbar button']],
  ['09-filters-people', '/chats?runtimeBindingId=mara&inbox=list&filter=people', 1440, 1000, ['.chat-list-toolbar button:nth-of-type(2)']],
  ['10-crew-bar-account-page', '/platform/language?runtimeBindingId=gil', 1440, 700],
  ['11-worker-link-normalised', '/chats?runtimeBindingId=gil&chatId=' + W('351910000222@s.whatsapp.net'), 1440, 1000],
  ['12-old-communities-link', '/crew/communities?runtimeBindingId=mara&unitId=u-walk', 1440, 1250],
  ['13-mobile-list', '/chats?runtimeBindingId=mara&inbox=list', 412, 915],
  ['14-crew-bar-six-bots', '/chats?runtimeBindingId=ria&inbox=list&sort=az', 1440, 900],
  ['15-composer-tools-menu', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attach"]']],
  ['16-plugin-tool-form', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attach"]', 'text/Event from this profile']],
  ['17-plugin-tool-draft', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attach"]', 'text/Event from this profile', 'text/Prepare message']],
  ['18-draft-in-message-box', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 1440, 1000, ['button[aria-label="Attach"]', 'text/Forecast', 'text/Prepare message', 'text/Put in message box']],
  ['19-plugin-section-in-native-page', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=profile', 1440, 1000],
  ['20-plugin-own-section', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=plugin-official.event-manager-events', 1440, 1000],
  ['21-mobile-crew-bar-composer', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us'), 412, 915],
  ['22-native-ui-workspace-from-bubble', '/native-ui?runtimeBindingId=mara&from=bubble', 1440, 900],
  ['23-bubble-window-open-in-native-ui', '/chats?runtimeBindingId=mara&inbox=list', 1440, 1000, ['.whatsapp-web-overlay-button']],
  ['24-whatsapp-web-tab', '/platform/whatsapp-accounts-providers?account=mara&tab=linked&device=web', 1440, 1100],
  ['25-native-ui-nav', '/native-ui?runtimeBindingId=gil', 1440, 800],
  ['26-members-desktop', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=members', 1200, 780],
  ['27-members-phone', '/chats?runtimeBindingId=mara&chatId=' + W('walk-sat@g.us') + '&panel=settings&info=members', 390, 780],
  ['28-profile-usage', '/settings/bot-profiles?runtimeBindingId=mara&scopeId=p-walk', 1200, 780]
];

async function checkMembers(page) {
  const memberRows = '.conversation-settings .member-list .m-row';
  const search = 'input[aria-label="Search members"]';
  await page.waitForSelector(search, { visible: true });
  assert.equal((await page.$$(memberRows)).length, 8);
  await page.click('[aria-label="Browse all 88 members"]');
  assert.equal((await page.$$(memberRows)).length, 15);
  await page.$eval('.conversation-settings', pane => { pane.scrollTop = pane.scrollHeight; });
  const position = await page.$eval('.conversation-settings', pane => {
    const header = pane.querySelector('.whatsapp-info-detail-header');
    return {
      scrollTop: pane.scrollTop,
      scrollHeight: pane.scrollHeight,
      clientHeight: pane.clientHeight,
      headerOffset: header.getBoundingClientRect().top - pane.getBoundingClientRect().top
    };
  });
  assert.ok(position.scrollTop > 50 && Math.abs(position.headerOffset) < 3,
    'Keep Back to Settings and member search at the top of the scrolling pane ' + JSON.stringify(position));
  await page.type(search, 'member-87');
  assert.equal((await page.$$(memberRows)).length, 1, 'Search a member outside the first page');
  await page.click('.whatsapp-info-detail-toolbar .ant-input-clear-icon');
  assert.equal((await page.$$(memberRows)).length, 8);
  await page.click('[aria-label="Browse all 88 members"]');
  await page.click('[aria-label="Pagination for members"] .ant-pagination-next');
  assert.match(await page.$eval('.collection-preview-controls [role="status"]', node => node.textContent), /16–30 of 88/);
  await page.click('[aria-label="Collapse members"]');
  assert.equal((await page.$$(memberRows)).length, 8);
  await page.click('[aria-label="Back to Settings"]');
  await page.waitForSelector('[data-info-page="members"]', { visible: true });
  await page.click('[data-info-page="members"]');
}

async function checkProfileUsage(page) {
  await page.waitForSelector('[role="tab"][id$="-tab-usage"]', { visible: true });
  await page.click('[role="tab"][id$="-tab-usage"]');
  const browse = '[aria-label="Browse all 32 chats for Mara"]';
  const rows = '.profile-usage-bot .ant-list-item';
  await page.waitForSelector(browse, { visible: true });
  assert.equal((await page.$$(rows)).length, 4);
  await page.click(browse);
  assert.equal((await page.$$(rows)).length, 15);
  await page.click('[aria-label="Collapse chats for Mara"]');
  assert.equal((await page.$$(rows)).length, 4);
  const search = 'input[aria-label="Search chats using this profile"]';
  await page.type(search, 'walk-32@g.us');
  assert.deepEqual(await page.$$eval(rows, items => items.map(item => item.textContent)), ['Walk group 32']);
  await page.click(`.ant-input-affix-wrapper:has(${search}) .ant-input-clear-icon`);
}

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
      if (name === '04-settings-group' || name === '06-settings-community') {
        await page.waitForSelector('.whatsapp-info-row[data-info-page="bots"]', { visible: true });
        const settingsPages = await page.$$eval('.whatsapp-info-row[data-info-page]', rows => rows.map(row => row.dataset.infoPage));
        assert.ok(!settingsPages.includes('community') && !settingsPages.includes('fixture'));
        if (name === '06-settings-community') {
          assert.ok(settingsPages.includes('groups'));
          assert.ok(!settingsPages.includes('chat-settings'));
        } else {
          assert.ok(settingsPages.includes('chat-settings'));
        }
      }
      if (name === '12-old-communities-link') {
        await page.waitForSelector('.whatsapp-info-detail-header h2', { visible: true });
        assert.equal(await page.$eval('.whatsapp-info-detail-header h2', heading => heading.textContent), 'Groups');
      }
      if (name === '26-members-desktop' || name === '27-members-phone') await checkMembers(page);
      if (name === '28-profile-usage') await checkProfileUsage(page);
      for (const target of click ?? []) {
        // 'text/X' clicks the innermost visible element whose own text is X (menu items, buttons).
        const done = target.startsWith('text/') ? await page.evaluate(label => {
          const nodes = [...document.querySelectorAll('button, [role=menuitem], li, span')].filter(node => node.textContent.trim() === label && node.offsetParent !== null);
          const node = nodes[nodes.length - 1]; if (!node) return false; node.click(); return true;
        }, target.slice(5)) : await page.click(target).then(() => true, () => false);
        if (!done) errors.push(name + ': click ' + target);
        await new Promise(resolve => setTimeout(resolve, 700));
      }
      if (process.env.SHOTS_DEV) console.log(name, await page.evaluate(() => { const w = document.querySelector('.conversation-workspace');
        return w ? JSON.stringify({ var: w.style.getPropertyValue('--conversation-list-width'), client: w.clientWidth, scroll: w.scrollWidth, stored: localStorage.getItem('wabp-conversation-list-width'),
          cols: getComputedStyle(w).gridTemplateColumns }) : 'none'; }));
      await page.screenshot({ path: path.join(out, name + '.png'), fullPage: false });
      console.log('shot ' + name + ' -> ' + page.url().replace('http://127.0.0.1:18765', ''));
    }
  } finally { await browser.close(); }
  if (errors.length) console.log('PAGE ERRORS:\n' + [...new Set(errors)].join('\n'));
})().catch(error => { console.error(error); process.exit(1); });
