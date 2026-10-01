// Exercise the operator adapter with disposable API fixtures; no live login.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const html = await readFile(process.env.CHATARCHIVE_HTML_FIXTURE, 'utf8');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? 'chromium', headless: true, args: ['--no-sandbox'] });
const requests = [];
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'en-GB' });
  page.setDefaultTimeout(30000);
  page.on('pageerror', error => errors.push(error.message));
  if (process.env.CHATARCHIVE_STATIC_DIR) await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) return route.fallback();
    const filename = path.resolve(process.env.CHATARCHIVE_STATIC_DIR, `.${url.pathname === '/' || !path.extname(url.pathname) ? '/index.html' : url.pathname}`);
    if (!filename.startsWith(path.resolve(process.env.CHATARCHIVE_STATIC_DIR) + path.sep)) return route.abort();
    try { return route.fulfill({ body: await readFile(filename), contentType: filename.endsWith('.js') ? 'text/javascript' : filename.endsWith('.css') ? 'text/css' : 'text/html' }); }
    catch { return route.fulfill({ status: 404, body: '' }); }
  });
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url());
    requests.push(url);
    const path = url.pathname;
    let body;
    if (path.endsWith('/operator-console/manifest')) body = {
      generatedAt: new Date().toISOString(), product: { name: 'Topo & Maré', version: 'fixture' }, frontend: { buildId: null, stale: false }, remote: { enabled: true, mode: 'private' },
      modules: [{ id: 'archive', title: 'Archive', permissions: ['operator_console.read'], actions: [], pages: [{ id: 'chat-archive', title: 'Chat Archive', navLabel: 'Archive', path: '/whatsapp/archive', apiPath: '/api/v1/chat/archive', renderer: 'chatArchive', runtimeContext: 'single-required' }] }]
    };
    else if (path.endsWith('/operator-console/session')) body = { schemaVersion: 1, applicationKey: 'operator-console', origin: url.origin, topomareUserId: 'fixture-owner', accountStatus: 'ACTIVE', permissions: { launch: true, full: true } };
    else if (path.endsWith('/runtime-context')) body = { bots: [{ runtimeBindingId: 'fixture-runtime', label: 'Fixture bot', whatsAppSessionId: 'fixture-session', running: true }], counts: { total: 1, running: 1 } };
    else if (path.endsWith('/notifications/summary')) body = { unreadCount: 0, totalCount: 0 };
    else if (path.endsWith('/whatsapp-web/status')) return route.fulfill({ status: 503, json: {} });
    else if (path.endsWith('/archive/chats')) body = { schemaVersion: 1, items: [{ id: 'fixture@g.us', title: 'Retired expedition', kind: 'group', retired: true, messageCount: 101, firstMessageAt: null, lastMessageAt: null }], pageInfo: { nextCursor: null, hasNextPage: false } };
    else if (path.endsWith('/archive/view')) body = { schemaVersion: 1, html: url.searchParams.get('cursor') === 'page3' ? '<!doctype html><p>Oldest retained message</p>' : url.searchParams.has('cursor') ? '<!doctype html><p>Earlier retained message</p>' : html, pageInfo: { nextCursor: url.searchParams.get('cursor') === 'page3' ? null : url.searchParams.has('cursor') ? 'page3' : 'page2', hasNextPage: url.searchParams.get('cursor') !== 'page3' } };
    else if (path.endsWith('/chat/archive') || path.endsWith('/groups/tree')) body = { policy: {}, chats: [], historyCandidates: [], results: [], groups: [] };
    else throw Error(`Unexpected fixture path ${path}`);
    return route.fulfill({ json: body });
  });
  await page.goto(`${process.env.ARCHIVE_OPERATOR_BROWSER_URL ?? 'http://127.0.0.1:4177'}/whatsapp/archive`);
  await page.getByRole('button', { name: /Retired expedition/ }).click();
  const reader = page.frameLocator('iframe.rich-history');
  await reader.getByText('Our retained conversation', { exact: true }).waitFor();
  assert(requests.some(url => url.pathname.endsWith('/archive/view') && url.searchParams.get('pageSize') === '50' && url.searchParams.get('order') === 'desc'));
  assert(!requests.some(url => url.pathname.endsWith('/chat/archive') || url.pathname.endsWith('/archive-export')), 'browsing must not load maintenance or full exports');
  await reader.getByRole('link', { name: 'Media (1)', exact: true }).click();
  await reader.locator('.media-grid-preview img').waitFor();
  assert(await reader.locator('.media-grid-preview img').evaluate(img => img.complete && img.naturalWidth > 0));
  await page.getByRole('button', { name: 'Next: older messages', exact: true }).first().click();
  await reader.getByText('Earlier retained message').waitFor();
  await page.getByRole('button', { name: 'Next: older messages', exact: true }).first().click();
  await reader.getByText('Oldest retained message').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('page'), '3');
  await page.reload();
  await reader.getByText('Oldest retained message').waitFor();
  await page.getByRole('button', { name: 'Previous', exact: true }).first().click();
  await reader.getByText('Earlier retained message').waitFor();
  await page.getByRole('button', { name: 'Previous', exact: true }).first().click();
  await reader.getByText('Our retained conversation', { exact: true }).waitFor();
  await page.getByRole('combobox', { name: 'Message order', exact: true }).press('ArrowDown');
  await page.getByTitle('Oldest first', { exact: true }).click();
  await reader.getByText('Our retained conversation', { exact: true }).waitFor();
  assert(requests.some(url => url.pathname.endsWith('/archive/view') && url.searchParams.get('order') === 'asc' && !url.searchParams.has('cursor')));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(350);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile must not overflow');
  const mobileReader = await page.locator('.archive-layout.archive-reading').evaluate(layout => {
    const bounds = layout.getBoundingClientRect();
    const frame = layout.querySelector('iframe.rich-history')?.getBoundingClientRect();
    return { position: getComputedStyle(layout).position, top: bounds.top, bottom: bounds.bottom, width: bounds.width, frameHeight: frame?.height ?? 0, viewportHeight: innerHeight, viewportWidth: innerWidth, scrollLocked: getComputedStyle(document.documentElement).overflow === 'hidden' };
  });
  assert.equal(mobileReader.position, 'fixed');
  assert(mobileReader.top <= 1 && mobileReader.bottom >= mobileReader.viewportHeight - 1, 'mobile reader must fill the viewport');
  assert(mobileReader.width <= mobileReader.viewportWidth, 'mobile reader must fit horizontally');
  assert(mobileReader.frameHeight >= mobileReader.viewportHeight * .5, 'messages must receive at least half the mobile viewport');
  assert.equal(mobileReader.scrollLocked, true);
  await page.locator('.archive-back').click();
  await page.getByRole('combobox', { name: 'Language / Idioma', exact: true }).press('ArrowDown');
  await page.getByTitle('Português', { exact: true }).click();
  await page.getByRole('button', { name: /Retired expedition/ }).click();
  await page.getByRole('button', { name: 'Descarregar', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Operator archive browser passed: bounded adapter, thumbnails, order, paging, mobile and Portuguese.');
} finally { await browser.close(); }
