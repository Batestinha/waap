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
require('tsx/cjs');
const { pluginPackageModuleManifest } = require('../src/platform/operatorConsole/pluginPackagePages.ts');
const { pluginOperatorConsoleMetadataSchema } = require('../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata.ts');
const pluginRoot = path.resolve(process.argv[2]);
const plugin = require(path.join(pluginRoot, 'dist/index.js')).default;
const packageManifest = require(path.join(pluginRoot, 'wa-plugin.json'));
const metadata = pluginOperatorConsoleMetadataSchema.parse(packageManifest.operatorConsole);
const descriptors = require(path.join(pluginRoot, 'dist/controls.js')).eventsControls.filter(row => row.storage.path !== 'timezone');
let config = plugin.manifest.configSchema.parse({ enabled: true });
const original = structuredClone(config);
let reads = 0, writes = 0, conflict = false, translationFailure = false;
const key = 'official.community-events.location.select';
const at = (value, parts) => parts.reduce((item, part) => item?.[part], value);
const controlValue = descriptor => ({ descriptor, effectiveValue: descriptor.storage.kind === 'plugin-scope-config' ? at(config, descriptor.storage.path.split('.')) : {},
  source: 'db', restartRequirement: 'NO_RESTART', redacted: false, validationWarnings: [] });
const module = pluginPackageModuleManifest({ pluginId: packageManifest.pluginId, pluginName: packageManifest.name,
  pluginDescription: packageManifest.description, operatorConsole: metadata, scopeClock: packageManifest.scopeClock });
const simpleDescriptor = { ...descriptors[0], id: 'plugin.example.simple.label', label: 'Display label', section: 'General',
  storage: { kind: 'plugin-scope-config', pluginId: 'example.simple', path: 'label' }, schema: { type: 'string' },
  ui: { widget: 'text', helpText: 'A simple setting.' }, dangerous: false };
const simpleModule = pluginPackageModuleManifest({ pluginId: 'example.simple', pluginName: 'Simple Plugin', pluginDescription: 'Simple plugin fixture',
  operatorConsole: pluginOperatorConsoleMetadataSchema.parse({ configPaths: ['label'], controls: [{ ...Object.fromEntries(
    ['id','label','description','section','order','schema','ui','dangerous','sensitivity'].map(k => [k, simpleDescriptor[k]])), path: 'label' }] }) });
const settingsPage = module.pages[0];
const manifest = { generatedAt: new Date().toISOString(), product: { name: 'WABP test', version: 'test' }, frontend: { buildId: null, stale: false },
  remote: { enabled: false, mode: 'local' }, modules: [module, simpleModule] };
function translateChanged(value, previous) {
  if (value && typeof value === 'object' && value.$text) {
    if (value.$text[value.defaultLocale] !== previous?.$text?.[value.defaultLocale]) value.$text['pt-PT'] = `Tradução: ${value.$text[value.defaultLocale]}`;
  } else if (Array.isArray(value)) value.forEach((row, i) => translateChanged(row, previous?.find?.(old => old.id && old.id === row.id || old.key && old.key === row.key) ?? previous?.[i]));
  else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) translateChanged(child, previous?.[key]);
}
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
    if (url.pathname === '/api/v1/operator-console/controls') {
      reads += 1;
      return json({ locale: 'pt-PT', controls: url.searchParams.get('pluginId') === 'example.simple'
        ? [{ ...controlValue(simpleDescriptor), effectiveValue: 'Example value' }] : descriptors.map(controlValue) });
    }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/v1/operator-console/controls/')) {
      if (conflict) return json({ error: 'This text was edited elsewhere. Your draft has been kept.' }, 409);
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const descriptor = descriptors.find(row => row.id === decodeURIComponent(url.pathname.split('/').at(-1)));
      assert.equal(body.scopeId, 'fixture-scope'); assert.equal(body.runtimeBindingId, 'fixture-bot');
      if (translationFailure) return json({ error: 'Automatic translation failed. Nothing was saved. Your draft is kept.' }, 503);
      const segments = [...descriptor.storage.path.split('.'), ...(body.fieldPath ?? [])];
      assert.deepEqual(at(config, segments) ?? null, body.expectedValue);
      const next = structuredClone(config); at(next, segments.slice(0, -1))[segments.at(-1)] = body.value;
      let normalized = plugin.manifest.configSchema.parse(next);
      if (segments[0] === 'messages') { assert.equal(segments[2], 'en'); normalized.messages.catalogs['pt-PT'][segments[3]] = `Tradução: ${body.value}`; }
      else translateChanged(normalized, config);
      await new Promise(resolve => setTimeout(resolve, 500));
      config = plugin.manifest.configSchema.parse(normalized); writes += 1;
      return json(controlValue(descriptor));
    }
    if (url.pathname.endsWith('/options')) return json({ scopeId: 'fixture-scope', runtimeBindingId: 'fixture-bot', locale: 'pt-PT', childGroupOptions: [], calendarOptions: [], warnings: [] });
    if (url.pathname.includes('/calendar/')) return json({ enabled: true, exportStatus: {}, publication: { enabled: false } });
    if (url.pathname.startsWith('/api/')) return json({ events: [], permissions: [], roles: [], summary: {}, items: [] });
    const asset = url.pathname.startsWith('/assets/') ? url.pathname.slice(1) : 'index.html';
    const content = await readFile(path.resolve('dist/operator-console-client', asset));
    response.writeHead(200, { 'content-type': asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html' }); response.end(content);
  } catch (error) { console.error('Fixture error:', error.message); json({ error: error.message }, 500); }
});
const profile = await mkdtemp(path.join(tmpdir(), 'wabp-plugin-settings-browser-'));
console.log(JSON.stringify({ temporaryBrowserProfile: profile }));
let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, userDataDir: profile,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage(); const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error('Browser error:', error.message); });
  page.on('console', event => { if (event.type() === 'error') console.error('Browser console:', event.text().slice(0, 400)); });
  page.setDefaultTimeout(20000);
  const base = `http://127.0.0.1:${server.address().port}`;
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(`${base}/plugins/community-events/settings?scopeId=fixture-scope&runtimeBindingId=fixture-bot`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[role="tab"]');
  assert.match(page.url(), /bot\/plugins\/official.community-events\/settings/);
  assert.deepEqual(await page.$$eval('[role="tab"]', tabs => tabs.map(tab => tab.textContent)), ['General', 'Event profiles', 'Calendars', 'Events & recovery']);
  const tab = async label => page.evaluate(label => [...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent === label).click(), label);
  // Condition-only variables must be declared by the package too. These title
  // defaults use startTime only in an if, rather than as an interpolated value.
  for (const kind of ['poll', 'group']) {
    const titleKey = `official.community-events.profile.climbing.${kind}.titleTemplate`;
    await page.goto(`${base}/bot/plugins/official.community-events/settings?scopeId=fixture-scope&runtimeBindingId=fixture-bot&section=event-profiles&text=${titleKey}`, { waitUntil: 'networkidle0' });
    const root = `[id="text-${titleKey}"]`;
    await page.waitForSelector(`${root} textarea`, { visible: true });
    assert.equal(await page.$eval(`${root} textarea`, element => element.value), original.messages.catalogs.en[titleKey]);
    assert.equal(await page.$eval(root, element => element.textContent.includes('Template needs attention')), false);
    assert.match(await page.$eval(`${root} .guided-template-preview`, element => element.textContent), /\[hour\]h\[minute\]/);
    await page.click(`${root} .guided-template-preview input[type="checkbox"]`);
    await page.waitForFunction(selector => !document.querySelector(selector).textContent.includes('[hour]h[minute]'), {}, `${root} .guided-template-preview`);
    assert.match(await page.$eval(`${root} .guided-template-preview`, element => element.textContent), /Preview: \[style\] in \[place\]/);
    assert.equal(writes, 0, 'Changing a preview scenario must not save configuration.');
  }
  await tab('Event profiles');
  await page.waitForSelector('textarea[aria-label="Profile label"]');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('Edit in Messages')), false);
  assert.equal(writes, 0, 'Reading settings must not write configuration.');
  const replace = async (selector, text) => { await page.focus(selector); await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control'); await page.type(selector, text); };
  await replace('textarea[aria-label="Profile label"]', 'Inline event profile');
  await page.waitForFunction(() => !document.body.textContent.includes('Saving profile changes'));
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.equal(config.eventProfiles[0].label.$text.en, 'Inline event profile');
  assert.equal(config.eventProfiles[0].label.$text['pt-PT'], 'Tradução: Inline event profile');
  // Workspace search must reveal a shared reply inside its behavior section.
  const search = 'input[aria-label="Search plugin settings"]';
  await tab('General');
  await page.type(search, 'Inline event profile');
  await page.waitForSelector('.ant-select-item-option'); await page.click('.ant-select-item-option');
  await page.waitForSelector('textarea[aria-label="Profile label"]', { visible: true });
  assert.match(new URL(page.url()).searchParams.get('text'), /^field:/);
  await page.type(search, key);
  await page.waitForSelector('.ant-select-item-option'); await page.click('.ant-select-item-option');
  const editor = `[id="text-${key}"] textarea`;
  await page.waitForSelector(editor, { visible: true });
  assert.equal(await page.$eval(editor, element => element.value), original.messages.catalogs.en[key]);
  const initialReads = reads;
  const source = 'Confirm the location: {displayPlace}. Search: {searchQuery}.';
  await replace(editor, source);
  await page.evaluate(selector => { window.fixtureEditor = document.querySelector(selector); }, editor);
  await page.waitForFunction(key => document.getElementById(`text-${key}`)?.querySelector('[role="status"]')?.textContent === 'Saved', {}, key);
  assert.equal(config.messages.catalogs.en[key], source);
  assert.equal(config.messages.catalogs['pt-PT'][key], `Tradução: ${source}`);
  assert.equal(reads, initialReads, 'Autosave must not reload controls.');
  assert.equal(await page.$eval(editor, element => element.selectionStart), source.length);
  assert.ok(await page.$eval(editor, element => window.fixtureEditor === element), 'Autosave must retain the editor node.');
  translationFailure = true; await page.type(editor, ' Retry this.');
  await page.waitForFunction(() => document.body.textContent.includes('Draft kept; text has not been saved'));
  assert.equal(config.messages.catalogs.en[key], source);
  translationFailure = false;
  await page.evaluate(key => [...document.getElementById(`text-${key}`).querySelectorAll('button')].find(button => button.textContent === 'Retry').click(), key);
  await page.waitForFunction(key => document.getElementById(`text-${key}`)?.querySelector('[role="status"]')?.textContent === 'Saved', {}, key);
  conflict = true; await page.type(editor, ' My draft.');
  await page.waitForFunction(() => document.body.textContent.includes('Draft kept; text has not been saved'));
  const draft = await page.$eval(editor, element => element.value);
  await tab('General'); await tab('Event profiles');
  assert.equal(await page.$eval(editor, element => element.value), draft);
  assert.equal(config.messages.catalogs.en[key], `${source} Retry this.`);
  await page.setViewport({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile settings must not overflow.');
  if (process.argv[3]) await page.screenshot({ path: path.resolve(process.argv[3]) });
  conflict = false;
  await page.setViewport({ width: 1440, height: 1000 });
  // Sidebar entries carry the same community into unrelated plugin settings.
  await page.evaluate(() => [...document.querySelectorAll('.ant-menu-item')].find(item => item.textContent === 'Simple Plugin').click());
  await page.waitForFunction(() => location.pathname.includes('example.simple'));
  await page.waitForFunction(() => document.body.textContent.includes('Display label'));
  assert.equal(new URL(page.url()).searchParams.get('scopeId'), 'fixture-scope');
  assert.equal(await page.$('.ant-drawer-open'), null);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, sections: 4, checks: ['generated sidebar pages', 'legacy URL redirect', 'condition-only title variables and previews', 'inline profile text', 'automatic translation', 'search to profile field', 'search to feature reply', 'no read mutations', 'no autosave reload', 'cursor and editor identity retained', 'translation failure and retry', 'conflict draft retained across tabs', 'mobile layout', 'scope preserved between plugins'], writes }));
} catch (error) {
  console.error('Acceptance failed:', error.message);
  const page = (await browser?.pages())?.at(-1);
  if (page && process.argv[3]) await page.screenshot({ path: path.resolve(process.argv[3]) });
  if (page) console.error(JSON.stringify({ url: page.url(), visibleText: (await page.$eval('body', element => element.innerText)).slice(-5000) }));
  throw error;
} finally {
  await browser?.close(); await new Promise(resolve => server.close(resolve)); await rm(profile, { recursive: true, force: true });
}
