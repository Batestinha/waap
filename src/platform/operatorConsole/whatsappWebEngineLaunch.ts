import { mkdirSync, readlinkSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { checkLinkedViewport, viewportProtocolTimeoutMs, type ViewportResult } from '../webCompatibility/viewport';
import { PRIVATE_PROBE_CODE_HASH } from '../transport/privateProbes/codeHash';
import { helloSchema, LINK_CODE_FEATURE, negotiate, PROBE_RUNNER_FEATURE, type CommandResult, type Hello } from '../../../packages/web-viewer-protocol/src';
import { activePrivateProbeRunner } from '../transport/privateProbes';
import { BUILT_IN_REVISION } from '../transport/privateProbes/runner';
import { LocalWhatsAppWebEngine, readWhatsAppWebWid, type EngineHost, type WhatsAppWebEngine } from './whatsappWebEngine';
import { RemoteWhatsAppWebEngine } from './whatsappWebRemoteEngine';
import { launchRuntimeBrowser, runtimeBrowsers, runtimeRequest, watchRuntimeNotifications } from './whatsappWebRuntime';

export type BrowserLauncher = Pick<typeof puppeteer, 'launch'> & { preparePage?: (page: Page) => Promise<void> };

/**
 * The protocol for a new browser: protocol 2, the engine in the viewer sidecar, whenever the
 * running viewer offers it, so a viewer release switches it on and reactivating the previous
 * viewer switches it off. WABP_WEB_ENGINE=cdp keeps protocol 1.
 */
export async function engineProtocol(): Promise<1 | 2> {
  return (await engineHello())?.protocol ?? 1;
}

/** The protocol a new browser uses, and the features of the running viewer's engine (protocol 2 only). */
export async function engineHello(): Promise<{ protocol: 1 | 2; features: string[] } | null> {
  if (process.env.WABP_WEB_ENGINE === 'cdp' || !process.env.WABP_WEB_RUNTIME_SOCKET) return null;
  const hello = helloSchema.safeParse(await runtimeRequest('GET', '/hello').catch(() => null));
  if (!hello.success) return null;
  return negotiate(hello.data) === 2 ? { protocol: 2, features: featuresOf(hello.data) } : { protocol: 1, features: [] };
}

function featuresOf(hello: Hello): string[] {
  return Array.isArray(hello.features) ? hello.features : [];
}

/**
 * The engine for this profile. Protocol 2: the engine runs in the viewer sidecar. Protocol 1:
 * this process drives the sidecar's Chromium over the DevTools pipe, or a local Chromium.
 */
export async function launchWhatsAppWebEngine(options: {
  profile: string; media: boolean; host: EngineHost; launcher?: BrowserLauncher | undefined;
}): Promise<WhatsAppWebEngine> {
  const launcher: BrowserLauncher = options.launcher ?? puppeteer;
  mkdirSync(options.profile, { recursive: true });
  if (await engineProtocol() === 2) {
    const notifications = new AbortController();
    const engine = await RemoteWhatsAppWebEngine.launch({ profile: options.profile, media: options.media, host: options.host,
      ended: () => notifications.abort() });
    if (engine.media) {
      watchRuntimeNotifications(engine.instance, notifications.signal, (action, id) => {
        if (engine.isOpen) options.host.notification(action, id);
      });
    }
    return engine;
  }
  const sidecar = Boolean(process.env.WABP_WEB_RUNTIME_SOCKET);
  if (!sidecar) removeStaleChromiumProfileLocks(options.profile);
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || undefined;
  const browser = sidecar
    ? await launchRuntimeBrowser(options.profile, options.media)
    : await launcher.launch({ headless: true, userDataDir: options.profile, ...(executablePath ? { executablePath } : {}), args: puppeteerArgs() });
  const runtime = runtimeBrowsers.get(browser);
  const [existingPage] = await browser.pages();
  const page = existingPage ?? await browser.newPage();
  try { await launcher.preparePage?.(page); } catch (error) { await browser.close(); throw error; }
  const notifications = new AbortController();
  const engine = LocalWhatsAppWebEngine.attach({
    browser, page, host: options.host, media: Boolean(runtime?.media), instance: runtime?.id ?? null, files: runtime?.files,
    detached: () => notifications.abort(),
    closed: async () => { if (runtime) await runtimeRequest('DELETE', '/browsers/' + runtime.id).catch(() => undefined); }
  });
  if (runtime?.media) {
    watchRuntimeNotifications(runtime.id, notifications.signal, (action, id) => {
      if (engine.isOpen) options.host.notification(action, id);
    });
  }
  return engine;
}

/**
 * A live compatibility check of a linked profile in its own short-lived browser. The page
 * reports the account it sees; `matchesAccount` (the core) decides whether it belongs here.
 * With protocol 2 the viewer's engine runs the journeys.
 */
export async function checkLinkedProfile(options: {
  profile: string; phone: string; signal: AbortSignal; checkIdleProbes: boolean; groupName?: string | undefined;
  matchesAccount: (wid: string) => Promise<boolean>; launcher?: BrowserLauncher | undefined;
}): Promise<ViewportResult> {
  const engine = await engineHello();
  if (engine?.protocol === 2) {
    // The engine runs this console's private-probe code when it takes it, so both count the same code.
    const runner = await activePrivateProbeRunner();
    const sendsRunner = engine.features.includes(PROBE_RUNNER_FEATURE);
    let found;
    try {
      found = await RemoteWhatsAppWebEngine.check({ ...options, ...(sendsRunner ? { probes: runner } : {}) });
    } catch {
      options.signal.throwIfAborted();
      return { status: 'unavailable', build: null,
        detail: 'The viewer could not run the check. Check the viewer runtime and the owner of the browser profile lock.' };
    }
    const { probeCode, probeReport, languages, ...rest } = found;
    const result: ViewportResult = { ...rest, ...(languages ? { languages } : {}) };
    if (!probeReport) return result;
    // Probe results describe the engine's probe code; the monitor checks their shape, and counts them only if the console runs the same code.
    // An engine that takes no runner reports a hash of the probe source it was built from.
    const sameCode = probeCode === runner.sha256 || (!sendsRunner && runner.revision === BUILT_IN_REVISION && probeCode === PRIVATE_PROBE_CODE_HASH);
    return sameCode ? { ...result, probeReport: probeReport as NonNullable<ViewportResult['probeReport']> }
      : { ...result, probeNote: 'The viewer was built with other private-probe code than this console. Release the viewer from this commit to check probes there.' };
  }
  const launcher = options.launcher ?? puppeteer;
  let browser: Browser;
  try {
    browser = process.env.WABP_WEB_RUNTIME_SOCKET ? await launchRuntimeBrowser(options.profile, false, viewportProtocolTimeoutMs) : await launcher.launch({
      headless: true, userDataDir: options.profile, args: puppeteerArgs(),
      ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {})
    });
  } catch {
    options.signal.throwIfAborted();
    return { status: 'unavailable', build: null,
      detail: 'Chromium could not open the linked profile. Check the viewer runtime and the owner of the browser profile lock.' };
  }
  const close = () => { void browser.close().catch(() => undefined); };
  options.signal.addEventListener('abort', close, { once: true });
  try {
    options.signal.throwIfAborted();
    return await checkLinkedViewport({ browser, phone: options.phone, signal: options.signal, checkIdleProbes: options.checkIdleProbes,
      groupName: options.groupName, matchesAccount: async page => {
        const wid = await readWhatsAppWebWid(page);
        return wid ? options.matchesAccount(wid) : false;
      } });
  } finally {
    options.signal.removeEventListener('abort', close);
    await browser.close().catch(() => undefined);
  }
}

export type ProfileLinkResult = CommandResult<'link'> | { status: 'unavailable'; detail: string };

/**
 * Links a logged-out profile with a link code that the account's primary device enters
 * (`enterCode`; a rejection ends the link with its error), in a short-lived browser of the
 * viewer. A profile already logged in is only checked. Needs a viewer engine that lists
 * LINK_CODE_FEATURE.
 */
export async function linkProfileWithCode(options: {
  profile: string; phone: string; signal: AbortSignal;
  matchesAccount: (wid: string) => Promise<boolean>;
  enterCode: (code: string) => Promise<void>;
}): Promise<ProfileLinkResult> {
  const engine = await engineHello();
  if (engine?.protocol !== 2 || !engine.features.includes(LINK_CODE_FEATURE)) {
    return { status: 'unavailable', detail: 'This WhatsApp Web viewer cannot link a workspace by itself. Release a newer viewer.' };
  }
  return RemoteWhatsAppWebEngine.link(options);
}

function puppeteerArgs(): string[] {
  const fromEnv = (process.env.PUPPETEER_ARGS ?? '').split(',').map((arg) => arg.trim()).filter(Boolean);
  const required = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--force-dark-mode'];
  return [...new Set([...fromEnv, ...required])];
}

function removeStaleChromiumProfileLocks(profilePath: string): void {
  if (chromiumProfileLockIsActive(path.join(profilePath, 'SingletonLock'))) return;
  for (const entry of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    rmSync(path.join(profilePath, entry), { force: true });
  }
}

function chromiumProfileLockIsActive(lockPath: string): boolean {
  let target = '';
  try { target = readlinkSync(lockPath); } catch { return false; }
  const separator = target.lastIndexOf('-');
  if (separator <= 0) return false;
  const pid = Number(target.slice(separator + 1));
  if (target.slice(0, separator) !== hostname() || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
