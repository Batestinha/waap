import { openWorkerBrowser, relayWorkerRequest, serveCompanionEgress, workerSocket } from './companion.mjs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer';
import { nativeTurnServers } from './turn-tunnel.mjs';

process.umask(0o077);
const primaryVideo = process.argv.includes('--primary-video');
const videoSource = '/run/wabp-primary-video/viewport.sock';
const primaryAudio = '/run/wabp-primary-audio/native';
const primaryPeers = { media: true, peers: new Map(), env: {
  PATH: process.env.PATH, PULSE_SERVER: 'unix:' + primaryAudio, PULSE_SINK: 'playback', PULSE_SOURCE: 'microphone'
} };
function primaryAudioAvailable() {
  return process.env.WABP_PRIMARY_AUDIO === '1' && statSync(primaryAudio, { throwIfNoEntry: false })?.isSocket() === true;
}
const socket = process.env.WABP_WEB_RUNTIME_SOCKET || '/run/wabp-web/control.sock';
const shared = path.dirname(socket);
const roots = (process.env.WABP_WEB_PROFILE_ROOTS || '/app/data/wwebjs_auth:/app/data/operator-console-whatsapp-web').split(':').map(p => path.resolve(p));
const execute = promisify(execFile);
const browsers = new Map();
const profiles = new Set();
// Browsers open at once, windows and compatibility checks together: the console's WhatsApp Web
// windows (WABP_WHATSAPP_WEB_WINDOWS) plus one for a check. Each costs up to ~1 GiB while in use.
const maxBrowsers = (() => {
  const value = Number(process.env.WEB_VIEWER_MAX_BROWSERS);
  return Number.isInteger(value) && value >= 1 && value <= 9 ? value : 2;
})();
const maxBody = 128 * 1024;
const closeGraceMs = 8000;
// Protocol 2 needs the engine bundle that the viewer image builds. A runtime shipped inside the
// WABP image has none and speaks only protocol 1, the raw DevTools pipe.
const engineBundle = new URL('engine.mjs', import.meta.url);
const protocols = existsSync(engineBundle) ? [1, 2] : [1];
// The engine runs the private-probe code the console sends with a check (web-viewer-protocol PROBE_RUNNER_FEATURE),
// and links a logged-out profile with a link code (LINK_CODE_FEATURE).
const features = protocols.includes(2) ? ['probe-runner', 'link-code'] : [];
const workerKey = process.env.WABP_COMPANION_WORKER_KEY;
const workerSlot = Number(process.env.WABP_COMPANION_SLOT);
const delegated = new Map();
if (!workerKey) features.push('account-egress');
let interactive = false;
let identity;

// Lets the console tell one viewer from another without a console release. The revision
// comes from the component release; a runtime shipped inside WABP hashes its own files.
function hello() {
  identity ??= (async () => {
    const { stdout } = await execute(process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium', ['--version'], { timeout: 15000 });
    const chromium = /\d+(?:\.\d+){3}/.exec(stdout)?.[0];
    if (!chromium) throw new Error('Chromium version unavailable');
    let revision = process.env.WABP_WEB_VIEWER_REVISION;
    if (!revision) {
      const hash = createHash('sha256');
      for (const name of (await readdir(import.meta.dirname)).filter(file => /\.(?:mjs|py)$/.test(file)).sort()) {
        hash.update(name + '\0').update(await readFile(path.join(import.meta.dirname, name))).update('\0');
      }
      revision = hash.digest('hex').slice(0, 16);
    }
    // `protocol` stays the default for a launch that names none, for consoles that predate `protocols`.
    return { protocol: 1, protocols, features, revision, chromium };
  })().catch(error => { identity = undefined; throw error; });
  return identity;
}

function start(command, args, options) {
  const child = spawn(command, args, { stdio: 'ignore', ...options });
  child.done = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  return child;
}

async function stop(child) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
  try { await child.done; } finally { clearTimeout(timer); }
}

// SIGTERM ends Chromium without writing localStorage changes it still holds. Chromium
// delays those writes, by minutes on a busy page, so WhatsApp Web settings such as the
// theme were lost. Ask for a normal close and signal only a browser that does not exit.
async function stopChromium(instance) {
  const chrome = instance.chromium;
  if (!chrome) return;
  if (chrome.exitCode === null && chrome.signalCode === null) {
    chrome.stdio[4].resume();
    chrome.stdio[3].write(JSON.stringify({ id: 2147483647, method: 'Browser.close' }) + '\0');
    await Promise.race([chrome.done, delay(closeGraceMs, undefined, { ref: false })]);
  }
  await stop(chrome);
}

async function prepareDevices(instance) {
  const { env, home } = instance;
  const display = start('Xvfb', ['-displayfd', '1', '-screen', '0', '4096x2304x24', '-nolisten', 'tcp', '-noreset'],
    { env, stdio: ['ignore', 'pipe', 'ignore'] });
  instance.display = display;
  const [chunk] = await once(display.stdout, 'data', { signal: AbortSignal.timeout(6000) });
  const number = chunk.toString().trim();
  if (!/^\d+$/.test(number)) throw new Error('Private display unavailable');
  env.DISPLAY = ':' + number;
  env.PULSE_SERVER = 'unix:' + path.join(home, 'pulse.sock');
  env.PULSE_SINK = 'playback';
  env.PULSE_SOURCE = 'microphone';
  const pulse = start('pulseaudio', ['--daemonize=no', '--exit-idle-time=-1', '--use-pid-file=no', '-n',
    '--load=module-native-protocol-unix socket=' + path.join(home, 'pulse.sock'),
    '--load=module-null-sink sink_name=playback rate=48000',
    '--load=module-null-sink sink_name=injection rate=48000',
    '--load=module-remap-source master=injection.monitor source_name=microphone'], { env });
  instance.pulse = pulse;
  for (let i = 0; i < 25; i++) {
    if (pulse.exitCode !== null) break;
    if (existsSync(path.join(home, 'pulse.sock'))) {
      try { await execute('pactl', ['get-default-source'], { env, timeout: 1000 }); return; } catch {}
    }
    await delay(100);
  }
  throw new Error('Private audio unavailable');
}

async function closeBrowser(instance) {
  if (instance.closing) return instance.closing;
  instance.closing = (async () => {
    clearTimeout(instance.connectDeadline);
    instance.control?.destroy();
    instance.channel?.close();
    await Promise.allSettled([...instance.peers.keys()].map(id => closePeer(instance, id)));
    await stopChromium(instance);
    await Promise.all([stop(instance.display), stop(instance.pulse)]);
    if (instance.files) await rm(instance.files, { recursive: true, force: true });
    if (instance.home) await rm(instance.home, { recursive: true, force: true });
  })().finally(() => {
    instance.workerLease?.end();
    browsers.delete(instance.id);
    profiles.delete(instance.profile);
    if (instance.media) interactive = false;
  });
  return instance.closing;
}

async function launch(input) {
  if (typeof input.profile !== 'string' || !path.isAbsolute(input.profile) || path.basename(input.profile) !== 'operator-console-browser') throw new Error('Invalid profile');
  // The console creates the account directory in its existing LocalAuth volume.
  const profile = await realpath(input.profile);
  if (!roots.some(root => profile.startsWith(root + '/'))) throw new Error('Profile is outside the mounted LocalAuth roots');
  // A viewer reopened at once waits for the previous browser to finish saving.
  await Promise.allSettled([...browsers.values()].map(browser => browser.closing));
  if (profiles.has(profile) || (input.media && interactive)) throw new Error('Browser profile is in use');
  if (profiles.size >= maxBrowsers) throw new Error('Every viewer browser is in use');
  const protocol = input.protocol === undefined ? 1 : input.protocol;
  if (!protocols.includes(protocol)) throw new Error('Unsupported protocol');
  // A compatibility check (protocol 2): the engine runs the live journeys, without media.
  const check = input.check === true;
  if (check && (protocol !== 2 || input.media === true)) throw new Error('A check needs protocol 2 and no media');
  if (!workerKey && input.companion) {
    const target = workerSocket(shared, input.companion);
    profiles.add(profile);
    if (input.media) interactive = true;
    let id;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (id) delegated.delete(id);
      profiles.delete(profile);
      if (input.media) interactive = false;
    };
    try {
      const lease = await openWorkerBrowser(target, input, release);
      if (released) throw new Error('Account viewer stopped during launch');
      id = lease.info.id;
      delegated.set(id, { target, close: lease.close });
      return lease.info;
    } catch (error) { release(); throw error; }
  }
  if (workerKey && (input.companion?.key !== workerKey || input.companion?.slot !== workerSlot)) throw new Error('Wrong viewer account');
  if (!workerKey && process.env.WABP_COMPANION_ROUTING === 'enforce') throw new Error('Account route required');
  const instance = { id: randomUUID(), profile, media: input.media === true, protocol, check, peers: new Map() };
  profiles.add(profile);
  if (instance.media) interactive = true;
  try {
    instance.home = await mkdtemp(path.join(os.tmpdir(), 'wabp-browser-'));
    instance.files = await mkdtemp(path.join(shared, 'session-'));
    instance.env = { PATH: process.env.PATH, HOME: instance.home, XDG_RUNTIME_DIR: instance.home, LANG: 'C.UTF-8',
      // --force-dark-mode covers pages; the window's own tabs and toolbar follow the GTK theme.
      GTK_THEME: 'Adwaita:dark' };
    if (instance.media) {
      try { await prepareDevices(instance); } catch {
        await Promise.all([stop(instance.display), stop(instance.pulse)]);
        for (const key of ['DISPLAY', 'PULSE_SERVER', 'PULSE_SINK', 'PULSE_SOURCE']) delete instance.env[key];
        instance.media = false;
        interactive = false;
      }
    }
    const chromeArgs = puppeteer.defaultArgs({ userDataDir: profile, headless: !instance.media,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-session-crashed-bubble', '--force-dark-mode',
        '--remote-debugging-pipe', ...(instance.media ? ['--app=about:blank', '--window-position=0,0', '--window-size=1280,900', '--force-device-scale-factor=1'] : [])] })
      .filter(arg => !(instance.media && (arg === '--mute-audio' || arg === 'about:blank')));
    // Tests only: a local DevTools port lets the journey test watch a protocol 2 page.
    if (process.env.NODE_ENV === 'test' && process.env.WABP_WEB_QA_DEBUG_PORT === '1') chromeArgs.push('--remote-debugging-port=0');
    // flock survives exec and protects this exact profile across runtime processes.
    const chrome = start('flock', ['-n', '-F', path.join(profile, '.wabp-writer'),
      process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium', ...chromeArgs],
      { env: instance.env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    instance.chromium = chrome;
    chrome.stdio[3].on('error', () => {});
    const endpoint = path.join(instance.files, protocol === 2 ? 'engine.sock' : 'cdp.sock');
    instance.channel = net.createServer(client => {
      if (instance.control || instance.closing) { client.destroy(); return; }
      clearTimeout(instance.connectDeadline);
      instance.control = client;
      client.on('error', () => client.destroy());
      client.once('close', () => { void closeBrowser(instance); });
      if (protocol === 1) {
        client.pipe(chrome.stdio[3]);
        chrome.stdio[4].pipe(client);
        return;
      }
      // Protocol 2: this process drives the browser; the console sends decisions.
      import(engineBundle.href).then(({ hostEngine }) => hostEngine({ fromBrowser: chrome.stdio[4], toBrowser: chrome.stdio[3], client,
        media: instance.media, instance: instance.id, files: instance.files, check: instance.check }))
        .catch(error => { console.error('Viewer engine failed to start', String(error?.message || error).slice(0, 200)); client.destroy(); });
    });
    instance.channel.listen(endpoint);
    await once(instance.channel, 'listening');
    await chmod(endpoint, 0o600);
    browsers.set(instance.id, instance);
    instance.connectDeadline = setTimeout(() => void closeBrowser(instance), 12000);
    void chrome.done.then(() => closeBrowser(instance));
    for (const device of instance.media ? [instance.display, instance.pulse] : []) {
      if (device) void device.done.then(() => closeBrowser(instance));
    }
    return { id: instance.id, endpoint, files: instance.files, media: instance.media, protocol };
  } catch (error) { await closeBrowser(instance); throw error; }
}

async function closePeer(browser, id) {
  const peer = browser.peers.get(id);
  if (!peer) return;
  if (peer.closing) return peer.closing;
  clearTimeout(peer.timeout);
  peer.closing = (async () => {
    peer.lifetime.abort();
    await stop(peer.child);
  })().finally(() => browser.peers.delete(id));
  return peer.closing;
}

function renew(browser, peer) {
  clearTimeout(peer.timeout);
  peer.timeout = setTimeout(() => { void closePeer(browser, peer.id).catch(() => closeBrowser(browser)); }, 45000);
}

async function answer(browser, id, input) {
  if (!browser.media || !['sound', 'microphone', 'display'].includes(input.kind) ||
      (primaryVideo && (input.kind === 'display'
        ? [...browser.peers.values()].filter(peer => peer.kind === 'display').length >= 2
        : !primaryAudioAvailable())) ||
      typeof input.offer !== 'string' || input.offer.length > 65536 || browser.peers.has(id) || browser.peers.size >= 12) throw new Error('Invalid peer');
  if (input.kind !== 'display' && [...browser.peers.values()].some(p => p.kind === input.kind)) throw new Error('Device in use');
  const peer = { id, kind: input.kind, lifetime: new AbortController() };
  browser.peers.set(id, peer);
  renew(browser, peer);
  let deadline;
  try {
    const signal = peer.lifetime.signal;
    const iceServers = await nativeTurnServers(input.iceServers, signal);
    signal.throwIfAborted();
    const env = { ...browser.env, GST_DEBUG: '0', WABP_WEB_QA_TRACE: process.env.WABP_WEB_QA_TRACE || '' };
    if (process.env.NODE_ENV === 'test') {
      for (const name of ['GST_PLUGIN_PATH', 'GST_REGISTRY']) if (process.env[name]) env[name] = process.env[name];
    }
    const child = start('/usr/bin/python3', [new URL('peer.py', import.meta.url).pathname], {
      env, stdio: ['pipe', 'pipe', 'pipe']
    });
    peer.child = child;
    // Forward only our bounded diagnostics. Native stderr can contain session descriptions.
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      for (const line of chunk.split('\n')) if (/^Viewer media stage [a-z-]+$/.test(line) || /^Viewer media (negotiation failed|pipeline error) [\w-]+ [\w-]+( \d+)?$/.test(line)) console.error(line);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ ...input, iceServers }));
    deadline = setTimeout(() => { console.error('Viewer media ICE gathering timed out'); child.kill('SIGTERM'); }, 16000);
    let response = '';
    for await (const chunk of child.stdout) {
      response += chunk.toString();
      if (response.length > maxBody) break;
      if (response.includes('\n')) {
        const result = JSON.parse(response);
        if (typeof result.answer !== 'string' || result.answer.length > 65536) break;
        void child.done.then(() => closePeer(browser, id)).catch(() => closeBrowser(browser));
        return result;
      }
    }
    console.error('Viewer media helper ended', child.exitCode, child.signalCode);
    throw new Error('Media negotiation failed');
  } catch (error) { await closePeer(browser, id); throw error; }
  finally { clearTimeout(deadline); }
}

async function route(req) {
  if (primaryVideo && req.method === 'GET' && req.url === '/primary-video/health') {
    if (!existsSync(videoSource)) throw new Error('Primary capture unavailable');
    return { ready: true, audio: primaryAudioAvailable() };
  }
  if (req.method === 'GET' && req.url === '/health') return { ready: true };
  if (!primaryVideo && req.method === 'GET' && req.url === '/hello') return hello();
  // A component release refuses to restart a viewer that someone is using.
  if (!primaryVideo && req.method === 'GET' && req.url === '/browsers') return { open: profiles.size };
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBody) throw new Error('Request too large');
    chunks.push(chunk);
  }
  const input = bytes ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  if (primaryVideo) {
    const match = /^\/primary-video\/([a-f0-9-]{36})\/peers\/([a-f0-9-]{36})$/.exec(req.url);
    if (!match) throw new Error('Unknown primary video operation');
    const [, primarySession, id] = match;
    if (req.method === 'POST') return answer(primaryPeers, id, { ...input, primarySession });
    if (req.method === 'DELETE') {
      await closePeer(primaryPeers, id);
      return {};
    }
    const peer = primaryPeers.peers.get(id);
    if (req.method === 'PATCH' && peer && !peer.closing) {
      renew(primaryPeers, peer);
      return {};
    }
    throw new Error('Primary video peer expired');
  }
  if (req.method === 'POST' && req.url === '/browsers' && !workerKey) return launch(input);
  if (req.method === 'POST' && req.url === '/worker/browsers' && workerKey) return launch(input);
  const match = /^\/browsers\/([a-f0-9-]{36})(?:\/peers\/([a-f0-9-]{36}))?$/.exec(req.url);
  const browser = match && browsers.get(match[1]);
  if (!browser) throw new Error('Browser unavailable');
  const id = match[2];
  if (browser.closing && (req.method !== 'DELETE' || id)) throw new Error('Browser closing');
  if (req.method === 'DELETE') {
    if (id) await closePeer(browser, id); else await closeBrowser(browser);
    return {};
  }
  if (id && req.method === 'POST') {
    const { primarySession: _, ...linkedInput } = input;
    return answer(browser, id, linkedInput);
  }
  if (id && req.method === 'PATCH') {
    const peer = browser.peers.get(id);
    if (!peer || peer.closing) throw new Error('Peer expired');
    renew(browser, peer);
    return {};
  }
  throw new Error('Unknown operation');
}

await mkdir(shared, { recursive: true, mode: 0o700 });
const server = http.createServer((req, res) => {
  const remote = /^\/browsers\/([a-f0-9-]{36})(?:\/|$)/.exec(req.url);
  const delegatedBrowser = remote && delegated.get(remote[1]);
  if (delegatedBrowser) { relayWorkerRequest(delegatedBrowser.target, req, res); return; }
  if (workerKey && req.method === 'POST' && req.url === '/worker/browsers') {
    void route(req).then(info => {
      const browser = browsers.get(info.id);
      if (!browser) throw new Error('Account browser closed');
      if (res.destroyed) { void closeBrowser(browser); return; }
      browser.workerLease = res;
      res.once('close', () => void closeBrowser(browser));
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify(info) + '\n');
    }).catch(() => { res.writeHead(503); res.end(); });
    return;
  }
  void route(req).then(body => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); })
    .catch(() => { res.writeHead(409); res.end('{"error":"Runtime operation unavailable"}'); });
});
// A second instance must never unlink a live supervisor's socket.
if (existsSync(socket)) {
  const stale = await new Promise(resolve => {
    const probe = net.connect(socket);
    probe.once('connect', () => { probe.end(); resolve(false); });
    probe.once('error', error => resolve(error.code === 'ECONNREFUSED'));
  });
  if (!stale) throw new Error('Runtime socket already in use');
  await rm(socket);
}
server.listen(socket);
await once(server, 'listening');
await chmod(socket, 0o600);
const egress = workerKey ? await serveCompanionEgress(process.env.WABP_COMPANION_EGRESS_LISTEN || '/run/wabp-companion-egress/egress.sock') : null;
async function shutdown() {
  egress?.close();
  for (const browser of delegated.values()) browser.close();
  server.close();
  await Promise.allSettled([...browsers.values()].map(closeBrowser));
  await Promise.allSettled([...primaryPeers.peers.keys()].map(id => closePeer(primaryPeers, id)));
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT', 'disconnect']) process.once(signal, shutdown);
