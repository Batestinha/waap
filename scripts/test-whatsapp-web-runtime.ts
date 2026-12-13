import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeBrowsers, runtimeRequest } from '../src/platform/operatorConsole/whatsappWebRuntime';
import { build } from 'esbuild';
import puppeteer, { type Browser, type JSHandle, type Page } from 'puppeteer';
import { OperatorConsoleAuth, TOPOMARE_CSRF_COOKIE, TOPOMARE_SESSION_COOKIE } from '../src/platform/operatorConsole/auth';
import { loadOperatorConsoleConfig, WABP_CONSOLE_CANONICAL_ORIGIN, OPERATOR_CONSOLE_SESSION_URL } from '../src/platform/operatorConsole/config';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { OperatorConsoleWhatsAppWebSessionService } from '../src/platform/operatorConsole/whatsappWebSessionService';
import { runWebCompatibilitySuite, webCompatibilitySuites } from '../src/platform/webCompatibility/suites';
import { configureTurnFixture, observeMediaPeers, verifyRelayRenewal } from './whatsapp-web-runtime/turn-fixture';
import { compareViewerDisplay } from './whatsapp-web-runtime/display-fixture';

// The fixture runs on the WhatsApp origin. All Chromium requests outside the
// fixture are blocked. Only the central session projection and database are doubles.
const documentBody = `<!doctype html><style>html,body {margin:0} textarea {width:95vw;height:80vh}</style>
<textarea aria-label="Compose" autofocus></textarea><input type="file" id="upload">
<script>localStorage.visits=String(Number(localStorage.visits||0)+1)</script>`;
const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking'];
// --protocol: the runtime has the engine bundle, so the console runs the engine there
// (protocol 2). The runtime serves the fixture document itself, and the test watches its page
// over a local DevTools port. Without the flag the native journey forces protocol 1.
const protocol = process.argv.includes('--protocol');
let engineInstance: (() => string | null) | undefined;
async function journey(native: boolean) {
  // Production keeps browser profiles on a volume and runs the operator on a
  // separate device. Keep those fixtures out of the native runtime's tmpfs.
  const root = await mkdtemp(path.join(process.env.WABP_WEB_QA_WORKDIR || tmpdir(), 'wabp-runtime-test-'));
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
    auditLog: { create: async () => ({}) }, botSetting: { findUnique: async ({ where }: { where: { key: string } }) =>
      where.key === 'whatsappWeb.compatibility.targets.v1' ? { valueJson: ['fixture-a', 'fixture-b'].map(id =>
        ({ sessionId: id, label: id, designated: true, groupName: 'Test group' })) } : null }
  };
  let remote!: Page;
  const service = new OperatorConsoleWhatsAppWebSessionService(config, db as never, {
    launch: options => puppeteer.launch({ ...options, args: [...(options?.args ?? []), ...args, '--host-resolver-rules=MAP * ~NOTFOUND'] }),
    async preparePage(page) {
      remote = page;
      await remote.setRequestInterception(true);
      remote.on('request', request => {
        if (request.url() === 'https://web.whatsapp.com/' && request.isNavigationRequest()) {
          void request.respond({ contentType: 'text/html', body: documentBody });
        } else void request.abort();
      });
    }
  });
  engineInstance = () => (service as unknown as { engine?: { instance: string | null } | null }).engine?.instance ?? null;
  const observers: Browser[] = [];
  async function observe(account: string): Promise<Page> {
    const file = path.join(root, account, 'operator-console-browser', 'DevToolsActivePort');
    for (let i = 0; i < 100; i++) {
      const port = (await readFile(file, 'utf8').catch(() => '')).split('\n')[0];
      const browser = port ? await puppeteer.connect({ browserURL: 'http://127.0.0.1:' + port, defaultViewport: null }).catch(() => null) : null;
      const found = browser && (await browser.pages()).find(candidate => candidate.url().startsWith('https://web.whatsapp.com'));
      if (found) { observers.push(browser!); return found; }
      await browser?.disconnect();
      await delay(100);
    }
    throw new Error('The viewer browser has no DevTools port to observe.');
  }
  const server = createOperatorConsoleServer({ config, auth, registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
    accountRuntimes: {} as never, operations: { webCompatibilityTarget: async () => ({ targets: [] }) } as never, whatsappWeb: service });
  let supervisor: ReturnType<typeof spawn> | undefined;
  let supervisorExited: Promise<unknown> | undefined;
  let client: Browser | undefined;
  let restoreTurn = () => {};
  const relay = process.argv.includes('--relay');
  const benchmark = process.argv.includes('--bench');
  try {
    if (native) {
      // Emulate a replaced Linux container whose Chromium could not clean up its profile.
      const previous = path.join(root, 'fixture-a', 'operator-console-browser');
      await mkdir(previous, { recursive: true });
      await symlink(hostname() + '-2147483647', path.join(previous, 'SingletonLock'));
      if (relay) restoreTurn = await configureTurnFixture(root);
      process.env.WABP_WEB_RUNTIME_SOCKET = path.join(root, 'ipc', 'control.sock');
      process.env.WABP_WEB_MEDIA_ROLLOUT = 'fixtures';
      process.env.WABP_WEB_MEDIA_FIXTURES = 'fixture-a,fixture-b';
      const qa: Record<string, string> = {};
      if (protocol) {
        qa.WABP_WEB_QA_DOCUMENT = path.join(root, 'fixture.html');
        qa.WABP_WEB_QA_DEBUG_PORT = '1';
        await writeFile(qa.WABP_WEB_QA_DOCUMENT, documentBody);
      }
      if (!protocol) process.env.WABP_WEB_ENGINE = 'cdp';
      supervisor = spawn(process.execPath, ['scripts/whatsapp-web-runtime/server.mjs'], {
        env: { ...process.env, ...qa, WABP_WEB_PROFILE_ROOTS: root, WABP_WEB_QA_TRACE: '1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
      });
      supervisorExited = once(supervisor, 'exit');
      for (let i = 0; i < 40; i++) {
        try { await runtimeRequest('GET', '/health'); break; }
        catch { await delay(100); }
      }
      assert.deepEqual(await runtimeRequest('GET', '/health'), { ready: true });
      assert.deepEqual(await runtimeRequest('GET', '/browsers'), { open: 0 });
      if (protocol) assert.deepEqual((await runtimeRequest('GET', '/hello') as { protocols?: number[] }).protocols, [1, 2]);
    }
    await mkdir(staticDir, { recursive: true });
    await build({ entryPoints: ['tests/fixtures/whatsapp-web-runtime.tsx'], bundle: true, platform: 'browser', format: 'iife',
      jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, outfile: path.join(staticDir, 'fixture.js') });
    await writeFile(path.join(staticDir, 'fixture.css'), execFileSync(process.execPath, ['scripts/console-css.mjs'], { maxBuffer: 64 * 1024 * 1024 }));
    const worker = 'whatsapp-web-notification-worker.js';
    await writeFile(path.join(staticDir, worker), await readFile(path.join('src/platform/operatorConsole/client/public', worker)));
    await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>');
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    config.publicOrigin = origin;
    config.allowedOrigins = [origin];
    assert.equal((await fetch(origin + '/api/v1/whatsapp-web/status')).status, 401);
    const wave = path.join(root, 'operator-tone.wav');
    await writeFile(wave, toneWav(997));
    const video = path.join(root, 'operator-pattern.y4m');
    const pattern = [Buffer.from('YUV4MPEG2 W64 H48 F30:1 Ip A1:1 C420jpeg\n')];
    for (let frame = 0; frame < 30; frame++) pattern.push(Buffer.from('FRAME\n'),
      Buffer.alloc(64 * 48, frame < 15 ? 65 : 200), Buffer.alloc(64 * 48 / 2, 128));
    await writeFile(video, Buffer.concat(pattern));
    client = await puppeteer.launch({ env: { ...process.env, TMPDIR: root }, args: [...args, '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--allow-loopback-in-peer-connection',
      '--use-file-for-fake-audio-capture=' + wave, '--use-file-for-fake-video-capture=' + video], headless: true, userDataDir: path.join(root, 'operator') });
    await client.setCookie(...[[TOPOMARE_SESSION_COOKIE, session], [TOPOMARE_CSRF_COOKIE, csrf]].map(([name, value]) => ({
      name: name!, value: value!, domain: '127.0.0.1', path: '/', secure: true, httpOnly: name === TOPOMARE_SESSION_COOKIE
    })));
    async function surface(page: Page, account: string, overlay = false) {
      await page.bringToFront();
      await page.goto(origin + (overlay ? '/other' : '/platform/whatsapp-web') + '?account=' + account);
      if (overlay) {
        await page.waitForSelector('.whatsapp-web-overlay-button');
        await page.click('.whatsapp-web-overlay-button');
      }
      await page.waitForSelector('img.whatsapp-web-frame[src^="data:image/jpeg"]');
      if (protocol) remote = await observe(account);
    }
    async function mode(page: Page, label: string) {
      const menu = await page.$('[aria-label^="WhatsApp interaction mode:"]');
      // The menu's own item: a narrow window keeps the current mode's name in the button, hidden (12-07).
      if (menu) { await menu.click(); await page.locator('.whatsapp-web-mode-menu-item ::-p-text(' + label + ')').click(); }
      else await page.locator('[data-ui=segmented] ::-p-text(' + label + ')').click();
    }
    const page = await client.newPage();
    if (relay || benchmark) await observeMediaPeers(page, relay);
    page.on('response', async response => {
      const url = new URL(response.url());
      if (response.status() >= 400 && url.pathname.includes('/media/sessions')) {
        const body = await response.json().catch(() => ({}));
        const known = ['WhatsApp browser runtime unavailable.', 'Invalid browser runtime response.', 'This viewer media session is no longer available.', 'Reconnect this WhatsApp viewer.', 'TURN configuration is incomplete.'];
        console.error('Media fixture', url.pathname.endsWith('/answer') ? 'answer' : 'session', response.status(), known.includes(body.error) ? body.error : 'request failed');
      }
    });
    page.on('pageerror', error => console.error('Fixture script error', error.name));
    await page.setViewport({ width: 1280, height: 820 });
    await surface(page, 'fixture-a');
    await mode(page, 'Interact');
    await page.waitForSelector('.whatsapp-web-frame-shell.interactive');
    await page.keyboard.type('native fixture');
    await remote.waitForFunction(() => document.querySelector('textarea')?.value === 'native fixture');
    assert.equal(await remote.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true, 'the viewer browser runs in dark mode');
    if (process.argv.includes('--frames')) await measureFrames(page, remote);
    if (native && benchmark) await compareViewerDisplay(page, remote);
    else if (native && (!protocol || process.argv.includes('--media'))) {
      const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7);
      if (relay || !only || only === 'audio') await audioJourney(page, remote, relay);
      else if (only === 'camera' || only === 'display') await page.locator('[aria-label="Viewer media"]').click();
      if (!only || only === 'camera') await cameraJourney(page, remote, relay);
      if (!relay && (!only || only === 'display')) await displayJourney(page, remote);
      if (!relay && (!only || only === 'integration')) await browserIntegrationsJourney(page, remote);
    }
    const overlay = await client.newPage();
    await overlay.setViewport({ width: 1280, height: 900 });
    overlay.on('pageerror', error => console.error('Overlay fixture', error.message));
    overlay.on('response', response => { if (response.status() >= 400) console.error('Fixture response', new URL(response.url()).pathname, response.status()); });
    await surface(overlay, 'fixture-a', true);
    await mode(overlay, 'Interact');
    await overlay.waitForSelector('.whatsapp-web-frame-shell.interactive');
    await page.waitForSelector('.whatsapp-web-frame-shell:not(.interactive)');
    await mode(overlay, 'Locked');
    await overlay.waitForSelector('.whatsapp-web-frame-shell:not(.interactive)');
    await overlay.close();
    await page.setViewport({ width: 390, height: 740, isMobile: true, hasTouch: true });
    await surface(page, 'fixture-b');
    assert.equal(await remote.evaluate(() => localStorage.visits), '1');
    await surface(page, 'fixture-a');
    assert.equal(await remote.evaluate(() => localStorage.visits), '2');
    console.log('Passed authenticated page, overlay, input, handoff, lock, account switch and profile reuse' +
      (protocol ? ' with the engine in the runtime (protocol 2).' : '.'));
  } finally {
    try {
      for (const observer of observers) await observer.disconnect().catch(() => undefined);
      await client?.close(); await service.shutdown(); await server.close();
    }
    finally {
      restoreTurn();
      if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
        supervisor.kill('SIGTERM');
        const deadline = setTimeout(() => supervisor?.kill('SIGKILL'), 5000);
        try { await supervisorExited; } finally { clearTimeout(deadline); }
      }
      await rm(root, { recursive: true, force: true });
    }
  }
}
function toneWav(hz: number) {
  const rate = 48000;
  const bytes = Buffer.alloc(44 + rate * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++) bytes.writeInt16LE(Math.round(11000 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + 2 * i);
  return bytes;
}

// Read the decoded signal at its destination. RTP and track counts alone cannot prove audio.
async function frequency(page: Page, capture: JSHandle<MediaStream> | null = null) {
  return page.evaluate(async captured => {
    const stream = captured ?? document.querySelector('audio')!.srcObject as MediaStream;
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const fft = ctx.createAnalyser(); fft.fftSize = 4096;
    source.connect(fft);
    try {
      await ctx.resume();
      const bins = new Float32Array(fft.frequencyBinCount);
      for (let n = 0; n < 40; n++) {
        await new Promise(resolve => setTimeout(resolve, 100)); fft.getFloatFrequencyData(bins);
        let peak = 1; for (let i = 2; i < bins.length; i++) if (bins[i]! > bins[peak]!) peak = i;
        if (bins[peak]! > -45) return peak * ctx.sampleRate / fft.fftSize;
      }
      return 0;
    } finally { await ctx.close(); }
  }, capture);
}
async function audioJourney(operator: Page, destination: Page, relay: boolean) {
  await destination.click('textarea');
  await destination.evaluate(async () => {
    const ctx = new AudioContext(); await ctx.resume();
    const tone = ctx.createOscillator(); tone.frequency.value = 523; tone.connect(ctx.destination); tone.start();
  });
  await operator.bringToFront();
  await operator.locator('[aria-label="Viewer media"]').click();
  const hit = await operator.$eval('[aria-label="Viewer media"]', button => {
    const rect = button.getBoundingClientRect();
    const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return button.contains(target) || target?.closest('button') === button ? 'media' : target?.tagName;
  });
  assert.equal(hit, 'media', 'Viewer toolbar must be reachable');
  await operator.waitForSelector('[aria-label="Start Sound"]', { visible: true });
  await operator.locator('[aria-label="Start Sound"]').click();
  await operator.waitForFunction(() => Boolean(document.querySelector('audio')?.srcObject) || Boolean(document.querySelector('[data-ui=popover] [data-ui=alert]')));
  assert.ok(await operator.$eval('audio', audio => Boolean(audio.srcObject)), 'Audio negotiation: ' +
    await operator.evaluate(() => document.querySelector('[data-ui=popover] [data-ui=alert]')?.textContent));
  const playback = await frequency(operator);
  assert.ok(Math.abs(playback - 523) < 25, 'Decoded playback tone at operator: ' + playback);
  if (relay) {
    await verifyRelayRenewal(operator, 0);
    assert.ok(Math.abs(await frequency(operator) - 523) < 25, 'Decoded playback must resume after TURN renewal');
    console.log('Passed forced TURN over TLS and resumed decoded playback after minting fresh credentials.');
  }
  await operator.locator('[aria-label="Stop Sound"]').click();
  await operator.waitForFunction(() => !document.querySelector('audio')?.srcObject);
  console.log('Passed playback monitor to operator, decoded tone ' + Math.round(playback) + ' Hz and mute.');
  await operator.waitForSelector('[aria-label="Start Microphone"]', { visible: true });
  const initialPeer = relay ? await operator.evaluate(() => window.wabpFixturePeers.length) : 0;
  await operator.locator('[aria-label="Start Microphone"]').click();
  await destination.waitForFunction(async () => (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state === 'granted');
  const capture = await destination.evaluateHandle(() => navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
  }));
  const microphone = await frequency(destination, capture);
  assert.ok(Math.abs(microphone - 997) < 25, 'Decoded microphone tone at remote Chromium: ' + microphone);
  if (relay) {
    await verifyRelayRenewal(operator, initialPeer);
    assert.equal(await capture.evaluate(stream => stream.getAudioTracks()[0]?.readyState), 'live');
    assert.ok(Math.abs(await frequency(destination, capture) - 997) < 25, 'Existing microphone must still decode after TURN renewal');
    console.log('Passed continued capture on the original Chromium microphone track after forced TLS renewal.');
  }
  await operator.locator('[aria-label="Stop Microphone"]').click();
  await destination.waitForFunction(async () => (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state === 'denied');
  await capture.evaluate(stream => stream.getTracks().forEach(track => track.stop()));
  await capture.dispose();
  console.log('Passed operator microphone to remote Chromium, decoded tone ' + Math.round(microphone) + ' Hz and revoked permission.');
}
async function cameraJourney(operator: Page, remote: Page, relay: boolean) {
  const initialPeer = relay ? await operator.evaluate(() => window.wabpFixturePeers.length) : 0;
  await operator.locator('[aria-label="Start Camera"]').click();
  await remote.waitForFunction(async () => (await navigator.permissions.query({ name: 'camera' as PermissionName })).state === 'granted');
  await remote.waitForFunction(async () => (await navigator.mediaDevices.enumerateDevices()).some(device =>
    device.kind === 'videoinput' && device.label.includes('WABP-Viewer-Camera')));
  await remote.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    const video = document.createElement('video'); video.muted = true; video.playsInline = true;
    video.srcObject = stream; video.id = 'camera-preview'; document.body.append(video); await video.play();
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const interval = window.setInterval(() => {
      if (!video.isConnected) { clearInterval(interval); return; }
      ctx.drawImage(video, 0, 0, 1, 1);
      const level = ctx.getImageData(0, 0, 1, 1).data[0]!;
      video.dataset.level = String(level);
      if (level > 30 && level < 90) video.dataset.dark = 'true';
      if (level > 175) video.dataset.light = 'true';
    }, 60);
  });
  await remote.waitForSelector('#camera-preview[data-dark][data-light]');
  if (relay) {
    await verifyRelayRenewal(operator, initialPeer);
    assert.equal(await remote.$eval('#camera-preview', node => {
      const video = node as HTMLVideoElement;
      delete video.dataset.dark;
      delete video.dataset.light;
      return (video.srcObject as MediaStream).getVideoTracks()[0]?.readyState;
    }), 'live');
    await remote.waitForSelector('#camera-preview[data-dark][data-light]');
    console.log('Passed changing frames on the original Chromium camera track after forced TLS renewal.');
  }
  await operator.locator('[aria-label="Stop Camera"]').click();
  await remote.waitForFunction(async () => (await navigator.permissions.query({ name: 'camera' as PermissionName })).state === 'denied');
  await remote.waitForFunction(() => {
    const preview = document.querySelector<HTMLVideoElement>('#camera-preview')!;
    const track = (preview.srcObject as MediaStream).getVideoTracks()[0]!;
    return track.readyState === 'ended' || track.muted || Number(preview.dataset.level) < 10;
  });
  await remote.$eval('#camera-preview', node => { ((node as HTMLVideoElement).srcObject as MediaStream).getTracks().forEach(track => track.stop()); node.remove(); });
  console.log('Passed changing camera pattern in native Chromium preview and cleared capture after release.');
}

async function displayJourney(operator: Page, remote: Page) {
  const state = randomUUID();
  await remote.evaluate(token => {
    sessionStorage.fixtureInteraction = token;
    const pattern = document.createElement('div');
    pattern.id = 'qa-display';
    pattern.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:999;background:linear-gradient(90deg,#f00 0 45%,#00f 55% 100%)';
    document.body.append(pattern);
  }, state);
  const sessionCreated = operator.waitForResponse(response => response.url().endsWith('/media/sessions') && response.status() === 200);
  await operator.locator('[aria-label="Start WebRTC video"]').click();
  const { id } = await (await sessionCreated).json();
  await operator.waitForSelector('video.whatsapp-web-media-video.decoded', { timeout: 20000 });
  await operator.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>('video.whatsapp-web-media-video');
    if (!video || video.readyState < 2) return false;
    const canvas = document.createElement('canvas'); canvas.width = 10; canvas.height = 10;
    const ctx = canvas.getContext('2d')!; ctx.drawImage(video, 0, 0, 10, 10);
    const a = ctx.getImageData(1, 5, 1, 1).data; const b = ctx.getImageData(8, 5, 1, 1).data;
    return a[0]! > 180 && a[2]! < 60 && b[2]! > 180 && b[0]! < 60;
  });
  const instance = runtimeBrowsers.get(remote.browser())?.id ?? engineInstance?.();
  await runtimeRequest('DELETE', '/browsers/' + instance + '/peers/' + id);
  await operator.waitForFunction(() => !document.querySelector('video.whatsapp-web-media-video.decoded'), { timeout: 22000 });
  await operator.waitForSelector('img.whatsapp-web-frame[src^="data:image/jpeg"]', { visible: true });
  await remote.$eval('#qa-display', el => { (el as HTMLElement).style.background = '#0f0'; });
  await operator.waitForFunction(() => {
    const image = document.querySelector<HTMLImageElement>('img.whatsapp-web-frame');
    if (!image?.complete || !image.naturalWidth) return false;
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d')!; ctx.drawImage(image, 0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return g! > 180 && r! < 60 && b! < 60;
  });
  await remote.$eval('#qa-display', el => el.remove());
  assert.equal(await remote.evaluate(() => sessionStorage.fixtureInteraction), state);
  await operator.locator('[aria-label="Viewer media"]').click();
  await operator.locator('[aria-label="Show WhatsApp keyboard"]').click();
  await operator.keyboard.type(' after video');
  await remote.waitForFunction(() => document.querySelector('textarea')?.value.includes('after video'));
  console.log('Passed Xvfb to decoded VP8 landmarks, helper loss, same-session JPEG recovery and continued typing.');
}

async function browserIntegrationsJourney(operator: Page, remote: Page) {
  await remote.evaluate(() => {
    const input = document.querySelector('textarea')!;
    input.focus();
    input.addEventListener('paste', event => {
      input.dataset.pastedHtml = event.clipboardData?.getData('text/html');
      input.dataset.pastedText = event.clipboardData?.getData('text/plain');
    });
  });
  const response = operator.waitForResponse(res => new URL(res.url()).pathname === '/api/v1/whatsapp-web/integration');
  await operator.$eval('.whatsapp-web-keyboard-bridge', element => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', '<strong onclick="alert(1)">formatted</strong><script>bad()</script>');
    clipboardData.setData('text/plain', 'formatted');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  const result = await response;
  assert.equal(result.status(), 200, JSON.stringify(await result.json()));
  await remote.waitForFunction(() => Object.hasOwn(document.querySelector('textarea')!.dataset, 'pastedText'), { timeout: 8000 });
  const paste = await remote.$eval('textarea', input => ({
    html: new DOMParser().parseFromString(input.dataset.pastedHtml ?? '', 'text/html').body.innerHTML,
    text: input.dataset.pastedText
  }));
  assert.equal(paste.html, '<strong>formatted</strong>');
  assert.equal(paste.text, 'formatted');

  await operator.locator('[aria-label="Viewer tools"]').click();
  await operator.locator('button ::-p-text(Semantic view)').click();
  await operator.locator('button ::-p-text(Focus Compose)').click();
  await operator.locator('[aria-label="Text for focused WhatsApp control"]').fill(' accessible input');
  await operator.locator('button ::-p-text(Insert text)').click();
  await remote.waitForFunction(() => document.querySelector('textarea')?.value.includes('accessible input'));
  await operator.locator('[data-ui=modal-close] button').click();
  await operator.waitForSelector('[data-ui=modal]', { hidden: true });
  console.log('Passed sanitized native paste and controller actions through the semantic viewer.');

  const origin = new URL(operator.url()).origin;
  await operator.browser().defaultBrowserContext().overridePermissions(origin, ['notifications']);
  const notificationButton = '[aria-label="Connected WhatsApp notifications"]';
  await operator.locator(notificationButton).click();
  await operator.waitForFunction(button => document.querySelector(button)?.getAttribute('aria-pressed') === 'true' ||
    Boolean(document.querySelector('[data-ui=modal] [data-ui=alert]')), {}, notificationButton);
  assert.equal(await operator.$eval(notificationButton, button => button.getAttribute('aria-pressed')), 'true',
    await operator.evaluate(() => document.querySelector('[data-ui=modal] [data-ui=alert]')?.textContent ?? 'Notification opt-in failed'));
  assert.equal(await remote.evaluate(() => Notification.permission), 'granted');
  await remote.evaluate(() => {
    const notice = new Notification('Private fixture title', { body: 'Private fixture message' });
    document.addEventListener('fixture-close-notice', () => notice.close(), { once: true });
  });
  await operator.waitForFunction(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    return (await registrations[0]?.getNotifications())?.some(notification =>
      notification.title === 'WhatsApp' && notification.body === 'New activity in the connected WhatsApp workspace.' &&
      notification.data?.runtimeBindingId === 'fixture-a') || Boolean(document.querySelector('[data-ui=modal] [data-ui=alert]'));
  });
  assert.equal(await operator.evaluate(() => document.querySelector('[data-ui=modal] [data-ui=alert]')?.textContent ?? ''), '');
  await remote.evaluate(() => document.dispatchEvent(new Event('fixture-close-notice')));
  await operator.waitForFunction(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    return (await registrations[0]?.getNotifications())?.length === 0;
  });
  await operator.locator(notificationButton).click();
  await operator.waitForSelector(notificationButton + '[aria-pressed="false"]');
  console.log('Passed account-scoped native notification delivery and closure in the connected viewer.');

  await remote.evaluate(() => {
    document.addEventListener('dragover', event => event.preventDefault());
    document.addEventListener('drop', async event => {
      event.preventDefault();
      const file = event.dataTransfer?.files[0];
      if (file) document.body.dataset.fixtureDrop = file.name + ':' + await file.text();
    }, { once: true });
  });
  await operator.$eval('.whatsapp-web-frame-shell', element => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['fixture file bytes'], 'fixture.txt', { type: 'text/plain' }));
    const area = element.getBoundingClientRect();
    element.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, dataTransfer,
      clientX: area.left + area.width / 2, clientY: area.top + area.height / 2
    }));
  });
  await remote.waitForFunction(() => document.body.dataset.fixtureDrop === 'fixture.txt:fixture file bytes', { timeout: 8000 });

  const tools = '[aria-label="Viewer tools"]';
  const screenshot = operator.locator('button ::-p-text(Copy screenshot)');
  await operator.evaluate(() => {
    const fetchPage = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await fetchPage(input, init);
      if (response.ok && response.headers.get('content-type') === 'image/png' &&
          new URL(response.url).pathname === '/api/v1/whatsapp-web/integration') {
        const bytes = new Uint8Array(await response.clone().arrayBuffer());
        document.body.dataset.fixtureScreenshot = String(bytes.subarray(0, 8));
      }
      return response;
    };
  });
  await operator.locator(tools).click();
  await screenshot.click();
  await operator.waitForFunction(() => document.body.dataset.fixtureScreenshot === '137,80,78,71,13,10,26,10', { timeout: 8000 });
  console.log('Passed native file drop bytes and authenticated PNG screenshot transfer.');
}

/**
 * --frames: the JPEG viewer's frame rate while the page animates, and the time from a key press
 * in the operator's page to the next frame. For comparing protocol 1 with protocol 2.
 */
async function measureFrames(page: Page, remote: Page): Promise<void> {
  const frame = () => page.$eval('img.whatsapp-web-frame', image => (image as HTMLImageElement).src.length + ':' + (image as HTMLImageElement).src.slice(-64));
  const latencies: number[] = [];
  for (let i = 0; i < 20; i++) {
    const before = await frame();
    const started = performance.now();
    await page.keyboard.press('KeyX');
    await page.waitForFunction(previous => {
      const image = document.querySelector<HTMLImageElement>('img.whatsapp-web-frame');
      return image && image.src.length + ':' + image.src.slice(-64) !== previous;
    }, { polling: 'mutation', timeout: 10_000 }, before);
    latencies.push(performance.now() - started);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  await page.$eval('img.whatsapp-web-frame', image => {
    const seen = new Set<string>();
    (globalThis as unknown as { wabpFrames: Set<string> }).wabpFrames = seen;
    new MutationObserver(() => seen.add((image as HTMLImageElement).src.slice(-64))).observe(image, { attributes: true, attributeFilter: ['src'] });
  });
  // No named functions inside page scripts: tsx wraps them in a __name helper the page lacks.
  await remote.evaluate(() => {
    const box = document.body.appendChild(document.createElement('div'));
    box.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:200px;font-size:48px';
    const timer = setInterval(() => {
      box.textContent = String(Math.random()).slice(2, 8);
      box.style.background = 'hsl(' + Math.round(Math.random() * 360) + ',60%,40%)';
    }, 16);
    setTimeout(() => { clearInterval(timer); box.remove(); }, 3000);
  });
  await new Promise(resolve => setTimeout(resolve, 3200));
  const frames = await page.evaluate(() => (globalThis as unknown as { wabpFrames: Set<string> }).wabpFrames.size);
  latencies.sort((a, b) => a - b);
  console.log('Frames: ' + (frames / 3).toFixed(1) + ' per second while animating; key press to next frame: median ' +
    Math.round(latencies[10]!) + ' ms, p90 ' + Math.round(latencies[18]!) + ' ms.');
}

async function main() {
  if (!process.argv.includes('--journey')) {
    for (const key of ['viewer contracts', 'keyboard', 'compact layout', 'touch', 'files and clipboard', 'workspace', 'Back navigation']) {
      const run = await runWebCompatibilitySuite(webCompatibilitySuites[key]!, AbortSignal.timeout(150_000));
      assert.ok(run.ok, `${key}\n${run.output}`);
    }
  }
  await journey(protocol || !process.argv.includes('--jpeg'));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
