// Run from the repository root with PUPPETEER_EXECUTABLE_PATH set to Chromium.
// All requests, including those from the console, are answered locally.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const puppeteer = require('puppeteer-core');
const css = ['vendor/topomare-ui/src/styles.css', 'vendor/topomare-ui/src/palettes/wabp-console.css',
  ...['styles','styles/palettes','styles/shell','styles/mobile','styles/adwaita'].map(name =>
    'src/platform/operatorConsole/client/src/' + name + '.css')]
  .filter(fs.existsSync).map(file => fs.readFileSync(file, 'utf8').replace(/@import.*?;/g, '')).join('\n');
const code = require('esbuild').buildSync({ entryPoints: ['tests/fixtures/unit-authority.jsx'],
  bundle: true, jsx: 'automatic', write: false, loader: { '.css': 'empty' }, logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' }
}).outputFiles[0].text;
const accounts = ['Alice','Blair','Carol'].map(id => ({ id, name: id, bot: { id, name: id },
  running: true, desiredRunning: true, state: 'READY', linked: true, restrictions: [], bindingId: id }));
const members = accounts.slice(0,2).map(a => ({ name: a.name, botId: a.id, profileId: 'main', ready: true,
  coverage: [], bindingId: a.id, gaps: 0 }));
const bindings = accounts.map(account => ({ id: account.id, account, desiredRunning: true }));
const crews = ['West','East'].map((name,i) => ({ id: name, name, employer: bindings[2*i],
  employerBindingId: bindings[2*i].id, workers: [{ binding: bindings[1], bindingId: 'Blair', duties: ['standby'] }] }));
const unit = { id: 'u', name: 'Hiking Club', kind: 'COMMUNITY', owner: { assistancePolicy: 'APPROVAL', publicName: null, acceptStrangers: false, state: 'ACTIVE', defaultProfileId: 'main', crewId: 'West', revision: 1 },
  duties: [{ current: true, required: false, kind: 'Scheduled job', id: 'help', operation: 'add', status: 'Approval required',
    via: 'Alice', target: 'Blair', chat: 'Walking Group', reason: 'Earlier estimated completion', updatedAt: new Date().toISOString() }],
  responsible: 'West', chats: [{ id: 'chat', chatId: 'chat', name: 'Walking Group', origin: 'ROOT' }],
  profiles: [{ id: 'main', name: 'Default', importedFrom: 'legacy' }], members, gaps: 0 };
const data = { bots: accounts.map(a => ({ id: a.id, name: a.name, whatsAppAccountId: a.id, routes: [] })),
  accounts, profiles: [], units: { crews, managed: [unit], unassigned: [] } };

(async () => {
  const browser = await puppeteer.launch({ executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    args: ['--disable-background-networking','--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.hostname !== 'test.invalid') return req.abort();
      if (req.isNavigationRequest()) return req.respond({ contentType: 'text/html; charset=utf-8',
        body: '<html data-theme="dark"><meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<style>body{margin:0}*{box-sizing:border-box}' + css + '</style><div id="root"></div><script src="/test.js"></script></html>' });
      if (url.pathname === '/test.js') return req.respond({ contentType: 'text/javascript', body: code });
      if (url.pathname === '/api/v1/bots' && req.method() === 'POST') {
        const input = JSON.parse(req.postData());
        if (input.action !== 'appearance' || input.unitId !== unit.id || input.revision !== unit.owner.revision)
          return req.respond({ status: 409, body: 'Review the unit' });
        unit.name = input.name;
        if (input.avatar !== undefined) unit.avatar = input.avatar;
        unit.owner.revision++;
      }
      const payload = url.pathname === '/api/v1/bots' ? data : url.pathname.includes('crew.overview') ?
        { result: { crews, available: [] } } : url.pathname.includes('scopes/detail') ?
          { id: 'main', name: 'Default', kind: 'GROUP_BUNDLE' } : {};
      return req.respond({ contentType: 'application/json', body: JSON.stringify(payload) });
    });
    const open = async (path, label) => {
      await page.goto('https://test.invalid' + path);
      await page.waitForFunction(t => document.body.innerText.toLowerCase().includes(t.toLowerCase()), {}, label)
        .catch(async err => { throw Error([path, label, await page.evaluate(() => document.body.innerText.slice(0,350)), ...errors, err].join(' · ')); });
    };
    for (const width of [360,1280]) for (const theme of ['light','dark']) {
      await page.setViewport({ width, height: 820 });
      for (const [path,needle] of [['/bots','By Crew'],['/units','Hiking Club'],['/units?unitId=u','Serving bots'],
        ['/units?unitId=u&tab=coverage','Earlier estimated completion'], ['/units?unitId=u&tab=settings','Crew assistance'],
        ['/units?profileId=legacy','Bot Profiles'],['/chat','Garden, Schedule +2']]) {
        await open(path, needle);
        await page.evaluate(t => document.documentElement.dataset.theme = t, theme);
        await page.keyboard.press('Tab');
        assert(await page.evaluate(() => document.activeElement !== document.body), path);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), path);
      }
    }
    await open('/bots','Blair');
    assert(!await page.evaluate(() => document.body.innerText.includes('coverage gap')));
    const count = () => page.evaluate(() => [...document.querySelectorAll('.roster-identities')]
      .reduce((n, node) => n + (node.innerText.match(/Blair/g) || []).length, 0));
    assert.equal(await count(), 1);
    await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.innerText === 'By Crew').click());
    await open('/bots', 'Members and Assigned Management Units');
    await page.evaluate(() => document.querySelectorAll('.roster-crew details').forEach(el => el.open = true));
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.roster-crew')].filter(el => el.innerText.includes('Blair')).length), 2);
    await open('/edit','Unit name');
    await page.click('[aria-label="Unit name"]', { clickCount: 3 });
    await page.keyboard.type('New name');
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.querySelector('h2')?.textContent === 'New name');
    await open('/units','New name');
    assert.equal(unit.owner.revision, 2);
    await open('/units?unitId=u', 'Unit picture');
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 120; canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#3579ab'; ctx.fillRect(0, 0, 120, 80);
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      const files = new DataTransfer();
      files.items.add(new File([blob], 'unit.png', { type: 'image/png' }));
      const input = document.querySelector('input[aria-label="Picture"]');
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForSelector('canvas[aria-label="Picture preview"]');
    const press = label => page.evaluate(t => [...document.querySelectorAll('button')].find(el => el.innerText === t).click(), label);
    await press('Fill circle');
    await press('Apply');
    await page.waitForFunction(() => document.body.innerText.includes('Remove picture'));
    assert.match(unit.avatar, /^data:image\/jpeg;base64,\/9j\//);
    await open('/units?unitId=u', 'Remove picture');
    await press('Remove picture');
    await page.waitForFunction(() => !document.body.innerText.includes('Remove picture'));
    assert.equal(unit.avatar, null);
    assert.equal(unit.owner.revision, 4);
    assert.deepEqual(errors, []);
    console.log('Passed both themes and widths, keyboard focus, crew views, profile links, name and picture changes and contributor counts.');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
