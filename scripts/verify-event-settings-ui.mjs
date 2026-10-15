// One-off browser acceptance against the built console and an isolated in-memory
// fixture. No WhatsApp transport, real account credentials or production writes.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import puppeteer from 'puppeteer';

const require = createRequire(import.meta.url);
const pluginRoot = path.resolve(process.argv[2]);
const plugin = require(path.join(pluginRoot, 'dist/index.js')).default;
const packageManifest = require(path.join(pluginRoot, 'wa-plugin.json'));
const descriptors = require(path.join(pluginRoot, 'dist/controls.js')).eventsControls;
let config = plugin.manifest.configSchema.parse({ enabled: true });
const original = structuredClone(config);
let reads = 0;
let writes = 0;
let conflict = false;
let translationFailure = false;
const key = 'official.community-events.location.select';
const at = (value, parts) => parts.reduce((item, part) => item?.[part], value);
const controlValue = descriptor => ({ descriptor, effectiveValue: descriptor.storage.kind === 'plugin-scope-config' ? at(config, descriptor.storage.path.split('.')) : {},
  source: 'db', restartRequirement: 'NO_RESTART', redacted: false, validationWarnings: [] });
const settingsPage = { ...packageManifest.operatorConsole.pages[0], navGroup: { id: 'bot', label: 'Bot', order: 1 }, navSection: { id: 'plugins', label: 'Plugins', order: 1 } };
const manifest = { generatedAt: new Date().toISOString(), product: { name: 'WABP test', version: 'test' }, frontend: { buildId: null, stale: false },
  remote: { enabled: false, mode: 'local' }, modules: [{ id: 'events', title: 'Events', description: 'Acceptance fixture', navOrder: 1,
    permissions: ['operator_console.read', 'plugin.inspect'], actions: [], pages: [settingsPage] }] };
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
  try {
    if (url.pathname === '/api/v1/operator-console/manifest') return json(manifest);
    if (url.pathname === '/api/v1/operator-console/session') return json({ schemaVersion: 1, applicationKey: 'operator-console', origin: 'http://localhost',
      topomareUserId: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a', authorizationKind: 'machine-e2e', accountStatus: 'ACTIVE', permissions: { launch: true, full: true } });
    if (url.pathname === '/api/v1/runtime-context') return json({ bots: [{ runtimeBindingId: 'fixture-bot', label: 'Fixture bot', whatsAppAccountId: 'fixture-account',
      whatsAppSessionId: 'fixture-session', envFile: '.env.fixture', running: true, managed: true, appPort: 3000, appBaseUrl: '', task: null }], counts: { total: 1, running: 1 } });
    if (url.pathname === '/api/v1/scopes/list') return json([{ id: 'fixture-scope', name: 'Fixture community', kind: 'COMMUNITY_LIKE' }]);
    if (url.pathname === '/api/v1/whatsapp-web/status') return json({ settings: { overlayEnabled: false } });
    if (url.pathname === '/api/v1/operator-console/controls') { reads += 1; return json({ controls: descriptors.map(controlValue) }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/v1/operator-console/controls/')) {
      if (conflict) return json({ error: 'This text was edited elsewhere. Your draft has been kept.' }, 409);
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const descriptor = descriptors.find(row => row.id === decodeURIComponent(url.pathname.split('/').at(-1)));
      assert.equal(body.scopeId, 'fixture-scope'); assert.equal(body.runtimeBindingId, 'fixture-bot');
      assert.equal(body.translateFromSource, true);
      if (translationFailure) return json({ error: 'Automatic translation to pt-PT failed. Nothing was saved. Your draft is kept; retry the save.' }, 503);
      const segments = [...descriptor.storage.path.split('.'), ...(body.fieldPath ?? [])];
      assert.deepEqual(at(config, segments) ?? null, body.expectedValue);
      const next = structuredClone(config); const parent = at(next, segments.slice(0, -1)); parent[segments.at(-1)] = body.value;
      assert.equal(segments[2], 'en', 'Only the source may be edited');
      next.messages.catalogs['pt-PT'][segments[3]] = `Tradução: ${body.value}`;
      await new Promise(resolve => setTimeout(resolve, 500));
      config = plugin.manifest.configSchema.parse(next); writes += 1;
      return json(controlValue(descriptor));
    }
    if (url.pathname.endsWith('/options')) return json({ scopeId: 'fixture-scope', runtimeBindingId: 'fixture-bot', locale: 'pt-PT', childGroupOptions: [], calendarOptions: [], warnings: [] });
    if (url.pathname.includes('/calendar/')) return json({ enabled: true, exportStatus: {}, publication: { enabled: false } });
    if (url.pathname.startsWith('/api/')) return json({ events: [], permissions: [], roles: [], summary: {}, items: [] });
    const asset = url.pathname.startsWith('/assets/') ? url.pathname.slice(1) : 'index.html';
    const content = await readFile(path.resolve('dist/operator-console-client', asset));
    response.writeHead(200, { 'content-type': asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html' }); response.end(content);
  } catch (error) { json({ error: error.message }, 500); }
});
const profile = await mkdtemp(path.join(tmpdir(), 'wabp-event-settings-browser-'));
console.log(JSON.stringify({ temporaryBrowserProfile: profile }));
let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, userDataDir: profile,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error('Browser error:', error.message); });
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(`http://127.0.0.1:${server.address().port}${settingsPage.path}?scopeId=fixture-scope&runtimeBindingId=fixture-bot`, { waitUntil: 'networkidle0' });
  try { await page.waitForSelector('[role="tab"]'); }
  catch (error) { console.error(await page.$eval('body', element => element.innerText)); throw error; }
  assert.deepEqual(await page.$$eval('[role="tab"]', tabs => tabs.map(tab => tab.textContent)), ['General', 'Event profiles', 'Messages', 'Calendars', 'Events & recovery']);
  const tab = async label => { await page.evaluate(label => [...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent === label).click(), label); };
  await tab('Event profiles');
  await page.waitForFunction(() => document.body.textContent.includes('Edit in Messages'));
  await tab('Calendars');
  await page.waitForFunction(() => document.body.textContent.includes('Add calendar'));
  await tab('Messages');
  await page.waitForSelector('input[aria-label="Search messages"]');
  await page.waitForFunction(() => document.querySelector('.configured-messages-editor')?.textContent.includes('Community language'));
  assert.match(await page.$eval('.configured-messages-editor .ant-select-selection-item', element => element.textContent), /Portuguese.*\(pt-PT\)/);
  const rail = '.configured-messages-workbench > .operator-workbench-rail';
  const workspace = '.configured-messages-workbench > .operator-workbench-main';
  const list = '.configured-messages-list';
  assert.ok(await page.$eval(list, element => element.scrollHeight > element.clientHeight * 3), 'The full catalog must scroll within its own panel.');
  const assertBeside = async () => {
    const boxes = await page.evaluate(([rail, workspace]) => [rail, workspace].map(selector => {
      const box = document.querySelector(selector).getBoundingClientRect(); return { x: box.x, y: box.y, right: box.right };
    }), [rail, workspace]);
    assert.ok(boxes[1].x >= boxes[0].right && Math.abs(boxes[0].y - boxes[1].y) < 2, 'The editor must start beside the list, not below it.');
  };
  await assertBeside();
  await page.$eval(list, element => { element.scrollTop = element.scrollHeight; });
  await page.click(`${list} .ant-list-item:last-child button`);
  await assertBeside();
  await page.setViewport({ width: 1024, height: 900 });
  await assertBeside();
  await page.setViewport({ width: 390, height: 844 });
  await page.click('.configured-messages-back');
  assert.equal(await page.$eval(workspace, element => getComputedStyle(element).display), 'none');
  await page.$eval(list, element => { element.scrollTop = element.scrollHeight; });
  await page.click(`${list} .ant-list-item:last-child button`);
  await page.waitForFunction(() => document.activeElement?.classList.contains('configured-messages-editor'));
  assert.equal(await page.$eval(rail, element => getComputedStyle(element).display), 'none');
  assert.ok(await page.$eval('.configured-messages-editor', element => element.getBoundingClientRect().top <= (document.querySelector('.operator-header')?.getBoundingClientRect().bottom ?? 0) + 20), 'Mobile selection must bring the editor below the visible header.');
  await page.click('.configured-messages-back');
  await page.waitForSelector('input[aria-label="Search messages"]', { visible: true });
  await page.type('input[aria-label="Search messages"]', key);
  await page.waitForFunction(() => document.querySelectorAll('.configured-messages-list button').length === 1);
  await page.click('.configured-messages-list button');
  const editor = '.ant-tabs-tabpane-active .entity-workspace textarea';
  await page.waitForSelector(editor);
  assert.equal(await page.$eval(editor, element => element.value), original.messages.catalogs.en[key]);
  assert.equal(await page.$('input[aria-label="Message language"]'), null, 'There must be only one editable source.');
  assert.equal(writes, 0, 'Reading settings must not write configuration.');
  const initialReads = reads;
  await page.focus(editor); await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control');
  await page.type(editor, 'Confirm the location: {displayPlace}. Search: {searchQuery}.');
  await page.waitForFunction(() => document.querySelector('.ant-tabs-tabpane-active .entity-workspace [role="status"]')?.textContent === 'Saved');
  const sourceEdit = 'Confirm the location: {displayPlace}. Search: {searchQuery}.';
  assert.equal(config.messages.catalogs.en[key], sourceEdit);
  assert.equal(config.messages.catalogs['pt-PT'][key], `Tradução: ${sourceEdit}`);
  assert.equal(await page.$eval('.configured-message-translation', element => element.textContent), `Tradução: ${sourceEdit}`);
  assert.equal(reads, initialReads, 'Autosave must not reload controls.');
  assert.equal(await page.$eval(editor, element => element.selectionStart), sourceEdit.length);
  translationFailure = true;
  await page.type(editor, ' Retry this.');
  await page.waitForFunction(() => document.body.textContent.includes('Draft kept; text has not been saved'));
  assert.equal(config.messages.catalogs.en[key], sourceEdit, 'Translation failure must leave both saved texts unchanged');
  assert.equal(config.messages.catalogs['pt-PT'][key], `Tradução: ${sourceEdit}`);
  translationFailure = false;
  await page.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Retry').click());
  await page.waitForFunction(() => document.querySelector('.ant-tabs-tabpane-active .entity-workspace [role="status"]')?.textContent === 'Saved');
  assert.equal(config.messages.catalogs.en[key], `${sourceEdit} Retry this.`);
  conflict = true;
  await page.type(editor, ' My unsaved draft.');
  await page.waitForFunction(() => document.body.textContent.includes('Draft kept; text has not been saved'));
  const unsaved = await page.$eval(editor, element => element.value);
  assert.ok(unsaved.includes(' My unsaved draft.'));
  assert.equal(config.messages.catalogs.en[key], `${sourceEdit} Retry this.`);
  assert.equal(config.messages.catalogs['pt-PT'][key], `Tradução: ${sourceEdit} Retry this.`);
  await page.click('.configured-messages-back');
  await page.click('.configured-messages-list button');
  assert.equal(await page.$eval(editor, element => element.value), unsaved, 'Back navigation must preserve the local draft.');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'The mobile editor must not cause horizontal page scrolling.');
  if (process.argv[3]) await page.screenshot({ path: path.resolve(process.argv[3]) });
  await page.setViewport({ width: 1440, height: 1000 });
  await assertBeside();
  assert.equal(await page.$eval(editor, element => element.value), unsaved, 'Responsive changes must not remount the editor.');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, sections: 5, checks: ['deep link', 'profile text links', 'calendar workspace', 'single editable source', 'read-only community translation', 'bounded catalog scrolling', 'desktop and tablet side-by-side editor', 'mobile list/detail navigation', 'search', 'field autosave', 'generated translation refreshed without reload', 'translation failure and retry', 'cursor retained', 'no control reload', 'conflict draft retained', 'no mobile overflow', 'draft retained across responsive navigation'], writes }));
} catch (error) {
  const page = (await browser?.pages())?.at(-1);
  if (page && process.argv[3]) await page.screenshot({ path: path.resolve(process.argv[3]) });
  if (page) console.error(JSON.stringify({ url: page.url(), visibleText: (await page.$eval('body', element => element.innerText)).slice(-6000) }));
  throw error;
} finally {
  await browser?.close(); await new Promise(resolve => server.close(resolve)); await rm(profile, { recursive: true, force: true });
}
