const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wabp-source-language-'));
(async () => {
  let browser;
  try {
    require('esbuild').buildSync({ entryPoints: ['tests/fixtures/configured-source-language.tsx'], bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, outfile: path.join(root, 'client.js') });
    browser = await require('puppeteer').launch({ headless: true, userDataDir: path.join(root, 'profile'), executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 800, height: 700 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request', request => void request.respond(new URL(request.url()).pathname === '/client.js'
      ? { contentType: 'application/javascript', body: fs.readFileSync(path.join(root, 'client.js')) }
      : { contentType: 'text/html', body: '<!doctype html><div id="root"></div><script src="/client.js"></script>' }));
    await page.goto('http://127.0.0.1:18766', { waitUntil: 'networkidle0' });
    await page.waitForSelector('[aria-label="Original language"]');
    const original = await page.$eval('textarea', node => node.value);
    async function chooseFrench() {
      await page.click('[aria-label="Original language"]');
      const option = '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option[title="French (fr)"]';
      await page.waitForSelector(option, { visible: true });
      await page.click(option);
    }
    await page.evaluate(() => { fixture.fail = true; });
    await chooseFrench();
    await page.waitForFunction(() => document.body.textContent.includes('Original language was not saved'));
    assert.equal(await page.$eval('output', node => node.textContent), 'en');
    assert.equal(await page.$eval('textarea', node => node.value), original);
    await page.evaluate(() => { fixture.fail = false; });
    await chooseFrench();
    await page.waitForFunction(() => document.querySelector('output').textContent === 'fr');
    assert.equal(await page.$eval('textarea', node => node.value), original);
    assert.equal(await page.evaluate(() => fixture.config.profiles[0].hint.$text.fr), original);
    const request = await page.evaluate(() => fixture.requests.at(-1));
    assert.deepEqual(request.fieldPath, [0, 'hint', '$text', 'en']);
    assert.deepEqual(request.fieldGuards, [{ path: [0, 'id'], expectedValue: 'trip' }]);
    assert.equal(request.sourceLocale, 'fr');
    assert.equal(request.value, original);
    assert.equal(request.expectedValue, original);
    assert.equal(await page.evaluate(() => document.body.textContent.includes('The community uses your original wording unchanged.')), true);
    await page.click('.ant-collapse-header');
    assert.equal(await page.$eval('[aria-label="Translation preview language"]', node => node.closest('.ant-select').textContent.includes('English')), true);
    await page.type('textarea', ' draft');
    assert.equal(await page.$eval('[aria-label="Original language"]', node => node.closest('.ant-select').classList.contains('ant-select-disabled')), true);
    assert.deepEqual(errors, []);
    console.log('PASS: original language correction, unchanged source, preview, failed save, stable field guard, and draft protection');
  } finally {
    if (browser) await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
