#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import puppeteer, { type Browser, type ConsoleMessage, type HTTPResponse, type Page } from 'puppeteer';

interface OperatorConsoleManifest {
  product: {
    name: string;
    version: string;
  };
  modules: OperatorConsoleModuleManifest[];
}

interface OperatorConsoleModuleManifest {
  id: string;
  title: string;
  pages: OperatorConsolePageDescriptor[];
}

interface OperatorConsolePageDescriptor {
  id: string;
  title: string;
  navLabel: string;
  path: string;
  renderer: string;
  order: number;
}

interface ViewportProfile {
  name: string;
  width: number;
  height: number;
  isMobile: boolean;
  hasTouch: boolean;
}

interface BrowserEvent {
  at: string;
  kind: 'console' | 'pageerror' | 'requestfailed' | 'http';
  pageId?: string | undefined;
  viewport?: string | undefined;
  message: string;
  url?: string | undefined;
  status?: number | undefined;
}

interface PageVisit {
  at: string;
  pageId: string;
  title: string;
  renderer: string;
  path: string;
  viewport: string;
  durationMs: number;
  bodyTextLength: number;
}

interface SoakReport {
  status: 'passed' | 'failed';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  config: {
    baseUrl: string;
    baseUrlSource: BaseUrlSource;
    authMode: 'auto' | 'browser' | 'api';
    durationMs: number;
    pageDwellMs: number;
    viewportNames: string[];
    headed: boolean;
    adminToken: 'configured' | 'missing';
    authTokenSource: AuthTokenSource;
  };
  manifest?: {
    product: string;
    version: string;
    moduleCount: number;
    pageCount: number;
  } | undefined;
  visits: PageVisit[];
  events: BrowserEvent[];
  artifactsDir: string;
  error?: string | undefined;
}

interface RunContext {
  currentPageId?: string | undefined;
  currentViewport?: string | undefined;
  events: BrowserEvent[];
}

interface Config {
  baseUrl: string;
  baseUrlSource: BaseUrlSource;
  baseUrlExplicit: boolean;
  adminToken: string;
  authTokenSource: AuthTokenSource;
  authMode: 'auto' | 'browser' | 'api';
  durationMs: number;
  pageDwellMs: number;
  requestTimeoutMs: number;
  headed: boolean;
  viewports: ViewportProfile[];
  artifactsDir: string;
  executablePath?: string | undefined;
}

type AuthTokenSource = 'env' | 'default' | 'launcher';
type BaseUrlSource = 'env' | 'default' | 'launcher-public-origin';

const DEFAULT_ADMIN_TOKEN = 'dev-only-change-me-operator-console-token';
const DEFAULT_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_PAGE_DWELL_MS = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const VIEWPORTS: Record<string, ViewportProfile> = {
  desktop: { name: 'desktop', width: 1440, height: 1000, isMobile: false, hasTouch: false },
  mobile: { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true }
};

async function main(): Promise<void> {
  const startedAt = new Date();
  const config = loadConfig(startedAt);
  mkdirSync(config.artifactsDir, { recursive: true });
  const report: SoakReport = {
    status: 'failed',
    startedAt: startedAt.toISOString(),
    finishedAt: '',
    durationMs: 0,
    config: {
      baseUrl: config.baseUrl,
      baseUrlSource: config.baseUrlSource,
      authMode: config.authMode,
      durationMs: config.durationMs,
      pageDwellMs: config.pageDwellMs,
      viewportNames: config.viewports.map((viewport) => viewport.name),
      headed: config.headed,
      adminToken: config.adminToken ? 'configured' : 'missing',
      authTokenSource: config.authTokenSource
    },
    visits: [],
    events: [],
    artifactsDir: config.artifactsDir
  };

  try {
    await waitForHealth(config);
    await hydrateBrowserOrigin(config);
    report.config.baseUrl = config.baseUrl;
    report.config.baseUrlSource = config.baseUrlSource;
    await hydrateAuthToken(config);
    report.config.authTokenSource = config.authTokenSource;
    await verifyInvalidTokenRejected(config);
    const browser = await launchBrowser(config);
    try {
      const page = await browser.newPage();
      const runContext: RunContext = { events: report.events };
      await signIn(page, config);
      attachBrowserEventCapture(page, runContext);
      const manifest = await fetchPrivateManifest(page);
      const pages = pagesFromManifest(manifest);
      report.manifest = {
        product: manifest.product.name,
        version: manifest.product.version,
        moduleCount: manifest.modules.length,
        pageCount: pages.length
      };
      if (pages.length === 0) {
        throw new Error('Operator console private manifest did not declare any pages.');
      }

      await verifyResponsiveShell(page, config, runContext);
      await runPageLoop(page, pages, config, runContext, report.visits);
      assertNoBrowserEvents(report.events);
      report.status = 'passed';
    } finally {
      await browser.close();
    }
  } catch (error) {
    report.error = error instanceof Error ? error.stack ?? error.message : String(error);
    process.exitCode = 1;
  } finally {
    const finishedAt = new Date();
    report.finishedAt = finishedAt.toISOString();
    report.durationMs = finishedAt.getTime() - startedAt.getTime();
    writeFileSync(path.join(config.artifactsDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({
      status: report.status,
      pagesVisited: report.visits.length,
      browserEvents: report.events.length,
      artifactsDir: report.artifactsDir,
      error: report.error ? firstLine(report.error) : undefined
    }, null, 2));
  }
}

function loadConfig(startedAt: Date): Config {
  const configuredBaseUrl = process.env.OPERATOR_CONSOLE_SOAK_BASE_URL;
  const baseUrl = withoutTrailingSlash(configuredBaseUrl ?? 'http://localhost:3100');
  const configuredAdminToken = process.env.OPERATOR_CONSOLE_ADMIN_TOKEN;
  const adminToken = configuredAdminToken ?? DEFAULT_ADMIN_TOKEN;
  const authTokenSource: AuthTokenSource = configuredAdminToken ? 'env' : 'default';
  const authMode = envAuthMode('OPERATOR_CONSOLE_SOAK_AUTH_MODE', 'auto');
  const durationMs = envInteger('OPERATOR_CONSOLE_SOAK_DURATION_MS', DEFAULT_DURATION_MS, 1_000, 24 * 60 * 60 * 1000);
  const pageDwellMs = envInteger('OPERATOR_CONSOLE_SOAK_PAGE_DWELL_MS', DEFAULT_PAGE_DWELL_MS, 0, 60_000);
  const requestTimeoutMs = envInteger('OPERATOR_CONSOLE_SOAK_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, 1_000, 120_000);
  const headed = process.env.OPERATOR_CONSOLE_SOAK_HEADED === '1';
  const viewportNames = (process.env.OPERATOR_CONSOLE_SOAK_VIEWPORTS ?? 'desktop,mobile')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const viewports = viewportNames.map((name) => {
    const viewport = VIEWPORTS[name];
    if (!viewport) {
      throw new Error(`Unknown viewport "${name}". Supported values: ${Object.keys(VIEWPORTS).join(', ')}.`);
    }
    return viewport;
  });
  if (viewports.length === 0) {
    throw new Error('At least one operator-console soak viewport is required.');
  }
  const timestamp = startedAt.toISOString().replace(/[:.]/g, '-');
  return {
    baseUrl,
    baseUrlSource: configuredBaseUrl ? 'env' : 'default',
    baseUrlExplicit: Boolean(configuredBaseUrl),
    adminToken,
    authTokenSource,
    authMode,
    durationMs,
    pageDwellMs,
    requestTimeoutMs,
    headed,
    viewports,
    artifactsDir: process.env.OPERATOR_CONSOLE_SOAK_ARTIFACTS_DIR ?? path.join('tmp', 'operator-console-browser-soak', timestamp),
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH
  };
}

async function waitForHealth(config: Config): Promise<void> {
  const deadline = Date.now() + config.requestTimeoutMs;
  let lastError = '';
  do {
    try {
      const response = await fetch(`${config.baseUrl}/health`);
      if (response.ok) {
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  } while (Date.now() < deadline);
  throw new Error(`Operator console health check did not pass at ${config.baseUrl}/health: ${lastError}`);
}

async function hydrateBrowserOrigin(config: Config): Promise<void> {
  if (config.baseUrlExplicit) {
    return;
  }
  const publicOrigin = await discoverPublicOrigin(config);
  if (!publicOrigin || publicOrigin === config.baseUrl) {
    return;
  }
  if (await originIsHealthy(publicOrigin, config.requestTimeoutMs)) {
    config.baseUrl = publicOrigin;
    config.baseUrlSource = 'launcher-public-origin';
  }
}

async function discoverPublicOrigin(config: Config): Promise<string | null> {
  try {
    const response = await fetch(`${config.baseUrl}/api/settings`);
    if (!response.ok) {
      return null;
    }
    const settings = await response.json() as { launcher?: { publicOrigin?: unknown } };
    return typeof settings.launcher?.publicOrigin === 'string' && settings.launcher.publicOrigin.trim()
      ? withoutTrailingSlash(settings.launcher.publicOrigin.trim())
      : null;
  } catch {
    return null;
  }
}

async function originIsHealthy(origin: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${origin}/health`, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function hydrateAuthToken(config: Config): Promise<void> {
  if (config.authTokenSource === 'env') {
    return;
  }
  const launchToken = await discoverLaunchToken(config);
  if (launchToken) {
    config.adminToken = launchToken;
    config.authTokenSource = 'launcher';
  }
}

async function discoverLaunchToken(config: Config): Promise<string | null> {
  try {
    const response = await fetch(`${config.baseUrl}/api/settings`);
    if (!response.ok) {
      return null;
    }
    const body = await response.text();
    const matches = Array.from(body.matchAll(/[?&]token=([A-Za-z0-9_-]+)/g));
    const last = matches.at(-1)?.[1];
    return last ? decodeURIComponent(last) : null;
  } catch {
    return null;
  }
}

async function launchBrowser(config: Config): Promise<Browser> {
  const options: Parameters<typeof puppeteer.launch>[0] = {
    headless: config.headed ? false : 'shell',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  };
  if (config.executablePath) {
    options.executablePath = config.executablePath;
  }
  return puppeteer.launch(options);
}

async function verifyInvalidTokenRejected(config: Config): Promise<void> {
  const response = await fetch(`${config.baseUrl}/api/v1/auth/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'operator-console-soak-invalid-token' })
  });
  if (response.ok) {
    throw new Error('Operator console accepted an invalid auth token.');
  }
  const body = await response.text();
  if (!body.includes('Invalid operator-console token')) {
    throw new Error(`Operator console rejected invalid auth token with an unexpected response: HTTP ${response.status} ${body}`);
  }
}

async function signIn(page: Page, config: Config): Promise<void> {
  if (config.authMode === 'api') {
    await signInWithApiSession(page, config);
    return;
  }
  await page.goto(`${config.baseUrl}/login?token=${encodeURIComponent(config.adminToken)}`, {
    waitUntil: 'domcontentloaded',
    timeout: config.requestTimeoutMs
  });
  try {
    await page.waitForFunction(
      () => location.pathname !== '/login' && Boolean(document.querySelector('.operator-shell')),
      { timeout: config.requestTimeoutMs }
    );
  } catch (error) {
    const bodyText = await page.evaluate(() => document.body.innerText).catch(() => '');
    if (config.authMode === 'auto' && bodyText.includes('Untrusted request origin')) {
      await signInWithApiSession(page, config);
      return;
    }
    await screenshot(page, config, 'browser-login-failure');
    throw error;
  }
}

async function signInWithApiSession(page: Page, config: Config): Promise<void> {
  const cookieValue = await createApiSession(config);
  const parsedBaseUrl = new URL(config.baseUrl);
  await page.setCookie({
    name: 'operator_console_session',
    value: cookieValue,
    domain: parsedBaseUrl.hostname,
    path: '/',
    httpOnly: true,
    secure: parsedBaseUrl.protocol === 'https:',
    sameSite: 'Strict'
  });
  await page.goto(`${config.baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: config.requestTimeoutMs });
  await page.waitForFunction(
    () => location.pathname !== '/login' && Boolean(document.querySelector('.operator-shell')),
    { timeout: config.requestTimeoutMs }
  );
}

async function createApiSession(config: Config): Promise<string> {
  const response = await fetch(`${config.baseUrl}/api/v1/auth/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: config.adminToken })
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Operator console auth session failed with HTTP ${response.status}: ${body}`);
  }
  const setCookie = response.headers.get('set-cookie') ?? '';
  const match = /(?:^|,\s*)operator_console_session=([^;]+)/.exec(setCookie);
  if (!match?.[1]) {
    throw new Error('Operator console auth response did not include an operator_console_session cookie.');
  }
  return decodeURIComponent(match[1]);
}

async function fetchPrivateManifest(page: Page): Promise<OperatorConsoleManifest> {
  return page.evaluate(async () => {
    const response = await fetch('/api/v1/operator-console/private-manifest');
    if (!response.ok) {
      throw new Error(`Private manifest failed with HTTP ${response.status}.`);
    }
    return await response.json() as OperatorConsoleManifest;
  });
}

async function verifyResponsiveShell(page: Page, config: Config, runContext: RunContext): Promise<void> {
  for (const viewport of config.viewports) {
    runContext.currentViewport = viewport.name;
    try {
      await page.setViewport({
        width: viewport.width,
        height: viewport.height,
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        deviceScaleFactor: viewport.isMobile ? 2 : 1
      });
      await page.goto(`${config.baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: config.requestTimeoutMs });
      await waitForSettledShell(page, config);
      if (viewport.isMobile) {
        await page.waitForFunction(
          () => !document.querySelector('.operator-sider'),
          { timeout: config.requestTimeoutMs }
        );
        await page.click('button[aria-label="Toggle navigation"]');
        await page.waitForSelector('.operator-mobile-nav', { visible: true, timeout: config.requestTimeoutMs });
        await page.keyboard.press('Escape');
      } else {
        await page.waitForSelector('.operator-sider .ant-menu', { visible: true, timeout: config.requestTimeoutMs });
      }
    } catch (error) {
      await screenshot(page, config, `${viewport.name}-responsive-shell`);
      throw error;
    }
  }
}

async function runPageLoop(
  page: Page,
  pages: OperatorConsolePageDescriptor[],
  config: Config,
  runContext: RunContext,
  visits: PageVisit[]
): Promise<void> {
  const deadline = Date.now() + config.durationMs;
  let cycle = 0;
  do {
    for (const viewport of config.viewports) {
      runContext.currentViewport = viewport.name;
      await page.setViewport({
        width: viewport.width,
        height: viewport.height,
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        deviceScaleFactor: viewport.isMobile ? 2 : 1
      });
      for (const descriptor of pages) {
        runContext.currentPageId = descriptor.id;
        const visit = await visitOperatorPage(page, descriptor, viewport, config);
        visits.push(visit);
        if (config.pageDwellMs > 0) {
          await sleep(config.pageDwellMs);
        }
      }
    }
    cycle += 1;
  } while (cycle === 0 || Date.now() < deadline);
}

async function visitOperatorPage(
  page: Page,
  descriptor: OperatorConsolePageDescriptor,
  viewport: ViewportProfile,
  config: Config
): Promise<PageVisit> {
  const route = routeForPage(descriptor);
  const startedAt = Date.now();
  try {
    await page.goto(`${config.baseUrl}${route}`, {
      waitUntil: 'domcontentloaded',
      timeout: config.requestTimeoutMs
    });
    await waitForSettledShell(page, config);
    await assertHealthyPage(page, descriptor);
    return {
      at: new Date().toISOString(),
      pageId: descriptor.id,
      title: descriptor.title,
      renderer: descriptor.renderer,
      path: route,
      viewport: viewport.name,
      durationMs: Date.now() - startedAt,
      bodyTextLength: await page.evaluate(() => document.body.innerText.length)
    };
  } catch (error) {
    await screenshot(page, config, `${viewport.name}-${descriptor.id}`);
    throw error;
  }
}

async function waitForSettledShell(page: Page, config: Config): Promise<void> {
  await page.waitForSelector('.operator-shell', { visible: true, timeout: config.requestTimeoutMs });
  await page.waitForSelector('.operator-content', { visible: true, timeout: config.requestTimeoutMs });
  await page.waitForNetworkIdle({ idleTime: 500, timeout: config.requestTimeoutMs }).catch(() => undefined);
}

async function assertHealthyPage(page: Page, descriptor: OperatorConsolePageDescriptor): Promise<void> {
  const result = await page.evaluate(() => {
    const bodyText = document.body.innerText;
    const contentText = document.querySelector('.operator-content')?.textContent ?? '';
    const resultText = Array.from(document.querySelectorAll('.ant-result')).map((node) => node.textContent ?? '').join('\n');
    const visibleSplash = Boolean(document.querySelector('.splash'));
    return { bodyText, contentText, resultText, visibleSplash };
  });
  if (result.visibleSplash) {
    throw new Error(`${descriptor.id} is still showing the bootstrap splash.`);
  }
  if (result.contentText.trim().length < 10) {
    throw new Error(`${descriptor.id} rendered too little operator-console content.`);
  }
  for (const marker of [
    'Unable to load operator console',
    'No pages registered',
    'Authentication required.',
    'Invalid operator-console token.'
  ]) {
    if (result.bodyText.includes(marker)) {
      throw new Error(`${descriptor.id} rendered failure marker: ${marker}`);
    }
  }
  if (/\b404\b/.test(result.resultText) || /error/i.test(result.resultText)) {
    throw new Error(`${descriptor.id} rendered an Ant result failure: ${result.resultText.trim()}`);
  }
}

function attachBrowserEventCapture(page: Page, runContext: RunContext): void {
  page.on('console', (message) => {
    if (consoleMessageIsFailure(message)) {
      runContext.events.push({
        at: new Date().toISOString(),
        kind: 'console',
        pageId: runContext.currentPageId,
        viewport: runContext.currentViewport,
        message: message.text()
      });
    }
  });
  page.on('pageerror', (error) => {
    runContext.events.push({
      at: new Date().toISOString(),
      kind: 'pageerror',
      pageId: runContext.currentPageId,
      viewport: runContext.currentViewport,
      message: error instanceof Error ? error.message : String(error)
    });
  });
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    if (failure?.errorText === 'net::ERR_ABORTED') {
      return;
    }
    runContext.events.push({
      at: new Date().toISOString(),
      kind: 'requestfailed',
      pageId: runContext.currentPageId,
      viewport: runContext.currentViewport,
      message: failure?.errorText ?? 'request failed',
      url: request.url()
    });
  });
  page.on('response', (response) => {
    if (responseIsUnexpectedFailure(response)) {
      runContext.events.push({
        at: new Date().toISOString(),
        kind: 'http',
        pageId: runContext.currentPageId,
        viewport: runContext.currentViewport,
        message: `${response.request().method()} ${response.url()} returned HTTP ${response.status()}`,
        url: response.url(),
        status: response.status()
      });
    }
  });
}

function responseIsUnexpectedFailure(response: HTTPResponse): boolean {
  const status = response.status();
  if (status < 400) {
    return false;
  }
  const url = new URL(response.url());
  if (url.pathname === '/favicon.ico' && status === 404) {
    return false;
  }
  return true;
}

function consoleMessageIsFailure(message: ConsoleMessage): boolean {
  if (message.type() !== 'error' && message.type() !== 'assert') {
    return false;
  }
  const text = message.text();
  return !text.includes('ResizeObserver loop completed with undelivered notifications');
}

function assertNoBrowserEvents(events: BrowserEvent[]): void {
  if (events.length === 0) {
    return;
  }
  const preview = events.slice(0, 5).map((event) => `${event.kind}: ${event.message}`).join('\n');
  throw new Error(`Browser soak captured ${events.length} unexpected browser/API event(s):\n${preview}`);
}

function pagesFromManifest(manifest: OperatorConsoleManifest): OperatorConsolePageDescriptor[] {
  return manifest.modules
    .flatMap((module) => module.pages.map((page) => ({ ...page })))
    .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
}

function routeForPage(page: OperatorConsolePageDescriptor): string {
  return page.path.startsWith('/') ? page.path : `/pages/${encodeURIComponent(page.id)}`;
}

async function screenshot(page: Page, config: Config, name: string): Promise<void> {
  const fileName = `${safeFileName(name)}-${Date.now()}.png`;
  await page.screenshot({ path: path.join(config.artifactsDir, fileName), fullPage: true }).catch(() => undefined);
}

function envInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function envAuthMode(name: string, fallback: Config['authMode']): Config['authMode'] {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  if (raw === 'auto' || raw === 'browser' || raw === 'api') {
    return raw;
  }
  throw new Error(`${name} must be one of: auto, browser, api.`);
}

function withoutTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function safeFileName(value: string): string {
  return value.replace(/[^a-z0-9_.-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'screenshot';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function firstLine(value: string): string {
  return value.split('\n')[0] ?? value;
}

void main();
