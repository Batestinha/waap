// Browser acceptance for the shared legacy-plugin/platform message editor.
// Uses the built console and an isolated fixture; never sends WhatsApp messages.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import puppeteer from 'puppeteer';
const require = createRequire(import.meta.url);
require('tsx/cjs');
const { messageCatalogControl } = require('../src/platform/operatorConsole/controlCatalog/messageCatalogControls.ts');
const { seedMessageCatalog, messageTextDefinitions } = require('../src/platform/i18n/messageCatalogs.ts');
const { pluginPackageModuleManifest } = require('../src/platform/operatorConsole/pluginPackagePages.ts');
const { pluginOperatorConsoleMetadataSchema } = require('../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata.ts');
const { CORE_EN_MESSAGES } = require('../src/platform/i18n/defaultCatalog.ts');
const pluginId = 'example.legacy';
const key = `${pluginId}.hello`;
const defaults = { [key]: 'Hello {name}.', [`${pluginId}.other`]: 'Another current reply.' };
const controls = [messageCatalogControl(pluginId, pluginId), messageCatalogControl('core')];
const states = new Map(controls.map(descriptor => {
  const core = descriptor.storage.namespace === 'core';
  const source = core ? CORE_EN_MESSAGES : defaults;
  descriptor.ui.textDefinitions = messageTextDefinitions(descriptor.storage.namespace, source);
  return [descriptor.id, { descriptor, effectiveValue: seedMessageCatalog(descriptor.storage.namespace, { en: source, 'pt-PT': core ? {} : { [key]: 'Olá {name}.' } }),
    source: 'db', restartRequirement: 'NO_RESTART', redacted: false, validationWarnings: [] }];
}));
const pluginModule = pluginPackageModuleManifest({ pluginId, pluginName: 'Legacy plugin', pluginDescription: 'Fixture plugin',
  messageNamespace: pluginId, operatorConsole: pluginOperatorConsoleMetadataSchema.parse({}) });
const corePage = { ...pluginModule.pages[0], id: 'platform-messages', title: 'Bot messages', path: '/runtime/messages', routeAliases: [],
  rendererOptions: { pluginId: 'core', allowAccountDefault: true } };
const manifest = { generatedAt: new Date().toISOString(), product: { name: 'WABP test', version: 'test' }, frontend: { buildId: null, stale: false },
  remote: { enabled: false, mode: 'local' }, modules: [pluginModule, { ...pluginModule, id: 'platform', pages: [corePage] }] };
let reads = 0, writes = 0, conflict = false, failure = false;
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
  try {
    if (url.pathname.endsWith('/operator-console/manifest')) return json(manifest);
    if (url.pathname.endsWith('/operator-console/session')) return json({ schemaVersion: 1, applicationKey: 'operator-console', origin: 'http://localhost',
      topomareUserId: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a', authorizationKind: 'machine-e2e', accountStatus: 'ACTIVE', permissions: { launch: true, full: true } });
    if (url.pathname === '/api/v1/runtime-context') return json({ bots: [{ runtimeBindingId: 'fixture-bot', label: 'Fixture bot', whatsAppAccountId: 'fixture-account',
      whatsAppSessionId: 'fixture-session', envFile: '.env.fixture', running: true, managed: true, appPort: 3000, appBaseUrl: '', task: null }], counts: { total: 1, running: 1 } });
    if (url.pathname === '/api/v1/scopes/list') return json([{ id: 'fixture-scope', name: 'Fixture community', kind: 'COMMUNITY_LIKE' }]);
    if (url.pathname === '/api/v1/whatsapp-web/status') return json({ settings: { overlayEnabled: false } });
    if (url.pathname.endsWith('/operator-console/controls')) {
      reads += 1;
      return json({ locale: 'pt-PT', controls: [...states.values()].filter(state => (state.descriptor.storage.pluginId ?? state.descriptor.storage.namespace) === url.searchParams.get('pluginId')) });
    }
    if (request.method === 'PATCH' && url.pathname.includes('/operator-console/controls/')) {
      if (conflict) return json({ error: 'Edited elsewhere. Draft kept.' }, 409);
      if (failure) return json({ error: 'Translation unavailable. Nothing was saved.' }, 503);
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const state = states.get(decodeURIComponent(url.pathname.split('/').at(-1)));
      assert.equal(body.runtimeBindingId, 'fixture-bot');
      assert.equal(body.fieldPath[0], 'catalogs'); assert.equal(body.fieldPath[1], 'en');
      const messageKey = body.fieldPath[2];
      assert.equal(state.effectiveValue.catalogs.en[messageKey], body.expectedValue);
      await new Promise(resolve => setTimeout(resolve, 300));
      state.effectiveValue.catalogs.en[messageKey] = body.value;
      state.effectiveValue.catalogs['pt-PT'][messageKey] = `Tradução: ${body.value}`;
      writes += 1;
      return json(state);
    }
    if (url.pathname.startsWith('/api/')) return json({ events: [], permissions: [], roles: [], summary: {}, items: [] });
    const asset = url.pathname.startsWith('/assets/') ? url.pathname.slice(1) : 'index.html';
    const content = await readFile(path.resolve('dist/operator-console-client', asset));
    response.writeHead(200, { 'content-type': asset.endsWith('.js') ? 'text/javascript' : asset.endsWith('.css') ? 'text/css' : 'text/html' }); response.end(content);
  } catch (error) { json({ error: error.message }, 500); }
});
const profile = await mkdtemp(path.join(tmpdir(), 'wabp-message-catalog-browser-'));
console.log(JSON.stringify({ temporaryBrowserProfile: profile }));
let browser;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, userDataDir: profile,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(30000);
  const base = `http://127.0.0.1:${server.address().port}`;
  const editor = '.configured-messages-editor textarea';
  const replace = async text => { await page.focus(editor); await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control'); await page.type(editor, text); };
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(`${base}${pluginModule.pages[0].path}?scopeId=fixture-scope&runtimeBindingId=fixture-bot`, { waitUntil: 'networkidle0' });
  await page.waitForSelector(editor);
  assert.equal(await page.$eval(editor, element => element.value), defaults[key]);
  assert.equal(writes, 0);
  assert.match(await page.$eval('.configured-message-translation', element => element.textContent), /Olá/);
  const initialReads = reads;
  await replace('Welcome {name}.');
  await page.waitForFunction(() => document.querySelector('.configured-message-translation').textContent.includes('Tradução: Welcome'));
  assert.equal(await page.$eval(editor, element => document.activeElement === element), true, 'Save must preserve focus');
  assert.equal(reads, initialReads, 'Save must not reload controls');
  assert.equal(writes, 1);
  conflict = true;
  await replace('Keep this unsaved draft {name}.');
  await page.waitForFunction(() => document.body.textContent.includes('Draft kept; text has not been saved'));
  assert.equal(await page.$eval(editor, element => element.value), 'Keep this unsaved draft {name}.');
  assert.equal(states.get(controls[0].id).effectiveValue.catalogs.en[key], 'Welcome {name}.');
  conflict = false;
  await page.goto(`${base}/runtime/messages?runtimeBindingId=fixture-bot`, { waitUntil: 'networkidle0' });
  await page.waitForSelector(editor);
  assert.equal(await page.$eval(editor, element => element.value), Object.values(CORE_EN_MESSAGES)[0]);
  assert.match(await page.$eval('.ant-select-selection-item', element => element.textContent), /./);
  const coreState = states.get('runtime.messages.core').effectiveValue;
  assert.equal(Object.keys(coreState.catalogs.en).length, Object.keys(CORE_EN_MESSAGES).length);
  assert.equal(Object.values(coreState.catalogs.en).filter(value => !value.trim()).length, 0);
  failure = true;
  await replace('A temporary source draft.');
  await page.waitForFunction(() => document.body.textContent.includes('Translation unavailable'));
  assert.equal(coreState.catalogs.en[`core.${Object.keys(CORE_EN_MESSAGES)[0]}`], Object.values(CORE_EN_MESSAGES)[0]);
  await page.setViewport({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'Mobile page must fit');
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, sourceFieldsPopulated: true, platformMessages: Object.keys(CORE_EN_MESSAGES).length, autosave: true, draftsPreserved: true, mobile: true }));
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); await rm(profile, { recursive: true, force: true }); }
