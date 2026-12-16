import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const consoleOrigin = 'https://wabp.topomare.de';
const issuer = 'https://auth.topomare.de/realms/topomare';
const identityOrigin = new URL(issuer).origin;
const output = '/out';
const targets = [
  { name: 'roles', path: '/bot/access', selector: '.access-page dt', api: '/api/v1/permissions' },
  { name: 'plugins', path: '/plugins/waaps', selector: '.plugin-store-grid .plugin-store-identity h4', api: '/api/v1/plugin-store' }
];

// A reviewed, read-only scope can be mounted with the probe after the consolidation release.
const settingsScope = await readFile('/probe/settings-scope.txt', 'utf8').then(raw => raw.trim()).catch(error => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
});
if (settingsScope !== undefined) {
  assert.match(settingsScope, /^[a-zA-Z0-9_-]{1,80}$/);
  targets.push({ name: 'settings',
    path: '/bot/plugins/official.admin-assistant/settings?' + new URLSearchParams({ scopeId: settingsScope }),
    selector: '[data-ui=descriptions] [data-ui=descriptions-label]', api: '/api/v1/plugin-store' });
}

function currentTotp(seed) {
  assert.match(seed, /^[A-Z2-7]{32}$/);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...seed].map(letter => alphabet.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const secret = Buffer.from(bits.match(/.{8}/g).map(byte => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const number = digest.readUInt32BE(digest[digest.length - 1] & 15) & 0x7fffffff;
  return String(number % 1000000).padStart(6, '0');
}

function checkLoginOrigin(page) {
  const url = new URL(page.url());
  assert.equal(url.origin, identityOrigin);
  assert.ok(url.pathname.startsWith('/realms/topomare/'));
}

async function signIn(page) {
  const credential = JSON.parse(await readFile('/run/private/credentials/wabp_monitor.json', 'utf8'));
  assert.equal(credential.issuer, issuer);
  assert.match(credential.username, /^rockdev-e2e-[a-f0-9]{8}-wabp-monitor$/);
  await page.goto(consoleOrigin + '/api/v1/auth/login?returnTo=%2Fbot%2Faccess&locale=en', { waitUntil: 'domcontentloaded' });
  await page.locator('#username').waitFor();
  checkLoginOrigin(page);
  await page.locator('#username').fill(credential.username);
  await page.locator('#password').fill(credential.password);
  await page.locator('#kc-login').click();
  await page.locator('#topomare-mfa-select-form').waitFor();
  checkLoginOrigin(page);
  await page.locator('input[name="method"][value="totp"]').check();
  await page.locator('#topomare-mfa-continue').click();
  await page.locator('#topomare-mfa-code').waitFor();
  checkLoginOrigin(page);
  const elapsed = Date.now() % 30000;
  if (elapsed > 20000) await delay(30200 - elapsed);
  await page.locator('#topomare-mfa-code').fill(currentTotp(credential.totpSeed));
  await page.locator('#topomare-mfa-verify').click();
  await page.waitForURL(url => url.origin === consoleOrigin);
  const session = await page.evaluate(async () => {
    const response = await fetch('/api/v1/operator-console/session');
    const { authorizationKind, permissions } = await response.json();
    return { status: response.status, authorizationKind, full: permissions?.full, launch: permissions?.launch };
  });
  assert.deepEqual(session, { status: 200, authorizationKind: 'machine-e2e', full: false, launch: true });
}

async function verifyReadBoundary(page) {
  return page.evaluate(async () => {
    const deniedRead = await fetch('/api/v1/whatsapp/capabilities');
    return { protectedRead: deniedRead.status };
  });
}

async function checkView(page, viewport, target) {
  const response = page.waitForResponse(row => new URL(row.url()).pathname === target.api && row.request().method() === 'GET');
  await page.goto(consoleOrigin + target.path, { waitUntil: 'domcontentloaded' });
  assert.equal((await response).status(), 200);
  const items = page.locator(target.selector);
  await items.first().waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('button', { name: 'Connect account', exact: true }).count(), 0);
  let dependencyCard;
  if (target.name === 'plugins' && settingsScope) {
    const calendar=page.locator('.plugin-store-card').filter({has:page.getByRole('heading',{name:'Calendar',exact:true})});
    assert.match(await calendar.locator('.plugin-dependency-summary').innerText(), /Requires\s+Integration Manager/u);
    const events=page.locator('.plugin-store-card').filter({has:page.getByRole('heading',{name:'Community Events',exact:true})});
    dependencyCard = events;
    const dependencies=await events.locator('.plugin-dependency-summary').innerText();
    assert.match(dependencies,/Requires[^\n]*Group Administration Assistant/u);
    assert.match(dependencies,/Optional[^\n]*Calendar/u);
  }
  const count = await items.count();
  assert.ok(count > 0);
  const screenshot = viewport + '-' + target.name + '.png';
  await page.screenshot({ path: path.join(output, screenshot), animations: 'disabled' });
  const dependencyScreenshot = viewport + '-dependencies.png';
  if (dependencyCard) await dependencyCard.screenshot({ path: path.join(output, dependencyScreenshot), animations: 'disabled' });
  return { viewport, path: target.path, status: 200, items: count, screenshot,
    ...(dependencyCard ? { dependencyScreenshot } : {}) };
}

let browser;
let phase = 'launch';
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: 'en-GB', serviceWorkers: 'block' });
  context.setDefaultTimeout(30000);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    const realm = url.origin === identityOrigin && (
      url.pathname.startsWith('/realms/topomare/') || url.pathname.startsWith('/resources/')
    );
    const consoleRead = url.origin === consoleOrigin && route.request().method() === 'GET';
    return consoleRead || realm ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  phase = 'dedicated machine sign-in';
  await signIn(page);
  phase = 'protected read denial';
  const denials = await verifyReadBoundary(page);
  assert.deepEqual(denials, { protectedRead: 403 });
  const views = [];
  for (const viewport of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'phone', width: 390, height: 844 }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const target of targets) {
      phase = viewport.name + ' ' + target.name;
      views.push(await checkView(page, viewport.name, target));
    }
  }
  await writeFile(path.join(output, 'report.json'), JSON.stringify({ denials, views }, null, 2) + '\n', { mode: 0o600 });
  console.log('Verified roles and catalog at both viewport sizes and the protected read denial.');
} catch {
  // Browser errors can include form values, URLs or headers from the sign-in sequence.
  console.error('WABP machine browser check failed during ' + phase + '.');
  process.exitCode = 1;
} finally {
  await browser?.close();
}
