import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { OperatorConsoleAuth, TOPOMARE_CSRF_COOKIE, TOPOMARE_SESSION_COOKIE } from '../src/platform/operatorConsole/auth';
import { loadOperatorConsoleConfig, WABP_CONSOLE_CANONICAL_ORIGIN, OPERATOR_CONSOLE_SESSION_URL } from '../src/platform/operatorConsole/config';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { OperatorConsoleWhatsAppWebSessionService } from '../src/platform/operatorConsole/whatsappWebSessionService';
import { runWebCompatibilitySuite, webCompatibilitySuites } from '../src/platform/webCompatibility/suites';

// The fixture runs on the WhatsApp origin. All Chromium requests outside the
// fixture are blocked. Only the central session projection and database are doubles.
const documentBody = `<!doctype html><style>html,body {margin:0} textarea {width:95vw;height:80vh}</style>
<textarea aria-label="Compose" autofocus></textarea><input type="file" id="upload">
<script>localStorage.visits=String(Number(localStorage.visits||0)+1)</script>`;
const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'];
async function journey() {
  const root = await mkdtemp(path.join(tmpdir(), 'wabp-runtime-test-'));
  const staticDir = path.join(root, 'dist/operator-console-client');
  const session = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const config = loadOperatorConsoleConfig({ repoRoot: root, env: {
    TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: randomUUID(), TOPOMARE_OPERATOR_CONSOLE_ORIGIN: WABP_CONSOLE_CANONICAL_ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL
  } });
  const auth = new OperatorConsoleAuth(config, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('cookie'), TOPOMARE_SESSION_COOKIE + '=' + session);
    return Response.json({ schemaVersion: 1, applicationKey: 'operator-console', origin: config.publicOrigin,
      topomareUserId: config.ownerTopomareUserId, authorizationKind: 'owner', accountStatus: 'ACTIVE',
      permissions: { launch: true, full: true } }, { headers: { 'cache-control': 'no-store' } });
  });
  const db = {
    whatsAppSession: { findUnique: async ({ where }: { where: { id: string } }) => {
      assert.ok(['fixture-a', 'fixture-b'].includes(where.id));
      return { localAuthPath: path.join(root, where.id), account: null };
    } },
    auditLog: { create: async () => ({}) }, botSetting: { findUnique: async () => null }
  };
  let remote!: Page;
  const service = new OperatorConsoleWhatsAppWebSessionService(config, db as never, {
    async launch(options) {
      const browser = await puppeteer.launch({ ...options, args: [...args, '--host-resolver-rules=MAP * ~NOTFOUND'] });
      try {
        [remote] = await browser.pages() as [Page];
        await remote.setRequestInterception(true);
        remote.on('request', request => {
          if (request.url() === 'https://web.whatsapp.com/' && request.isNavigationRequest()) {
            void request.respond({ contentType: 'text/html', body: documentBody });
          } else void request.abort();
        });
        return browser;
      } catch (error) { await browser.close(); throw error; }
    }
  });
  const server = createOperatorConsoleServer({ config, auth, registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
    accountRuntimes: {} as never, operations: { webCompatibilityTarget: async () => ({ targets: [] }) } as never, whatsappWeb: service });
  let client: Browser | undefined;
  try {
    await mkdir(staticDir, { recursive: true });
    await build({ entryPoints: ['tests/fixtures/whatsapp-web-runtime.tsx'], bundle: true, platform: 'browser', format: 'iife',
      jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, outfile: path.join(staticDir, 'fixture.js') });
    await writeFile(path.join(staticDir, 'fixture.css'), await readFile('src/platform/operatorConsole/client/src/styles.css'));
    await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>');
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    config.publicOrigin = origin;
    config.allowedOrigins = [origin];
    assert.equal((await fetch(origin + '/api/v1/whatsapp-web/status')).status, 401);
    client = await puppeteer.launch({ args, headless: true, userDataDir: path.join(root, 'operator') });
    await client.setCookie(...[[TOPOMARE_SESSION_COOKIE, session], [TOPOMARE_CSRF_COOKIE, csrf]].map(([name, value]) => ({
      name: name!, value: value!, domain: '127.0.0.1', path: '/', secure: true, httpOnly: name === TOPOMARE_SESSION_COOKIE
    })));
    async function surface(page: Page, account: string, overlay = false) {
      await page.goto(origin + (overlay ? '/other' : '/platform/whatsapp-web') + '?account=' + account);
      if (overlay) await page.locator('[aria-label="Open WhatsApp Web overlay"]').click();
      await page.waitForSelector('img.whatsapp-web-frame[src^="data:image/jpeg"]');
    }
    async function mode(page: Page, label: string) {
      const menu = await page.$('[aria-label^="WhatsApp interaction mode:"]');
      if (menu) { await menu.click(); await page.locator('::-p-text(' + label + ')').click(); }
      else await page.locator('.ant-segmented ::-p-text(' + label + ')').click();
    }
    const page = await client.newPage();
    await page.setViewport({ width: 1280, height: 820 });
    await surface(page, 'fixture-a');
    await mode(page, 'Interact');
    await page.waitForSelector('.whatsapp-web-frame-shell.interactive');
    await page.keyboard.type('native fixture');
    await remote.waitForFunction(() => document.querySelector('textarea')?.value === 'native fixture');
    const overlay = await client.newPage();
    await overlay.setViewport({ width: 390, height: 740, isMobile: true, hasTouch: true });
    await surface(overlay, 'fixture-a', true);
    await mode(overlay, 'Interact');
    await overlay.waitForSelector('.whatsapp-web-frame-shell.interactive');
    await page.waitForSelector('.whatsapp-web-frame-shell:not(.interactive)');
    await mode(overlay, 'Locked');
    await overlay.waitForSelector('.whatsapp-web-frame-shell:not(.interactive)');
    await overlay.close();
    await surface(page, 'fixture-b');
    assert.equal(await remote.evaluate(() => localStorage.visits), '1');
    await surface(page, 'fixture-a');
    assert.equal(await remote.evaluate(() => localStorage.visits), '2');
    console.log('Passed authenticated page, overlay, input, handoff, lock, account switch and profile reuse.');
  } finally {
    try { await client?.close(); await service.shutdown(); await server.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
async function main() {
  if (!process.argv.includes('--journey')) {
    for (const key of ['viewer contracts', 'keyboard', 'compact layout', 'touch', 'files and clipboard', 'workspace', 'Back navigation']) {
      assert.ok(await runWebCompatibilitySuite(webCompatibilitySuites[key]!, AbortSignal.timeout(150_000)), key);
    }
  }
  await journey();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
