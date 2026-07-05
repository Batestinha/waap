#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import puppeteer, { type Browser, type ConsoleMessage, type HTTPRequest, type HTTPResponse, type Page } from 'puppeteer';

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

interface InteractionVisit {
  at: string;
  pageId: string;
  title: string;
  path: string;
  viewport: string;
  durationMs: number;
  formsSeen: number;
  tabsSeen: number;
  tabsClicked: number;
  inputsSeen: number;
  inputsChanged: number;
  textareasSeen: number;
  textareasChanged: number;
  nativeSelectsSeen: number;
  nativeSelectsChanged: number;
  nativeSelectOptionsSeen: number;
  nativeSelectOptionsSelected: number;
  antSelectsSeen: number;
  antSelectsChanged: number;
  antSelectOptionsSeen: number;
  antSelectOptionsClicked: number;
  checkboxesSeen: number;
  checkboxesToggled: number;
  radiosSeen: number;
  radiosSelected: number;
  switchesSeen: number;
  switchesToggled: number;
  uploadsSeen: number;
  uploadsAttached: number;
  buttonsSeen: number;
  buttonsClicked: number;
  submitButtonsClicked: number;
  buttonsSkipped: number;
  residualButtonPasses: number;
  drawersOpened: number;
  modalsOpened: number;
  actionRunnerOptionsSeen: number;
  actionRunnerSubmissions: number;
}

interface InteractionTotals extends Omit<InteractionVisit, 'at' | 'pageId' | 'title' | 'path' | 'viewport' | 'durationMs'> {
  visits: number;
  mutationRequestsBlocked: number;
  dialogsAccepted: number;
  skipped: number;
}

interface InteractionSkip {
  at: string;
  pageId?: string | undefined;
  viewport?: string | undefined;
  kind: 'button' | 'element' | 'upload' | 'action-runner';
  label: string;
  reason: string;
}

interface BlockedMutation {
  at: string;
  pageId?: string | undefined;
  viewport?: string | undefined;
  method: string;
  url: string;
  postDataBytes: number;
  responseKind: string;
}

interface BrowserDialogRecord {
  at: string;
  pageId?: string | undefined;
  viewport?: string | undefined;
  type: string;
  message: string;
  action: 'accepted';
}

interface ScrollLayoutCheck {
  at: string;
  pageId?: string | undefined;
  viewport?: string | undefined;
  name: string;
  selector: string;
  required: boolean;
  present: boolean;
  scrolled: boolean;
  elementScrollDelta: number;
  windowScrollDelta: number;
  clientHeight: number;
  scrollHeight: number;
  overflowY: string;
}

interface ScrollLayoutFailure {
  at: string;
  pageId?: string | undefined;
  viewport?: string | undefined;
  name: string;
  selector: string;
  details: string;
  metadata?: Record<string, string | number | boolean | null> | undefined;
}

interface ScrollLayoutReport {
  checks: ScrollLayoutCheck[];
  failures: ScrollLayoutFailure[];
}

interface SemanticInteractionFailure {
  at: string;
  pageId?: string | undefined;
  viewport?: string | undefined;
  kind: 'blocked-mutation-success' | 'blocked-mutation-without-error' | 'inert-command';
  label: string;
  details: string;
  metadata?: SemanticFailureMetadata | undefined;
}

type SemanticFailureMetadata = Record<string, string | number | boolean | null>;

interface InteractionReport {
  mode: InteractionMode;
  visits: InteractionVisit[];
  totals: InteractionTotals;
  skipped: InteractionSkip[];
  blockedMutations: BlockedMutation[];
  dialogs: BrowserDialogRecord[];
  semanticFailures: SemanticInteractionFailure[];
}

interface DriftReport {
  enabled: boolean;
  initialBuildId: string | null;
  injectedBuildId: string | null;
  staleHeaderSeen: boolean;
  notificationSeen: boolean;
  refreshClicked: boolean;
  recovered: boolean;
  failures: string[];
}

interface NoticeSnapshot {
  kind: 'success' | 'error' | 'warning' | 'info' | 'unknown';
  text: string;
}

interface InteractionSignal {
  url: string;
  contentText: string;
  actionResultText: string;
  validationText: string;
  messages: NoticeSnapshot[];
  surfaces: SurfaceCounts;
  blockedMutationCount: number;
}

interface BlockedMutationResponse {
  responseKind: string;
  body: unknown;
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
    interactionDelayMs: number;
    viewportNames: string[];
    headed: boolean;
    interactionMode: InteractionMode;
    driftMode: boolean;
    uiDepth: UiDepth;
    uiOptionLimit: number;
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
  layout: ScrollLayoutReport;
  interactions: InteractionReport;
  drift: DriftReport;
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
  interactionDelayMs: number;
  requestTimeoutMs: number;
  headed: boolean;
  interactionMode: InteractionMode;
  driftMode: boolean;
  uiDepth: UiDepth;
  uiOptionLimit: number;
  viewports: ViewportProfile[];
  artifactsDir: string;
  executablePath?: string | undefined;
}

type AuthTokenSource = 'env' | 'default' | 'launcher';
type BaseUrlSource = 'env' | 'default' | 'launcher-public-origin';
type InteractionMode = 'safe' | 'off';
type InteractionScope = 'page' | 'overlay' | 'all';
type UiDepth = 'standard' | 'deep';

interface InteractiveElement {
  id: string;
  surface: 'page' | 'drawer' | 'modal' | 'popover' | 'select-dropdown' | 'unknown';
  tag: string;
  type: string;
  role: string;
  text: string;
  label: string;
  ariaLabel: string;
  ariaControls: string;
  ariaExpanded: string;
  title: string;
  placeholder: string;
  name: string;
  value: string;
  classes: string;
  disabled: boolean;
  checked: boolean;
  href: string;
  domPath: string;
  surfaceTitle: string;
  cardTitle: string;
  formText: string;
  validationText: string;
  dataAttributes: Record<string, string>;
}

interface SurfaceCounts {
  drawers: number;
  modals: number;
  popovers: number;
}

const DEFAULT_ADMIN_TOKEN = 'dev-only-change-me-operator-console-token';
const DEFAULT_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_PAGE_DWELL_MS = 1000;
const DEFAULT_INTERACTION_DELAY_MS = 75;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_UNLIMITED_UI_OPTION_CLICKS = 250;
const FRONTEND_BUILD_REQUEST_HEADER = 'x-operator-console-frontend-build-id';
const FRONTEND_BUILD_RESPONSE_HEADER = 'x-operator-console-served-frontend-build-id';
const FRONTEND_STALE_RESPONSE_HEADER = 'x-operator-console-frontend-stale';
const FRONTEND_UPDATE_NOTICE_MESSAGE = 'Operator console update available';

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
      interactionDelayMs: config.interactionDelayMs,
      viewportNames: config.viewports.map((viewport) => viewport.name),
      headed: config.headed,
      interactionMode: config.interactionMode,
      driftMode: config.driftMode,
      uiDepth: config.uiDepth,
      uiOptionLimit: config.uiOptionLimit,
      adminToken: config.adminToken ? 'configured' : 'missing',
      authTokenSource: config.authTokenSource
    },
    visits: [],
    layout: { checks: [], failures: [] },
    interactions: emptyInteractionReport(config.interactionMode),
    drift: emptyDriftReport(config.driftMode),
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
      attachDialogCapture(page, runContext, report.interactions);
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

      if (config.driftMode) {
        await verifyFrontendDrift(page, config, runContext, report.drift);
      }
      await installSafeMutationBlocker(page, runContext, report.interactions);
      await verifyResponsiveShell(page, config, runContext, report.layout);
      await runPageLoop(page, pages, config, runContext, report);
      assertNoScrollLayoutFailures(report.layout.failures);
      assertNoBrowserEvents(report.events);
      assertNoSemanticInteractionFailures(report.interactions.semanticFailures);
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
    report.interactions.totals = interactionTotals(report.interactions);
    writeFileSync(path.join(config.artifactsDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({
      status: report.status,
      pagesVisited: report.visits.length,
      layoutChecks: report.layout.checks.length,
      layoutFailures: report.layout.failures.length,
      interactionVisits: report.interactions.visits.length,
      interactions: report.interactions.totals,
      drift: report.drift.enabled ? {
        initialBuildId: report.drift.initialBuildId,
        staleHeaderSeen: report.drift.staleHeaderSeen,
        notificationSeen: report.drift.notificationSeen,
        refreshClicked: report.drift.refreshClicked,
        recovered: report.drift.recovered,
        failures: report.drift.failures.length
      } : undefined,
      semanticFailures: report.interactions.semanticFailures.length,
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
  const interactionDelayMs = envInteger('OPERATOR_CONSOLE_SOAK_INTERACTION_DELAY_MS', DEFAULT_INTERACTION_DELAY_MS, 0, 5_000);
  const requestTimeoutMs = envInteger('OPERATOR_CONSOLE_SOAK_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, 1_000, 120_000);
  const headed = process.env.OPERATOR_CONSOLE_SOAK_HEADED === '1';
  const interactionMode = envInteractionMode('OPERATOR_CONSOLE_SOAK_INTERACTIONS', 'safe');
  const driftMode = process.env.OPERATOR_CONSOLE_SOAK_DRIFT === '1';
  const uiDepth = envUiDepth('OPERATOR_CONSOLE_SOAK_UI_DEPTH', 'standard');
  const uiOptionLimit = envInteger('OPERATOR_CONSOLE_SOAK_UI_OPTION_LIMIT', uiDepth === 'deep' ? 12 : 1, 0, 1_000);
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
    interactionDelayMs,
    requestTimeoutMs,
    headed,
    interactionMode,
    driftMode,
    uiDepth,
    uiOptionLimit,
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

async function verifyFrontendDrift(
  page: Page,
  config: Config,
  runContext: RunContext,
  drift: DriftReport
): Promise<void> {
  const viewport = config.viewports[0] ?? VIEWPORTS.desktop;
  runContext.currentPageId = 'frontend-drift';
  runContext.currentViewport = viewport.name;
  await page.setViewport({
    width: viewport.width,
    height: viewport.height,
    isMobile: viewport.isMobile,
    hasTouch: viewport.hasTouch,
    deviceScaleFactor: viewport.isMobile ? 2 : 1
  });

  const initialBuildId = await readServedFrontendBuildId(page);
  drift.initialBuildId = initialBuildId;
  if (!initialBuildId) {
    failDrift(drift, `API responses did not include ${FRONTEND_BUILD_RESPONSE_HEADER}.`);
  }

  const injectedBuildId = `operator-console-soak-stale-${Date.now()}`;
  drift.injectedBuildId = injectedBuildId;
  let staleRequest: HTTPRequest | null = null;
  const requestHandler = (request: HTTPRequest) => {
    void (async () => {
      if (!staleRequest && shouldInjectStaleBuildHeader(request, config)) {
        staleRequest = request;
        await request.continue({
          headers: {
            ...request.headers(),
            [FRONTEND_BUILD_REQUEST_HEADER]: injectedBuildId
          }
        });
        return;
      }
      await request.continue();
    })().catch(() => undefined);
  };
  const responseHandler = (response: HTTPResponse) => {
    if (staleRequest && response.request() === staleRequest) {
      drift.staleHeaderSeen = responseHeader(response, FRONTEND_STALE_RESPONSE_HEADER) === 'true';
    }
  };

  await page.setRequestInterception(true);
  page.on('request', requestHandler);
  page.on('response', responseHandler);
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: config.requestTimeoutMs });
    await waitForSettledShell(page, config);
    if (!staleRequest) {
      failDrift(drift, 'No frontend API request was available for stale build injection.');
    }
    if (!drift.staleHeaderSeen) {
      failDrift(drift, `Injected stale build request did not receive ${FRONTEND_STALE_RESPONSE_HEADER}: true.`);
    }
    await waitForFrontendUpdateNotice(page, config);
    drift.notificationSeen = true;
    await clickFrontendUpdateRefresh(page, config, drift);
    await waitForSettledShell(page, config);
    await assertRecoveredFrontendApi(page, initialBuildId, drift);
    drift.recovered = true;
  } finally {
    page.off('request', requestHandler);
    page.off('response', responseHandler);
    await page.setRequestInterception(false).catch(() => undefined);
    runContext.currentPageId = undefined;
    runContext.currentViewport = undefined;
  }
}

async function readServedFrontendBuildId(page: Page): Promise<string | null> {
  return page.evaluate(async ({ responseHeaderName }) => {
    const response = await fetch('/api/v1/health', { cache: 'no-store' });
    return response.headers.get(responseHeaderName);
  }, { responseHeaderName: FRONTEND_BUILD_RESPONSE_HEADER });
}

function shouldInjectStaleBuildHeader(request: HTTPRequest, config: Config): boolean {
  if (request.method().toUpperCase() !== 'GET') {
    return false;
  }
  const base = new URL(config.baseUrl);
  const parsed = new URL(request.url());
  return parsed.origin === base.origin && parsed.pathname.startsWith('/api/');
}

async function waitForFrontendUpdateNotice(page: Page, config: Config): Promise<void> {
  await page.waitForFunction((message) => {
    return Array.from(document.querySelectorAll('.ant-notification-notice'))
      .some((notice) => {
        const text = notice.textContent ?? '';
        return text.includes(message) && text.includes('Refresh');
      });
  }, { timeout: config.requestTimeoutMs }, FRONTEND_UPDATE_NOTICE_MESSAGE);
}

async function clickFrontendUpdateRefresh(page: Page, config: Config, drift: DriftReport): Promise<void> {
  const clicked = await page.evaluate((message) => {
    const notice = Array.from(document.querySelectorAll('.ant-notification-notice'))
      .find((candidate) => (candidate.textContent ?? '').includes(message));
    const button = Array.from(notice?.querySelectorAll('button') ?? [])
      .find((candidate) => (candidate.textContent ?? '').trim() === 'Refresh');
    if (!(button instanceof HTMLButtonElement)) {
      return false;
    }
    button.click();
    return true;
  }, FRONTEND_UPDATE_NOTICE_MESSAGE);
  if (!clicked) {
    failDrift(drift, 'Frontend update notification did not expose a Refresh button.');
  }
  drift.refreshClicked = true;
  await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: config.requestTimeoutMs }).catch(() => undefined);
}

async function assertRecoveredFrontendApi(page: Page, buildId: string, drift: DriftReport): Promise<void> {
  const result = await page.evaluate(async ({ requestHeaderName, responseHeaderName, currentBuildId }) => {
    const response = await fetch('/api/v1/health', {
      cache: 'no-store',
      headers: {
        [requestHeaderName]: currentBuildId
      }
    });
    return {
      ok: response.ok,
      stale: response.headers.get(responseHeaderName)
    };
  }, {
    requestHeaderName: FRONTEND_BUILD_REQUEST_HEADER,
    responseHeaderName: FRONTEND_STALE_RESPONSE_HEADER,
    currentBuildId: buildId
  });
  if (!result.ok) {
    failDrift(drift, 'Post-refresh health check failed.');
  }
  if (result.stale === 'true') {
    failDrift(drift, 'Post-refresh API request was still marked stale.');
  }
}

function failDrift(drift: DriftReport, message: string): never {
  drift.failures.push(message);
  throw new Error(`Frontend drift soak failed: ${message}`);
}

async function verifyResponsiveShell(
  page: Page,
  config: Config,
  runContext: RunContext,
  layout: ScrollLayoutReport
): Promise<void> {
  for (const viewport of config.viewports) {
    runContext.currentViewport = viewport.name;
    runContext.currentPageId = 'shell';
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
        await verifyScrollProbe(page, {
          name: 'mobile navigation drawer',
          selector: '.operator-mobile-nav .ant-drawer-body',
          required: true
        }, runContext, layout);
        await page.keyboard.press('Escape');
      } else {
        await page.waitForSelector('.operator-sider .ant-menu', { visible: true, timeout: config.requestTimeoutMs });
        await verifyScrollProbe(page, {
          name: 'desktop navigation sidebar',
          selector: '.operator-sider .ant-layout-sider-children',
          required: true
        }, runContext, layout);
      }
    } catch (error) {
      await screenshot(page, config, `${viewport.name}-responsive-shell`);
      throw error;
    } finally {
      await cleanupScrollProbes(page);
    }
  }
  runContext.currentPageId = undefined;
}

async function runPageLoop(
  page: Page,
  pages: OperatorConsolePageDescriptor[],
  config: Config,
  runContext: RunContext,
  report: SoakReport
): Promise<void> {
  const deadline = Date.now() + config.durationMs;
  const exercised = new Set<string>();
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
        console.error(`[operator-console-soak] visit ${viewport.name} ${descriptor.id}`);
        const visit = await visitOperatorPage(page, descriptor, viewport, config);
        report.visits.push(visit);
        await verifyScrollLayout(page, viewport, runContext, report.layout);
        const exerciseKey = `${descriptor.id}:${viewport.name}`;
        if (config.interactionMode !== 'off' && !exercised.has(exerciseKey)) {
          console.error(`[operator-console-soak] interact ${viewport.name} ${descriptor.id}`);
          const interactionVisit = await exerciseOperatorPage(page, descriptor, viewport, config, runContext, report.interactions);
          report.interactions.visits.push(interactionVisit);
          console.error(`[operator-console-soak] interacted ${viewport.name} ${descriptor.id}: buttons=${interactionVisit.buttonsClicked}, inputs=${interactionVisit.inputsChanged}, selects=${interactionVisit.antSelectsChanged + interactionVisit.nativeSelectsChanged}, blockedMutations=${report.interactions.blockedMutations.length}`);
          exercised.add(exerciseKey);
        }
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

interface ScrollProbeSpec {
  name: string;
  selector: string;
  required: boolean;
}

interface PreparedScrollProbe {
  id: string;
  name: string;
  selector: string;
  required: boolean;
  beforeElementScrollTop: number;
  beforeWindowScrollY: number;
  clientHeight: number;
  scrollHeight: number;
  overflowY: string;
  centerX: number;
  centerY: number;
}

async function verifyScrollLayout(
  page: Page,
  viewport: ViewportProfile,
  runContext: RunContext,
  layout: ScrollLayoutReport
): Promise<void> {
  if (viewport.isMobile) {
    return;
  }
  await verifyScrollProbe(page, {
    name: 'desktop navigation sidebar',
    selector: '.operator-sider .ant-layout-sider-children',
    required: true
  }, runContext, layout);
  await verifyScrollProbe(page, {
    name: 'workbench rail',
    selector: '.operator-workbench-rail',
    required: false
  }, runContext, layout);
  await verifyScrollProbe(page, {
    name: 'log/output block',
    selector: '.log-block',
    required: false
  }, runContext, layout);
  await verifyScrollProbe(page, {
    name: 'bounded picker list',
    selector: '.account-picker-list',
    required: false
  }, runContext, layout);
  await cleanupScrollProbes(page);
}

async function verifyScrollProbe(
  page: Page,
  spec: ScrollProbeSpec,
  runContext: RunContext,
  layout: ScrollLayoutReport
): Promise<void> {
  const prepared = await prepareScrollProbe(page, spec);
  if (!prepared) {
    const check = scrollLayoutCheck(runContext, spec, {
      present: false,
      scrolled: false,
      elementScrollDelta: 0,
      windowScrollDelta: 0,
      clientHeight: 0,
      scrollHeight: 0,
      overflowY: ''
    });
    layout.checks.push(check);
    if (spec.required) {
      layout.failures.push({
        at: check.at,
        pageId: check.pageId,
        viewport: check.viewport,
        name: spec.name,
        selector: spec.selector,
        details: 'Required scroll region was not present.'
      });
    }
    return;
  }

  await page.mouse.move(prepared.centerX, prepared.centerY);
  await page.mouse.wheel({ deltaY: 420 });
  await sleep(100);

  const result = await page.evaluate((id) => {
    const element = document.querySelector(`[data-operator-scroll-probe-id="${id}"]`);
    if (!(element instanceof HTMLElement)) {
      return null;
    }
    return {
      elementScrollTop: element.scrollTop,
      windowScrollY: window.scrollY,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflowY: window.getComputedStyle(element).overflowY
    };
  }, prepared.id);
  if (!result) {
    layout.failures.push({
      at: new Date().toISOString(),
      pageId: runContext.currentPageId,
      viewport: runContext.currentViewport,
      name: spec.name,
      selector: spec.selector,
      details: 'Scroll probe target disappeared before verification.'
    });
    return;
  }

  const elementScrollDelta = result.elementScrollTop - prepared.beforeElementScrollTop;
  const windowScrollDelta = result.windowScrollY - prepared.beforeWindowScrollY;
  const scrolled = elementScrollDelta >= 24 && Math.abs(windowScrollDelta) <= 4;
  const check = scrollLayoutCheck(runContext, spec, {
    present: true,
    scrolled,
    elementScrollDelta,
    windowScrollDelta,
    clientHeight: result.clientHeight,
    scrollHeight: result.scrollHeight,
    overflowY: result.overflowY
  });
  layout.checks.push(check);
  if (!scrolled) {
    layout.failures.push({
      at: check.at,
      pageId: check.pageId,
      viewport: check.viewport,
      name: spec.name,
      selector: spec.selector,
      details: 'Expected this bounded UI region to consume wheel scrolling without moving the top-level page.',
      metadata: {
        elementScrollDelta,
        windowScrollDelta,
        clientHeight: result.clientHeight,
        scrollHeight: result.scrollHeight,
        overflowY: result.overflowY,
        required: spec.required
      }
    });
  }
}

async function prepareScrollProbe(page: Page, spec: ScrollProbeSpec): Promise<PreparedScrollProbe | null> {
  return page.evaluate((probeSpec) => {
    const target = Array.from(document.querySelectorAll(probeSpec.selector))
      .find((candidate): candidate is HTMLElement => candidate instanceof HTMLElement && isVisibleForScrollProbe(candidate));
    if (!target) {
      return null;
    }
    const id = `operator-scroll-probe-${Math.random().toString(36).slice(2)}`;
    target.setAttribute('data-operator-scroll-probe-id', id);
    target.querySelectorAll('[data-operator-scroll-probe-filler="true"]').forEach((node) => node.remove());
    const filler = document.createElement('span');
    filler.setAttribute('data-operator-scroll-probe-filler', 'true');
    filler.textContent = 'Operator console scroll probe';
    Object.assign(filler.style, {
      display: 'block',
      width: '1px',
      height: '1800px',
      minHeight: '1800px',
      pointerEvents: 'none'
    });
    target.appendChild(filler);
    target.scrollTop = 0;
    target.scrollLeft = 0;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = target.getBoundingClientRect();
    const centerX = clamp(rect.left + Math.min(rect.width / 2, 120), 2, window.innerWidth - 2);
    const centerY = clamp(rect.top + Math.min(rect.height / 2, 120), 2, window.innerHeight - 2);
    return {
      id,
      name: probeSpec.name,
      selector: probeSpec.selector,
      required: probeSpec.required,
      beforeElementScrollTop: target.scrollTop,
      beforeWindowScrollY: window.scrollY,
      clientHeight: target.clientHeight,
      scrollHeight: target.scrollHeight,
      overflowY: window.getComputedStyle(target).overflowY,
      centerX,
      centerY
    };

    function clamp(value: number, min: number, max: number): number {
      return Math.min(Math.max(value, min), max);
    }

    function isVisibleForScrollProbe(element: HTMLElement): boolean {
      if (element.closest('[hidden], [aria-hidden="true"], .ant-drawer-hidden, .ant-select-dropdown-hidden')) {
        return false;
      }
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
    }
  }, spec);
}

async function cleanupScrollProbes(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelectorAll('[data-operator-scroll-probe-filler="true"]').forEach((node) => node.remove());
    document.querySelectorAll('[data-operator-scroll-probe-id]').forEach((node) => {
      if (node instanceof HTMLElement) {
        node.removeAttribute('data-operator-scroll-probe-id');
        node.scrollTop = 0;
      }
    });
    window.scrollTo(window.scrollX, 0);
  }).catch(() => undefined);
}

function scrollLayoutCheck(
  runContext: RunContext,
  spec: ScrollProbeSpec,
  result: Omit<ScrollLayoutCheck, 'at' | 'pageId' | 'viewport' | 'name' | 'selector' | 'required'>
): ScrollLayoutCheck {
  return {
    at: new Date().toISOString(),
    pageId: runContext.currentPageId,
    viewport: runContext.currentViewport,
    name: spec.name,
    selector: spec.selector,
    required: spec.required,
    ...result
  };
}

async function exerciseOperatorPage(
  page: Page,
  descriptor: OperatorConsolePageDescriptor,
  viewport: ViewportProfile,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport
): Promise<InteractionVisit> {
  const route = routeForPage(descriptor);
  const startedAt = Date.now();
  const visit = emptyInteractionVisit(descriptor, viewport, route);
  try {
    await prepareInteractionHarness(page);
    visit.formsSeen = await countVisibleElements(page, 'form', 'all');
    await exerciseTargetedSemanticProbes(page, descriptor, config, runContext, interactions, visit);
    await exerciseVisibleControls(page, config, runContext, interactions, visit, 'all');
    await exerciseTabs(page, config, runContext, interactions, visit);
    await exerciseActionRunner(page, config, runContext, interactions, visit);
    await closeTransientSurfaces(page, config, visit);
    await exerciseButtons(page, config, runContext, interactions, visit, 'page', 0);
    if (config.uiDepth === 'deep') {
      await exerciseResidualPageButtons(page, config, runContext, interactions, visit);
    }
    if (visit.uploadsSeen === 0) {
      recordSkip(interactions, runContext, 'upload', 'file input', 'No upload controls are rendered on this page.');
    }
    await closeTransientSurfaces(page, config, visit);
    await restoreOperatorRoute(page, descriptor, viewport, config);
    await assertHealthyPage(page, descriptor);
  } catch (error) {
    await screenshot(page, config, `${viewport.name}-${descriptor.id}-interactions`);
    throw error;
  } finally {
    visit.durationMs = Date.now() - startedAt;
  }
  return visit;
}

async function prepareInteractionHarness(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as typeof window & { __operatorConsoleSoakSeq?: number; __operatorConsoleSoakWindowOpen?: unknown[] };
    state.__operatorConsoleSoakSeq ??= 0;
    state.__operatorConsoleSoakWindowOpen ??= [];
    if (!('__operatorConsoleSoakOriginalOpen' in state)) {
      const originalOpen = window.open.bind(window);
      Object.defineProperty(state, '__operatorConsoleSoakOriginalOpen', { value: originalOpen });
      window.open = ((url?: string | URL) => {
        state.__operatorConsoleSoakWindowOpen?.push(String(url ?? ''));
        return null;
      }) as typeof window.open;
    }
  });
}

async function exerciseVisibleControls(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit,
  scope: InteractionScope
): Promise<void> {
  await exerciseTextInputs(page, config, visit, scope);
  await exerciseTextareas(page, config, visit, scope);
  await exerciseNativeSelects(page, config, runContext, interactions, visit, scope);
  await exerciseAntSelects(page, config, runContext, interactions, visit, scope);
  await exerciseCheckboxes(page, config, visit, scope);
  await exerciseRadios(page, config, visit, scope);
  await exerciseSwitches(page, config, visit, scope);
  await exerciseUploads(page, config, runContext, interactions, visit, scope);
}

async function exerciseTabs(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit
): Promise<void> {
  const tabs = await collectElements(page, '.ant-tabs-tab:not(.ant-tabs-tab-disabled)', 'all');
  visit.tabsSeen += tabs.length;
  for (const tab of tabs) {
    if (!(await clickMarkedElement(page, tab.id))) {
      continue;
    }
    visit.tabsClicked += 1;
    await settleAfterInteraction(page, config);
    await exerciseVisibleControls(page, config, runContext, interactions, visit, 'all');
  }
}

async function exerciseTextInputs(page: Page, config: Config, visit: InteractionVisit, scope: InteractionScope): Promise<void> {
  const inputs = await collectElements(page, [
    'input:not([type])',
    'input[type="text"]',
    'input[type="search"]',
    'input[type="url"]',
    'input[type="email"]',
    'input[type="password"]',
    'input[type="number"]',
    'input[type="tel"]'
  ].join(','), scope);
  const editable = inputs.filter((input) => !input.classes.includes('ant-select-selection-search-input'));
  visit.inputsSeen += editable.length;
  for (const input of editable) {
    if (input.disabled) {
      continue;
    }
    if (!(await fillMarkedElement(page, input.id, valueForInput(input)))) {
      continue;
    }
    visit.inputsChanged += 1;
    await settleAfterInteraction(page, config);
  }
}

async function exerciseTextareas(page: Page, config: Config, visit: InteractionVisit, scope: InteractionScope): Promise<void> {
  const textareas = await collectElements(page, 'textarea', scope);
  visit.textareasSeen += textareas.length;
  for (const textarea of textareas) {
    if (textarea.disabled) {
      continue;
    }
    if (!(await fillMarkedElement(page, textarea.id, 'operator console soak test'))) {
      continue;
    }
    visit.textareasChanged += 1;
    await settleAfterInteraction(page, config);
  }
}

async function exerciseNativeSelects(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit,
  scope: InteractionScope
): Promise<void> {
  const selects = await collectElements(page, 'select', scope);
  visit.nativeSelectsSeen += selects.length;
  for (const select of selects) {
    const optionValues = await page.evaluate((id) => {
      const element = document.querySelector(`[data-operator-soak-id="${id}"]`);
      if (!(element instanceof HTMLSelectElement)) {
        return [];
      }
      return Array.from(element.options)
        .filter((option) => !option.disabled)
        .map((option) => option.value);
    }, select.id);
    visit.nativeSelectOptionsSeen += optionValues.length;
    const exercised = optionValuesForDepth(optionValues, config);
    if (config.uiDepth === 'deep' && config.uiOptionLimit > 0 && optionValues.length > exercised.length) {
      recordSkip(interactions, runContext, 'element', elementLabel(select), `Native select has ${optionValues.length} options; exercised first ${exercised.length}.`);
    }
    if (exercised.length === 0) {
      continue;
    }
    for (const optionValue of exercised) {
      await page.select(`[data-operator-soak-id="${select.id}"]`, optionValue);
      visit.nativeSelectsChanged += 1;
      visit.nativeSelectOptionsSelected += 1;
      await settleAfterInteraction(page, config);
    }
  }
}

async function exerciseAntSelects(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit,
  scope: InteractionScope
): Promise<void> {
  const selects = await collectElements(page, '.ant-select:not(.ant-select-disabled)', scope);
  visit.antSelectsSeen += selects.length;
  for (const select of selects) {
    const clickedOptionLabels = new Set<string>();
    const maxOptionClicks = config.uiDepth === 'deep'
      ? config.uiOptionLimit === 0 ? MAX_UNLIMITED_UI_OPTION_CLICKS : config.uiOptionLimit
      : 1;
    let optionCountRecorded = false;
    let clickedAnyOption = false;
    for (let attempt = 0; attempt < Math.max(1, maxOptionClicks || 1); attempt += 1) {
      if (!(await clickMarkedElement(page, select.id))) {
        break;
      }
      await sleep(100);
      const options = await collectElements(page, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option:not(.ant-select-item-option-disabled)', 'all');
      if (!optionCountRecorded) {
        visit.antSelectOptionsSeen += options.length;
        optionCountRecorded = true;
        if (config.uiDepth === 'deep' && config.uiOptionLimit > 0 && options.length > config.uiOptionLimit) {
          recordSkip(interactions, runContext, 'element', elementLabel(select), `Ant select has ${options.length} options; exercised first ${config.uiOptionLimit}.`);
        }
      }
      const option = options.find((candidate) =>
        !candidate.classes.includes('ant-select-item-option-selected') &&
        !clickedOptionLabels.has(optionIdentity(candidate))
      ) ?? (clickedAnyOption ? null : options[0]);
      if (!option) {
        if (!clickedAnyOption && options.length === 0) {
          await page.keyboard.type('soak-tag');
          await page.keyboard.press('Enter');
          visit.antSelectsChanged += 1;
          visit.antSelectOptionsClicked += 1;
        }
        break;
      }
      if (await clickMarkedElement(page, option.id)) {
        clickedAnyOption = true;
        clickedOptionLabels.add(optionIdentity(option));
        visit.antSelectsChanged += 1;
        visit.antSelectOptionsClicked += 1;
      }
      await page.keyboard.press('Escape').catch(() => undefined);
      await settleAfterInteraction(page, config);
      if (config.uiDepth !== 'deep') {
        break;
      }
      if (config.uiOptionLimit > 0 && clickedOptionLabels.size >= config.uiOptionLimit) {
        break;
      }
    }
    await page.keyboard.press('Escape').catch(() => undefined);
    await settleAfterInteraction(page, config);
  }
}

async function exerciseCheckboxes(page: Page, config: Config, visit: InteractionVisit, scope: InteractionScope): Promise<void> {
  const checkboxes = await collectElements(page, '.ant-checkbox-wrapper:not(.ant-checkbox-wrapper-disabled), input[type="checkbox"]:not(:disabled)', scope);
  const unique = uniqueElements(checkboxes);
  visit.checkboxesSeen += unique.length;
  for (const checkbox of unique) {
    if (checkbox.disabled) {
      continue;
    }
    if (await clickMarkedElement(page, checkbox.id)) {
      visit.checkboxesToggled += 1;
      await settleAfterInteraction(page, config);
    }
  }
}

async function exerciseRadios(page: Page, config: Config, visit: InteractionVisit, scope: InteractionScope): Promise<void> {
  const radios = await collectElements(page, '.ant-radio-wrapper:not(.ant-radio-wrapper-disabled), input[type="radio"]:not(:disabled)', scope);
  const unique = uniqueElements(radios);
  visit.radiosSeen += unique.length;
  for (const radio of unique) {
    if (radio.disabled) {
      continue;
    }
    if (await clickMarkedElement(page, radio.id)) {
      visit.radiosSelected += 1;
      await settleAfterInteraction(page, config);
    }
  }
}

async function exerciseSwitches(page: Page, config: Config, visit: InteractionVisit, scope: InteractionScope): Promise<void> {
  const switches = await collectElements(page, '.ant-switch:not(.ant-switch-disabled)', scope);
  visit.switchesSeen += switches.length;
  for (const switchElement of switches) {
    if (switchElement.disabled) {
      continue;
    }
    if (await clickMarkedElement(page, switchElement.id)) {
      visit.switchesToggled += 1;
      await settleAfterInteraction(page, config);
    }
  }
}

async function exerciseUploads(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit,
  scope: InteractionScope
): Promise<void> {
  const uploads = await collectElements(page, 'input[type="file"]', scope, { includeHidden: true });
  visit.uploadsSeen += uploads.length;
  const uploadProbe = path.resolve(config.artifactsDir, 'upload-probe.txt');
  writeFileSync(uploadProbe, 'operator-console-soak-upload-probe\n', 'utf8');
  for (const upload of uploads) {
    const handle = await page.$(`[data-operator-soak-id="${upload.id}"]`);
    if (!handle) {
      continue;
    }
    await handle.uploadFile(uploadProbe);
    visit.uploadsAttached += 1;
    await settleAfterInteraction(page, config);
  }
}

async function exerciseButtons(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit,
  scope: InteractionScope,
  depth: number,
  labelFilter?: Set<string>
): Promise<void> {
  if (depth > 2) {
    return;
  }
  if (scope === 'page' && await hasOpenSurfaces(page)) {
    await closeTransientSurfaces(page, config, visit);
  }
  const buttons = uniqueElements(await collectElements(page, 'button:not([disabled]), [role="button"]:not([aria-disabled="true"])', scope))
    .filter((button) => !labelFilter || labelFilter.has(elementLabel(button)));
  visit.buttonsSeen += buttons.length;
  for (const button of buttons) {
    if (scope === 'page' && await hasOpenSurfaces(page)) {
      await closeTransientSurfaces(page, config, visit);
      if (await hasOpenSurfaces(page)) {
        visit.buttonsSkipped += 1;
        recordSkip(interactions, runContext, 'button', elementLabel(button), 'Skipped page button while another modal, drawer, or popover remained open.');
        continue;
      }
    }
    const skipReason = skipReasonForButton(button);
    if (skipReason) {
      visit.buttonsSkipped += 1;
      recordSkip(interactions, runContext, 'button', elementLabel(button), skipReason);
      continue;
    }
    const before = await interactionSignal(page, interactions);
    if (scope === 'page' && signalHasOpenSurface(before)) {
      visit.buttonsSkipped += 1;
      recordSkip(interactions, runContext, 'button', elementLabel(button), 'Skipped page button while another modal, drawer, or popover was already present.');
      continue;
    }
    if (!(await clickMarkedElement(page, button.id))) {
      continue;
    }
    visit.buttonsClicked += 1;
    if (button.type === 'submit' || button.classes.includes('ant-btn-primary')) {
      visit.submitButtonsClicked += button.type === 'submit' ? 1 : 0;
    }
    await settleAfterInteraction(page, config);
    let after = await interactionSignal(page, interactions);
    recordNewSurfacesFromSignals(before, after, visit);
    if (shouldRetryInertButton(button, before, after)) {
      if (await clickMarkedElement(page, button.id)) {
        visit.buttonsClicked += 1;
        await settleAfterInteraction(page, config);
        const retryAfter = await interactionSignal(page, interactions);
        recordNewSurfacesFromSignals(after, retryAfter, visit);
        after = retryAfter;
      }
    }
    if (shouldRetryInertButton(button, before, after)) {
      if (await dispatchMarkedElementClick(page, button.id)) {
        visit.buttonsClicked += 1;
        await settleAfterInteraction(page, config);
        const retryAfter = await interactionSignal(page, interactions);
        recordNewSurfacesFromSignals(after, retryAfter, visit);
        after = retryAfter;
      }
    }
    recordButtonSemanticFailures(interactions, runContext, button, before, after);
    if ((await hasOpenSurfaces(page)) && depth < 2) {
      await exerciseVisibleControls(page, config, runContext, interactions, visit, 'overlay');
      await exerciseButtons(page, config, runContext, interactions, visit, 'overlay', depth + 1);
      await closeTransientSurfaces(page, config, visit);
    }
  }
}

async function exerciseResidualPageButtons(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit
): Promise<void> {
  const labels = skippedOpenSurfaceButtonLabels(interactions, runContext);
  if (labels.size === 0) {
    return;
  }
  await closeTransientSurfaces(page, config, visit);
  if (await hasOpenSurfaces(page)) {
    return;
  }
  visit.residualButtonPasses += 1;
  await exerciseButtons(page, config, runContext, interactions, visit, 'page', 0, labels);
}

async function exerciseTargetedSemanticProbes(
  page: Page,
  descriptor: OperatorConsolePageDescriptor,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit
): Promise<void> {
  if (descriptor.id === 'scopes') {
    await probeScopeDelete(page, config, runContext, interactions, visit);
  }
}

async function probeScopeDelete(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit
): Promise<void> {
  const deleteButton = (await collectElements(page, 'button:not([disabled])', 'page'))
    .find((button) => /^delete scope$/i.test(elementLabel(button)));
  if (!deleteButton) {
    recordSemanticFailure(interactions, runContext, 'inert-command', 'Delete Scope', 'Targeted Scopes delete probe could not find an enabled Delete Scope button.');
    return;
  }

  const before = await interactionSignal(page, interactions);
  if (!(await clickMarkedElement(page, deleteButton.id))) {
    recordSemanticFailure(interactions, runContext, 'inert-command', 'Delete Scope', 'Targeted Scopes delete probe could not click the Delete Scope button.');
    return;
  }
  visit.buttonsClicked += 1;
  visit.submitButtonsClicked += 1;
  await settleAfterInteraction(page, config);

  const confirmButton = (await collectElements(page, '.ant-modal-confirm-btns .ant-btn-primary:not([disabled])', 'overlay'))[0];
  if (confirmButton) {
    if (await clickMarkedElement(page, confirmButton.id)) {
      visit.buttonsClicked += 1;
      await settleAfterInteraction(page, config);
    }
  }

  const after = await interactionSignal(page, interactions);
  recordNewSurfacesFromSignals(before, after, visit);
  recordButtonSemanticFailures(interactions, runContext, deleteButton, before, after);
  await closeTransientSurfaces(page, config, visit);
}

async function exerciseActionRunner(
  page: Page,
  config: Config,
  runContext: RunContext,
  interactions: InteractionReport,
  visit: InteractionVisit
): Promise<void> {
  const hasRunner = await page.evaluate(() => (document.querySelector('.operator-content')?.textContent ?? '').includes('Action Runner'));
  if (!hasRunner) {
    return;
  }
  const actionSelectId = await page.evaluate(() => {
    const selects = Array.from(document.querySelectorAll('.operator-content .ant-form-item .ant-select:not(.ant-select-disabled)'));
    const actionSelect = selects.find((select) => {
      const label = select.closest('.ant-form-item')?.querySelector('.ant-form-item-label')?.textContent ?? '';
      return /\bAction\b/.test(label);
    });
    if (!(actionSelect instanceof HTMLElement)) {
      return null;
    }
    const state = window as typeof window & { __operatorConsoleSoakSeq?: number };
    state.__operatorConsoleSoakSeq = (state.__operatorConsoleSoakSeq ?? 0) + 1;
    const id = actionSelect.getAttribute('data-operator-soak-id') ?? `operator-soak-${state.__operatorConsoleSoakSeq}`;
    actionSelect.setAttribute('data-operator-soak-id', id);
    return id;
  });
  if (!actionSelectId) {
    recordSkip(interactions, runContext, 'action-runner', 'Action select', 'Action Runner select was not found.');
    return;
  }
  if (!(await clickMarkedElement(page, actionSelectId))) {
    return;
  }
  await sleep(150);
  const options = await collectElements(page, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option:not(.ant-select-item-option-disabled)', 'all');
  visit.actionRunnerOptionsSeen += options.length;
  await page.keyboard.press('Escape').catch(() => undefined);
  for (const option of options) {
    if (!(await clickMarkedElement(page, actionSelectId))) {
      continue;
    }
    await sleep(100);
    const visibleOptions = await collectElements(page, '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option:not(.ant-select-item-option-disabled)', 'all');
    const matching = visibleOptions.find((candidate) => candidate.label === option.label || candidate.text === option.text) ?? visibleOptions[0];
    if (!matching || !(await clickMarkedElement(page, matching.id))) {
      await page.keyboard.press('Escape').catch(() => undefined);
      continue;
    }
    await settleAfterInteraction(page, config);
    await exerciseVisibleControls(page, config, runContext, interactions, visit, 'page');
    const runButtons = (await collectElements(page, 'button:not([disabled])', 'page')).filter((button) => /^run$/i.test(elementLabel(button)));
    const runButton = runButtons[0];
    const before = runButton ? await interactionSignal(page, interactions) : null;
    if (runButton && await clickMarkedElement(page, runButton.id)) {
      visit.buttonsClicked += 1;
      visit.submitButtonsClicked += 1;
      visit.actionRunnerSubmissions += 1;
      await settleAfterInteraction(page, config);
      const after = await interactionSignal(page, interactions);
      if (before) {
        recordButtonSemanticFailures(interactions, runContext, runButton, before, after);
      }
    }
  }
}

async function restoreOperatorRoute(
  page: Page,
  descriptor: OperatorConsolePageDescriptor,
  viewport: ViewportProfile,
  config: Config
): Promise<void> {
  const route = routeForPage(descriptor);
  const currentUrl = new URL(page.url());
  const base = new URL(config.baseUrl);
  if (currentUrl.origin !== base.origin || currentUrl.pathname !== route) {
    await page.setViewport({
      width: viewport.width,
      height: viewport.height,
      isMobile: viewport.isMobile,
      hasTouch: viewport.hasTouch,
      deviceScaleFactor: viewport.isMobile ? 2 : 1
    });
    await page.goto(`${config.baseUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: config.requestTimeoutMs });
    await waitForSettledShell(page, config);
  }
}

async function installSafeMutationBlocker(page: Page, runContext: RunContext, interactions: InteractionReport): Promise<void> {
  if (interactions.mode === 'off') {
    return;
  }
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    void (async () => {
      if (!shouldBlockMutationRequest(request.method(), request.url())) {
        await request.continue();
        return;
      }
      const response = blockedMutationResponse(request.method(), request.url(), request.postData());
      interactions.blockedMutations.push({
        at: new Date().toISOString(),
        pageId: runContext.currentPageId,
        viewport: runContext.currentViewport,
        method: request.method(),
        url: pathAndQuery(request.url()),
        postDataBytes: request.postData()?.length ?? 0,
        responseKind: response.responseKind
      });
      await request.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(response.body)
      });
    })().catch(() => undefined);
  });
}

function blockedMutationResponse(method: string, url: string, postData: string | undefined): BlockedMutationResponse {
  const parsed = new URL(url);
  const body = parseRequestJson(postData);
  const actionPrefix = '/api/v1/operator-console/actions/';
  if (method.toUpperCase() === 'POST' && parsed.pathname.startsWith(actionPrefix)) {
    const actionId = decodeURIComponent(parsed.pathname.slice(actionPrefix.length));
    return {
      responseKind: `operator-action:${actionId}:non-completing`,
      body: {
        ok: true,
        actionId,
        result: nonCompletingActionResult(actionId, body)
      }
    };
  }
  return {
    responseKind: 'mutation-blocked',
    body: genericBlockedMutationResult()
  };
}

function nonCompletingActionResult(actionId: string, body: Record<string, unknown>): unknown {
  if (actionId === 'scope.delete') {
    return {
      deleted: false,
      scopeId: typeof body.scopeId === 'string' && body.scopeId.trim() ? body.scopeId : 'operator-console-soak-scope',
      blockers: {
        children: 1,
        groups: 1,
        pluginInstances: 1,
        pluginIdentityConfigs: 0,
        pluginDataRecords: 0,
        roleAssignments: 0,
        permissionOverrides: 0,
        languagePackInstallations: 0,
        localePreferences: 0
      },
      deletedScopeIds: []
    };
  }
  return genericBlockedMutationResult();
}

function genericBlockedMutationResult(): Record<string, unknown> {
  return {
    ok: false,
    completed: false,
    soakBlocked: true,
    error: 'Mutation blocked by operator-console browser soak; no backend state changed.'
  };
}

function parseRequestJson(postData: string | undefined): Record<string, unknown> {
  if (!postData) {
    return {};
  }
  try {
    const parsed = JSON.parse(postData) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function shouldBlockMutationRequest(method: string, url: string): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
    return false;
  }
  const parsed = new URL(url);
  return parsed.pathname.startsWith('/api/');
}

function attachDialogCapture(page: Page, runContext: RunContext, interactions: InteractionReport): void {
  page.on('dialog', (dialog) => {
    interactions.dialogs.push({
      at: new Date().toISOString(),
      pageId: runContext.currentPageId,
      viewport: runContext.currentViewport,
      type: dialog.type(),
      message: dialog.message(),
      action: 'accepted'
    });
    void dialog.accept().catch(() => undefined);
  });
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

async function collectElements(page: Page, selector: string, scope: InteractionScope, options: { includeHidden?: boolean } = {}): Promise<InteractiveElement[]> {
  return page.evaluate(({ selector: selectorText, scope: scopeName, includeHidden }) => {
    const state = window as typeof window & { __operatorConsoleSoakSeq?: number };
    state.__operatorConsoleSoakSeq ??= 0;
    const roots = rootsForScope(scopeName as InteractionScope);
    const elements = uniqueDomElements(roots.flatMap((root) => Array.from(root.querySelectorAll(selectorText))));
    return elements
      .filter((element): element is HTMLElement => element instanceof HTMLElement)
      .filter((element) => Boolean(includeHidden) || isVisibleForSoak(element))
      .map((element) => {
        state.__operatorConsoleSoakSeq = (state.__operatorConsoleSoakSeq ?? 0) + 1;
        const id = element.getAttribute('data-operator-soak-id') ?? `operator-soak-${state.__operatorConsoleSoakSeq}`;
        element.setAttribute('data-operator-soak-id', id);
        const input = element instanceof HTMLInputElement ? element : null;
        const anchor = element instanceof HTMLAnchorElement ? element : null;
        return {
          id,
          surface: surfaceForElement(element),
          tag: element.tagName.toLowerCase(),
          type: input?.type ?? element.getAttribute('type') ?? '',
          role: element.getAttribute('role') ?? '',
          text: compactText(element.textContent ?? ''),
          label: elementLabelForSoak(element),
          ariaLabel: element.getAttribute('aria-label') ?? '',
          ariaControls: element.getAttribute('aria-controls') ?? '',
          ariaExpanded: element.getAttribute('aria-expanded') ?? '',
          title: element.getAttribute('title') ?? '',
          placeholder: input?.placeholder ?? (element instanceof HTMLTextAreaElement ? element.placeholder : '') ?? '',
          name: input?.name ?? element.getAttribute('name') ?? '',
          value: input?.value ?? (element instanceof HTMLTextAreaElement ? element.value : '') ?? '',
          classes: element.className.toString(),
          disabled: isDisabledForSoak(element),
          checked: input?.checked ?? element.getAttribute('aria-checked') === 'true',
          href: anchor?.href ?? '',
          domPath: domPathForSoak(element),
          surfaceTitle: surfaceTitleForSoak(element),
          cardTitle: closestTextForSoak(element, '.ant-card', '.ant-card-head-title'),
          formText: compactText(element.closest('form')?.textContent ?? ''),
          validationText: compactText(element.closest('form')?.querySelector('.ant-form-item-explain-error, [role="alert"], .ant-alert-error')?.textContent ?? ''),
          dataAttributes: dataAttributesForSoak(element)
        };
      });

    function rootsForScope(currentScope: InteractionScope): HTMLElement[] {
      const selectors = currentScope === 'page'
        ? ['.operator-content']
        : currentScope === 'overlay'
          ? ['.ant-drawer', '.ant-modal', '.ant-popover:not(.ant-popover-hidden)']
          : ['.operator-content', '.ant-drawer', '.ant-modal', '.ant-popover:not(.ant-popover-hidden)', '.ant-select-dropdown:not(.ant-select-dropdown-hidden)'];
      const resolved = selectors.flatMap((rootSelector) => Array.from(document.querySelectorAll(rootSelector))).filter((root): root is HTMLElement => root instanceof HTMLElement);
      return resolved.length ? resolved : [document.body];
    }

    function uniqueDomElements(values: Element[]): Element[] {
      return [...new Set(values)];
    }

    function compactText(value: string): string {
      return value.replace(/\s+/g, ' ').trim();
    }

    function elementLabelForSoak(element: HTMLElement): string {
      const aria = element.getAttribute('aria-label')?.trim();
      if (aria) return aria;
      const title = element.getAttribute('title')?.trim();
      if (title) return title;
      const ownText = compactText(element.textContent ?? '');
      if (ownText) return ownText;
      const placeholder = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.placeholder.trim() : '';
      if (placeholder) return placeholder;
      const formItemLabel = element.closest('.ant-form-item')?.querySelector('.ant-form-item-label')?.textContent;
      if (formItemLabel?.trim()) return compactText(formItemLabel);
      const label = element.closest('label')?.textContent;
      if (label?.trim()) return compactText(label);
      return element.getAttribute('name') ?? element.id ?? element.tagName.toLowerCase();
    }

    function domPathForSoak(element: HTMLElement): string {
      const parts: string[] = [];
      let current: HTMLElement | null = element;
      while (current && current !== document.body && parts.length < 8) {
        const tag = current.tagName.toLowerCase();
        const id = current.id ? `#${current.id}` : '';
        const classes = Array.from(current.classList)
          .filter((className) => /^(ant-|operator-|page-|entity-|resource-|action-)/.test(className))
          .slice(0, 3)
          .map((className) => `.${className}`)
          .join('');
        parts.push(`${tag}${id}${classes}`);
        current = current.parentElement;
      }
      return parts.reverse().join(' > ');
    }

    function surfaceForElement(element: HTMLElement): InteractiveElement['surface'] {
      if (element.closest('.ant-modal')) return 'modal';
      if (element.closest('.ant-drawer')) return 'drawer';
      if (element.closest('.ant-popover')) return 'popover';
      if (element.closest('.ant-select-dropdown')) return 'select-dropdown';
      if (element.closest('.operator-content')) return 'page';
      return 'unknown';
    }

    function surfaceTitleForSoak(element: HTMLElement): string {
      return closestTextForSoak(element, '.ant-modal', '.ant-modal-title') ||
        closestTextForSoak(element, '.ant-drawer', '.ant-drawer-title') ||
        closestTextForSoak(element, '.ant-popover', '.ant-popover-title') ||
        closestTextForSoak(element, '.ant-tabs-tabpane', '.ant-tabs-tab-active') ||
        '';
    }

    function closestTextForSoak(element: HTMLElement, ancestorSelector: string, textSelector: string): string {
      const ancestor = element.closest(ancestorSelector);
      const text = ancestor?.querySelector(textSelector)?.textContent ?? '';
      return compactText(text);
    }

    function dataAttributesForSoak(element: HTMLElement): Record<string, string> {
      return Object.fromEntries(
        Object.entries(element.dataset)
          .filter(([key]) => key !== 'operatorSoakId')
          .slice(0, 12)
          .map(([key, value]) => [key, String(value ?? '')])
      );
    }

    function isVisibleForSoak(element: HTMLElement): boolean {
      if (element.closest('[hidden], [aria-hidden="true"], .ant-select-dropdown-hidden, .ant-tabs-tabpane-hidden, .ant-collapse-content-hidden, .ant-popover-hidden')) {
        return false;
      }
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rects = Array.from(element.getClientRects());
      return rects.some((rect) => rect.width > 0 && rect.height > 0);
    }

    function isDisabledForSoak(element: HTMLElement): boolean {
      if ('disabled' in element && Boolean((element as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled)) {
        return true;
      }
      return element.getAttribute('aria-disabled') === 'true' ||
        element.classList.contains('ant-btn-disabled') ||
        element.classList.contains('ant-select-disabled') ||
        element.classList.contains('ant-switch-disabled') ||
        Boolean(element.closest('.ant-select-disabled, .ant-checkbox-wrapper-disabled, .ant-radio-wrapper-disabled'));
    }
  }, { selector, scope, includeHidden: options.includeHidden === true });
}

async function countVisibleElements(page: Page, selector: string, scope: InteractionScope): Promise<number> {
  return (await collectElements(page, selector, scope)).length;
}

async function clickMarkedElement(page: Page, id: string): Promise<boolean> {
  const selector = `[data-operator-soak-id="${id}"]`;
  const handle = await page.$(selector);
  if (!handle) {
    return false;
  }
  await handle.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => undefined);
  const clickable = await handle.evaluate((element) => {
    if (!(element instanceof HTMLElement)) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
    const y = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
    const top = document.elementFromPoint(x, y);
    return Boolean(top && (element === top || element.contains(top)));
  }).catch(() => false);
  if (!clickable) {
    return false;
  }
  await handle.click({ delay: 10 }).catch(async () => {
    await handle.evaluate((element) => {
      if (element instanceof HTMLElement) {
        element.click();
      }
    }).catch(() => undefined);
  });
  return true;
}

async function dispatchMarkedElementClick(page: Page, id: string): Promise<boolean> {
  return page.evaluate((soakId) => {
    const element = document.querySelector(`[data-operator-soak-id="${soakId}"]`);
    if (!(element instanceof HTMLElement)) {
      return false;
    }
    element.scrollIntoView({ block: 'center', inline: 'center' });
    element.click();
    return true;
  }, id).catch(() => false);
}

async function fillMarkedElement(page: Page, id: string, value: string): Promise<boolean> {
  const selector = `[data-operator-soak-id="${id}"]`;
  const handle = await page.$(selector);
  if (!handle) {
    return false;
  }
  await handle.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => undefined);
  await handle.click({ clickCount: 3 }).catch(() => undefined);
  await page.keyboard.down('Control').catch(() => undefined);
  await page.keyboard.press('A').catch(() => undefined);
  await page.keyboard.up('Control').catch(() => undefined);
  await page.keyboard.press('Backspace').catch(() => undefined);
  if (value) {
    await page.keyboard.type(value, { delay: 2 }).catch(() => undefined);
  }
  await page.keyboard.press('Tab').catch(() => undefined);
  return true;
}

function valueForInput(input: InteractiveElement): string {
  const label = elementLabel(input).toLowerCase();
  const descriptor = `${label} ${input.name} ${input.placeholder}`.toLowerCase();
  if (input.type === 'number' || descriptor.includes('port')) {
    return descriptor.includes('port') ? '3999' : '7';
  }
  if (descriptor.includes('url') || descriptor.includes('origin') || descriptor.includes('endpoint')) {
    return 'https://example.invalid/operator-console-soak';
  }
  if (descriptor.includes('directory') || descriptor.includes('path') || descriptor.includes('file') || descriptor.includes('source uri')) {
    return '/tmp/operator-console-soak';
  }
  if (descriptor.includes('locale')) {
    return 'en-US';
  }
  if (descriptor.includes('version')) {
    return '0.0.0-soak';
  }
  if (descriptor.includes('token') || descriptor.includes('secret') || input.type === 'password') {
    return 'soak-secret-value';
  }
  if (descriptor.includes('email')) {
    return 'soak@example.invalid';
  }
  return 'soak-test';
}

function uniqueElements(elements: InteractiveElement[]): InteractiveElement[] {
  const seen = new Set<string>();
  const unique: InteractiveElement[] = [];
  for (const element of elements) {
    const key = element.id || `${element.tag}:${element.label}:${element.text}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(element);
  }
  return unique;
}

function optionValuesForDepth<T>(options: T[], config: Config): T[] {
  if (config.uiDepth !== 'deep') {
    return options.slice(0, 1);
  }
  return config.uiOptionLimit === 0 ? options : options.slice(0, config.uiOptionLimit);
}

function optionIdentity(option: InteractiveElement): string {
  return [elementLabel(option), option.value, option.text, option.domPath].find((value) => value.trim())?.trim() ?? 'option';
}

function elementLabel(element: InteractiveElement): string {
  return [element.label, element.ariaLabel, element.text, element.title, element.placeholder, element.name, element.id].find((value) => value.trim())?.trim() ?? element.tag;
}

function skipReasonForButton(button: InteractiveElement): string | null {
  const label = elementLabel(button).toLowerCase();
  if (button.role === 'switch' || button.classes.includes('ant-switch')) {
    return 'Switch controls are exercised by the dedicated switch probe.';
  }
  if (label.includes('log out')) {
    return 'Logging out would end the authenticated soak session.';
  }
  if (label === 'txt' || label === 'json' || label.includes('download') || label.includes('export')) {
    return 'Export/download controls navigate away from the console instead of exercising an in-page UI path.';
  }
  if (label === 'open' || label.includes('open url') || label.includes('external')) {
    return 'External navigation is recorded as skipped to keep the soak on the operator-console origin.';
  }
  if (label.includes('copy')) {
    return 'Clipboard writes depend on browser permissions and are not a durable frontend path.';
  }
  if (label.includes('refresh this browser tab')) {
    return 'Browser-tab reload controls would interrupt the current crawl.';
  }
  return null;
}

async function interactionSignal(page: Page, interactions: InteractionReport): Promise<InteractionSignal> {
  const snapshot = await page.evaluate(() => {
    const contentText = compactForSignal(document.querySelector('.operator-content')?.textContent ?? '');
    const actionResultText = compactForSignal(
      Array.from(document.querySelectorAll('.ant-drawer'))
        .filter((drawer) => drawer.textContent?.includes('Action Result'))
        .map((drawer) => drawer.textContent ?? '')
        .join('\n')
    );
    const validationText = compactForSignal(
      Array.from(document.querySelectorAll('.ant-form-item-explain-error, .ant-alert-error, [role="alert"], .ant-typography-danger'))
        .map((element) => element.textContent ?? '')
        .join('\n')
    );
    const messages = Array.from(document.querySelectorAll('.ant-message-notice')).map((notice) => {
      const element = notice as HTMLElement;
      const text = compactForSignal(element.textContent ?? '');
      const kind = element.querySelector('.ant-message-success') ? 'success'
        : element.querySelector('.ant-message-error') ? 'error'
          : element.querySelector('.ant-message-warning') ? 'warning'
            : element.querySelector('.ant-message-info') ? 'info'
              : 'unknown';
      return { kind, text };
    });
    return {
      url: window.location.href,
      contentText,
      actionResultText,
      validationText,
      messages
    };

    function compactForSignal(value: string): string {
      return value.replace(/\s+/g, ' ').trim();
    }
  }) as Omit<InteractionSignal, 'surfaces' | 'blockedMutationCount'>;
  return {
    ...snapshot,
    surfaces: await surfaceCounts(page),
    blockedMutationCount: interactions.blockedMutations.length
  };
}

function recordButtonSemanticFailures(
  interactions: InteractionReport,
  runContext: RunContext,
  button: InteractiveElement,
  before: InteractionSignal,
  after: InteractionSignal
): void {
  const label = elementLabel(button);
  const blockedMutationCount = after.blockedMutationCount - before.blockedMutationCount;
  if (blockedMutationCount > 0) {
    const successMessages = newMessages(before, after).filter((message) => message.kind === 'success');
    if (successMessages.length > 0) {
      recordSemanticFailure(interactions, runContext, 'blocked-mutation-success', label, `Blocked mutation was presented as success: ${successMessages.map((message) => message.text).join(' | ')}`, semanticFailureMetadata(button, before, after));
    }
    if (!hasVisibleFailureSignal(before, after)) {
      recordSemanticFailure(interactions, runContext, 'blocked-mutation-without-error', label, 'Blocked mutation did not produce a visible error, refusal, or non-completion state.', semanticFailureMetadata(button, before, after));
    }
    return;
  }

  if (isCommandLikeButton(button) && !interactionChanged(before, after)) {
    recordSemanticFailure(interactions, runContext, 'inert-command', label, 'Command-like button produced no request, navigation, message, overlay, action result, or content change.', semanticFailureMetadata(button, before, after));
  }
}

function signalHasOpenSurface(signal: InteractionSignal): boolean {
  return signal.surfaces.drawers > 0 || signal.surfaces.modals > 0 || signal.surfaces.popovers > 0;
}

function shouldRetryInertButton(button: InteractiveElement, before: InteractionSignal, after: InteractionSignal): boolean {
  return isCommandLikeButton(button) &&
    after.blockedMutationCount === before.blockedMutationCount &&
    !interactionChanged(before, after);
}

function recordSemanticFailure(
  interactions: InteractionReport,
  runContext: RunContext,
  kind: SemanticInteractionFailure['kind'],
  label: string,
  details: string,
  metadata?: SemanticFailureMetadata | undefined
): void {
  interactions.semanticFailures.push({
    at: new Date().toISOString(),
    pageId: runContext.currentPageId,
    viewport: runContext.currentViewport,
    kind,
    label,
    details,
    ...(metadata ? { metadata } : {})
  });
}

function semanticFailureMetadata(button: InteractiveElement, before: InteractionSignal, after: InteractionSignal): SemanticFailureMetadata {
  const metadata: SemanticFailureMetadata = {
    buttonId: button.id,
    surface: button.surface,
    tag: button.tag,
    type: button.type,
    role: button.role,
    disabled: button.disabled,
    checked: button.checked,
    classes: shortenForReport(button.classes),
    text: shortenForReport(button.text),
    label: shortenForReport(button.label),
    ariaLabel: shortenForReport(button.ariaLabel),
    ariaControls: shortenForReport(button.ariaControls),
    ariaExpanded: shortenForReport(button.ariaExpanded),
    title: shortenForReport(button.title),
    name: shortenForReport(button.name),
    href: shortenForReport(button.href),
    domPath: shortenForReport(button.domPath, 400),
    surfaceTitle: shortenForReport(button.surfaceTitle),
    cardTitle: shortenForReport(button.cardTitle),
    formText: shortenForReport(button.formText, 400),
    validationText: shortenForReport(button.validationText),
    blockedMutationDelta: after.blockedMutationCount - before.blockedMutationCount,
    urlChanged: before.url !== after.url,
    contentChanged: before.contentText !== after.contentText,
    actionResultChanged: before.actionResultText !== after.actionResultText,
    validationChanged: before.validationText !== after.validationText,
    drawersBefore: before.surfaces.drawers,
    drawersAfter: after.surfaces.drawers,
    modalsBefore: before.surfaces.modals,
    modalsAfter: after.surfaces.modals,
    popoversBefore: before.surfaces.popovers,
    popoversAfter: after.surfaces.popovers,
    newMessages: newMessages(before, after).map((message) => `${message.kind}:${message.text}`).join(' | ') || null,
    afterMessages: after.messages.map((message) => `${message.kind}:${message.text}`).join(' | ') || null,
    afterValidationText: shortenForReport(after.validationText, 400)
  };
  for (const [key, value] of Object.entries(button.dataAttributes)) {
    metadata[`data.${key}`] = shortenForReport(value);
  }
  return compactMetadata(metadata);
}

function compactMetadata(metadata: SemanticFailureMetadata): SemanticFailureMetadata {
  return Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value !== '' && value !== null)
  ) as SemanticFailureMetadata;
}

function shortenForReport(value: string, limit = 240): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > limit ? `${compact.slice(0, limit - 3)}...` : compact;
}

function newMessages(before: InteractionSignal, after: InteractionSignal): NoticeSnapshot[] {
  const seen = new Map<string, number>();
  for (const message of before.messages) {
    const key = `${message.kind}:${message.text}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const result: NoticeSnapshot[] = [];
  for (const message of after.messages) {
    const key = `${message.kind}:${message.text}`;
    const count = seen.get(key) ?? 0;
    if (count > 0) {
      seen.set(key, count - 1);
      continue;
    }
    result.push(message);
  }
  return result;
}

function hasVisibleFailureSignal(before: InteractionSignal, after: InteractionSignal): boolean {
  const text = [
    ...after.messages.map((message) => `${message.kind} ${message.text}`),
    ...newMessages(before, after).map((message) => `${message.kind} ${message.text}`),
    after.actionResultText !== before.actionResultText ? after.actionResultText : '',
    after.validationText !== before.validationText ? after.validationText : '',
    after.validationText
  ].join(' ').toLowerCase();
  return /\b(error|failed|failure|blocked|refus|not completed|not deleted|not saved|not changed|unable|invalid|denied)\b/.test(text);
}

function interactionChanged(before: InteractionSignal, after: InteractionSignal): boolean {
  return before.url !== after.url ||
    before.contentText !== after.contentText ||
    before.actionResultText !== after.actionResultText ||
    before.validationText !== after.validationText ||
    before.surfaces.drawers !== after.surfaces.drawers ||
    before.surfaces.modals !== after.surfaces.modals ||
    before.surfaces.popovers !== after.surfaces.popovers ||
    newMessages(before, after).length > 0;
}

function isCommandLikeButton(button: InteractiveElement): boolean {
  if (isDismissButton(button)) {
    return false;
  }
  const label = elementLabel(button).toLowerCase();
  if (label === 'ok') {
    return false;
  }
  if (button.type === 'submit' || button.classes.includes('ant-btn-primary') || button.classes.includes('ant-btn-dangerous')) {
    return true;
  }
  return /\b(add|apply|archive|attach|cancel|check|clear|confirm|create|delete|detach|disable|discover|enable|forget|grant|ignore|install|leave|link|refresh|remove|request|reset|restart|retry|revoke|rotate|run|save|send|set|sideload|start|stop|sync|test|unlink|unignore|update|verify)\b/.test(label);
}

function isDismissButton(button: InteractiveElement): boolean {
  const label = elementLabel(button).toLowerCase();
  return (button.surface === 'modal' || button.surface === 'drawer' || button.surface === 'popover') &&
    /^(cancel|close|ok)$/.test(label) &&
    !button.classes.includes('ant-btn-dangerous');
}

async function surfaceCounts(page: Page): Promise<SurfaceCounts> {
  return page.evaluate(() => {
    const drawers = Array.from(document.querySelectorAll('.ant-drawer')).filter((element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      return style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
    }).length;
    const modals = Array.from(document.querySelectorAll('.ant-modal')).filter((element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      return style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
    }).length;
    const popovers = Array.from(document.querySelectorAll('.ant-popover:not(.ant-popover-hidden)')).filter((element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      return style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
    }).length;
    return {
      drawers,
      modals,
      popovers
    };
  });
}

async function hasOpenSurfaces(page: Page): Promise<boolean> {
  const counts = await surfaceCounts(page);
  return counts.drawers > 0 || counts.modals > 0 || counts.popovers > 0;
}

function recordNewSurfacesFromSignals(before: InteractionSignal, after: InteractionSignal, visit: InteractionVisit): void {
  visit.drawersOpened += Math.max(0, after.surfaces.drawers - before.surfaces.drawers);
  visit.modalsOpened += Math.max(0, after.surfaces.modals - before.surfaces.modals);
}

async function closeTransientSurfaces(page: Page, config: Config, visit?: InteractionVisit): Promise<void> {
  for (let attempt = 0; attempt < 5 && await hasOpenSurfaces(page); attempt += 1) {
    const closeButtons = (await collectElements(page, '.ant-modal-confirm-btns .ant-btn-default, .ant-modal-close, .ant-drawer-close, .ant-popover .ant-btn-default', 'overlay'))
      .filter((button) => /^(cancel|close|no)$/i.test(elementLabel(button)) || button.classes.includes('ant-modal-close') || button.classes.includes('ant-drawer-close'));
    if (closeButtons.length === 0) {
      await page.keyboard.press('Escape').catch(() => undefined);
      await page.mouse.click(4, 4).catch(() => undefined);
      await settleAfterInteraction(page, config);
      continue;
    }
    for (const button of closeButtons) {
      if (await clickMarkedElement(page, button.id)) {
        if (visit) {
          visit.buttonsClicked += 1;
        }
        await settleAfterInteraction(page, config);
      }
    }
    await page.keyboard.press('Escape').catch(() => undefined);
    await page.mouse.click(4, 4).catch(() => undefined);
    await settleAfterInteraction(page, config);
  }
}

async function settleAfterInteraction(page: Page, config: Config): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  })).catch(() => undefined);
  if (config.interactionDelayMs > 0) {
    await sleep(config.interactionDelayMs);
  }
}

function recordSkip(
  interactions: InteractionReport,
  runContext: RunContext,
  kind: InteractionSkip['kind'],
  label: string,
  reason: string
): void {
  interactions.skipped.push({
    at: new Date().toISOString(),
    pageId: runContext.currentPageId,
    viewport: runContext.currentViewport,
    kind,
    label,
    reason
  });
}

function skippedOpenSurfaceButtonLabels(interactions: InteractionReport, runContext: RunContext): Set<string> {
  return new Set(interactions.skipped
    .filter((skip) =>
      skip.kind === 'button' &&
      skip.pageId === runContext.currentPageId &&
      skip.viewport === runContext.currentViewport &&
      /modal|drawer|popover/.test(skip.reason)
    )
    .map((skip) => skip.label));
}

function emptyInteractionReport(mode: InteractionMode): InteractionReport {
  return {
    mode,
    visits: [],
    totals: zeroInteractionTotals(),
    skipped: [],
    blockedMutations: [],
    dialogs: [],
    semanticFailures: []
  };
}

function emptyDriftReport(enabled: boolean): DriftReport {
  return {
    enabled,
    initialBuildId: null,
    injectedBuildId: null,
    staleHeaderSeen: false,
    notificationSeen: false,
    refreshClicked: false,
    recovered: false,
    failures: []
  };
}

function emptyInteractionVisit(descriptor: OperatorConsolePageDescriptor, viewport: ViewportProfile, route: string): InteractionVisit {
  return {
    at: new Date().toISOString(),
    pageId: descriptor.id,
    title: descriptor.title,
    path: route,
    viewport: viewport.name,
    durationMs: 0,
    formsSeen: 0,
    tabsSeen: 0,
    tabsClicked: 0,
    inputsSeen: 0,
    inputsChanged: 0,
    textareasSeen: 0,
    textareasChanged: 0,
    nativeSelectsSeen: 0,
    nativeSelectsChanged: 0,
    nativeSelectOptionsSeen: 0,
    nativeSelectOptionsSelected: 0,
    antSelectsSeen: 0,
    antSelectsChanged: 0,
    antSelectOptionsSeen: 0,
    antSelectOptionsClicked: 0,
    checkboxesSeen: 0,
    checkboxesToggled: 0,
    radiosSeen: 0,
    radiosSelected: 0,
    switchesSeen: 0,
    switchesToggled: 0,
    uploadsSeen: 0,
    uploadsAttached: 0,
    buttonsSeen: 0,
    buttonsClicked: 0,
    submitButtonsClicked: 0,
    buttonsSkipped: 0,
    residualButtonPasses: 0,
    drawersOpened: 0,
    modalsOpened: 0,
    actionRunnerOptionsSeen: 0,
    actionRunnerSubmissions: 0
  };
}

function interactionTotals(report: InteractionReport): InteractionTotals {
  const totals = zeroInteractionTotals();
  totals.visits = report.visits.length;
  totals.mutationRequestsBlocked = report.blockedMutations.length;
  totals.dialogsAccepted = report.dialogs.length;
  totals.skipped = report.skipped.length;
  for (const visit of report.visits) {
    totals.formsSeen += visit.formsSeen;
    totals.tabsSeen += visit.tabsSeen;
    totals.tabsClicked += visit.tabsClicked;
    totals.inputsSeen += visit.inputsSeen;
    totals.inputsChanged += visit.inputsChanged;
    totals.textareasSeen += visit.textareasSeen;
    totals.textareasChanged += visit.textareasChanged;
    totals.nativeSelectsSeen += visit.nativeSelectsSeen;
    totals.nativeSelectsChanged += visit.nativeSelectsChanged;
    totals.nativeSelectOptionsSeen += visit.nativeSelectOptionsSeen;
    totals.nativeSelectOptionsSelected += visit.nativeSelectOptionsSelected;
    totals.antSelectsSeen += visit.antSelectsSeen;
    totals.antSelectsChanged += visit.antSelectsChanged;
    totals.antSelectOptionsSeen += visit.antSelectOptionsSeen;
    totals.antSelectOptionsClicked += visit.antSelectOptionsClicked;
    totals.checkboxesSeen += visit.checkboxesSeen;
    totals.checkboxesToggled += visit.checkboxesToggled;
    totals.radiosSeen += visit.radiosSeen;
    totals.radiosSelected += visit.radiosSelected;
    totals.switchesSeen += visit.switchesSeen;
    totals.switchesToggled += visit.switchesToggled;
    totals.uploadsSeen += visit.uploadsSeen;
    totals.uploadsAttached += visit.uploadsAttached;
    totals.buttonsSeen += visit.buttonsSeen;
    totals.buttonsClicked += visit.buttonsClicked;
    totals.submitButtonsClicked += visit.submitButtonsClicked;
    totals.buttonsSkipped += visit.buttonsSkipped;
    totals.residualButtonPasses += visit.residualButtonPasses;
    totals.drawersOpened += visit.drawersOpened;
    totals.modalsOpened += visit.modalsOpened;
    totals.actionRunnerOptionsSeen += visit.actionRunnerOptionsSeen;
    totals.actionRunnerSubmissions += visit.actionRunnerSubmissions;
  }
  return totals;
}

function zeroInteractionTotals(): InteractionTotals {
  return {
    visits: 0,
    formsSeen: 0,
    tabsSeen: 0,
    tabsClicked: 0,
    inputsSeen: 0,
    inputsChanged: 0,
    textareasSeen: 0,
    textareasChanged: 0,
    nativeSelectsSeen: 0,
    nativeSelectsChanged: 0,
    nativeSelectOptionsSeen: 0,
    nativeSelectOptionsSelected: 0,
    antSelectsSeen: 0,
    antSelectsChanged: 0,
    antSelectOptionsSeen: 0,
    antSelectOptionsClicked: 0,
    checkboxesSeen: 0,
    checkboxesToggled: 0,
    radiosSeen: 0,
    radiosSelected: 0,
    switchesSeen: 0,
    switchesToggled: 0,
    uploadsSeen: 0,
    uploadsAttached: 0,
    buttonsSeen: 0,
    buttonsClicked: 0,
    submitButtonsClicked: 0,
    buttonsSkipped: 0,
    residualButtonPasses: 0,
    drawersOpened: 0,
    modalsOpened: 0,
    actionRunnerOptionsSeen: 0,
    actionRunnerSubmissions: 0,
    mutationRequestsBlocked: 0,
    dialogsAccepted: 0,
    skipped: 0
  };
}

function pathAndQuery(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

function responseHeader(response: HTTPResponse, name: string): string | undefined {
  return response.headers()[name.toLowerCase()];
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

function assertNoScrollLayoutFailures(failures: ScrollLayoutFailure[]): void {
  if (failures.length === 0) {
    return;
  }
  const preview = failures.slice(0, 20).map((failure) => {
    const metadata = failure.metadata ? ` ${JSON.stringify(failure.metadata)}` : '';
    return `${failure.viewport ?? '-'} ${failure.pageId ?? '-'} ${failure.name} (${failure.selector}): ${failure.details}${metadata}`;
  }).join('\n');
  throw new Error(`Browser soak captured ${failures.length} scroll layout failure(s):\n${preview}`);
}

function assertNoSemanticInteractionFailures(failures: SemanticInteractionFailure[]): void {
  if (failures.length === 0) {
    return;
  }
  const preview = failures.slice(0, 20).map((failure) => `${failure.kind}: ${failure.viewport ?? '-'} ${failure.pageId ?? '-'} ${failure.label}: ${failure.details}`).join('\n');
  throw new Error(`Browser soak captured ${failures.length} semantic interaction failure(s):\n${preview}`);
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

function envInteractionMode(name: string, fallback: InteractionMode): InteractionMode {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  if (raw === 'safe' || raw === 'off') {
    return raw;
  }
  throw new Error(`${name} must be one of: safe, off.`);
}

function envUiDepth(name: string, fallback: UiDepth): UiDepth {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  if (raw === 'standard' || raw === 'deep') {
    return raw;
  }
  throw new Error(`${name} must be one of: standard, deep.`);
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
