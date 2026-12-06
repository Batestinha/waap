import { setTimeout as pause } from 'node:timers/promises';
import type { Browser, Page } from 'puppeteer';
import { readWhatsAppWebWid } from './whatsappWebEngine';

const WHATSAPP_WEB_URL = 'https://web.whatsapp.com/';
/** WhatsApp Web's own module for linking with a phone number's code: an upstream internal, see `linkCodeIssue`. */
export const LINK_CODE_MODULE = 'WAWebAltDeviceLinkingApi';
const LINK_CODE_FUNCTIONS = ['setPairingType', 'initializeAltDeviceLinking', 'startAltLinkingFlow'];

export interface WorkspaceLinkTimings {
  /** Until the page shows either a logged-in account or its login page. */
  loadMs: number;
  /** From handing out the code until the page logs in. WhatsApp replaces a code after about three minutes. */
  loginMs: number;
  /** From login until the core confirms the account. */
  identityMs: number;
  pollMs: number;
}

export const DEFAULT_WORKSPACE_LINK_TIMINGS: WorkspaceLinkTimings = { loadMs: 120_000, loginMs: 170_000, identityMs: 60_000, pollMs: 1_000 };

export interface WorkspaceLinkOutcome {
  status: 'linked' | 'already-linked' | 'other-account' | 'failed';
  detail: string;
}

type PageState = 'logged-in' | 'login-page';

/**
 * Links a WhatsApp Web profile to the account of `phone` with a link code instead of a QR: the
 * page asks WhatsApp for the code of its "link with phone number" flow, `sendCode` hands it to
 * whoever enters it on the account's primary device, and the page logs in. A profile that is
 * already logged in is only checked. `matchesAccount` (the core) decides whether the page's
 * account is this profile's.
 */
export async function linkWorkspaceWithCode(input: {
  browser: Browser;
  phone: string;
  signal: AbortSignal;
  matchesAccount: (page: Page) => Promise<boolean>;
  sendCode: (code: string) => void;
  timings?: Partial<WorkspaceLinkTimings> | undefined;
}): Promise<WorkspaceLinkOutcome> {
  const timings = { ...DEFAULT_WORKSPACE_LINK_TIMINGS, ...input.timings };
  const page = (await input.browser.pages())[0] ?? await input.browser.newPage();
  // Without this, WhatsApp Web answers a headless browser with "WhatsApp works with Google Chrome 100+".
  const agent = await input.browser.userAgent();
  await page.setUserAgent(agent.replace('HeadlessChrome/', 'Chrome/'));
  await page.goto(WHATSAPP_WEB_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  const first = await poll(input.signal, timings.loadMs, timings.pollMs, () => pageState(page));
  if (first === 'logged-in') {
    return await confirmAccount(page, input, timings)
      ? { status: 'already-linked', detail: 'The workspace was already logged in to this account.' }
      : { status: 'other-account', detail: 'The workspace is logged in to another account.' };
  }
  if (first !== 'login-page') return { status: 'failed', detail: 'WhatsApp Web showed neither an account nor its login page.' };

  const code = linkCodeOf(await page.evaluate(async (phone: string, moduleName: string) => {
    const api = (window as unknown as { require: (name: string) => {
      setPairingType: (type: string) => void; initializeAltDeviceLinking: () => Promise<unknown>;
      startAltLinkingFlow: (phone: string, notify: boolean) => Promise<unknown>;
    } }).require(moduleName);
    api.setPairingType('ALT_DEVICE_LINKING');
    await api.initializeAltDeviceLinking();
    return api.startAltLinkingFlow(phone, true);
  }, input.phone, LINK_CODE_MODULE).catch(() => null));
  if (!code) return { status: 'failed', detail: 'WhatsApp Web did not give a link code for the number.' };
  input.sendCode(code);

  const loggedIn = await poll(input.signal, timings.loginMs, timings.pollMs,
    async () => (await pageState(page)) === 'logged-in' ? 'logged-in' as const : null);
  if (!loggedIn) return { status: 'failed', detail: 'WhatsApp Web did not log in with the link code in time.' };
  return await confirmAccount(page, input, timings)
    ? { status: 'linked', detail: 'The workspace is linked to the account.' }
    : { status: 'other-account', detail: 'The workspace logged in, but not as this account.' };
}

/**
 * Whether WhatsApp Web still offers what `linkWorkspaceWithCode` calls, checked without calling
 * any of it: null when it does, otherwise what is missing. The compatibility check reports it, so
 * an upstream change shows as an issue, not as a failed link when an operator needs one.
 */
export async function linkCodeIssue(page: Page): Promise<string | null> {
  return page.evaluate((moduleName: string, names: string[]) => {
    let api: Record<string, unknown> | null = null;
    try {
      api = ((window as unknown as { require?: (name: string) => Record<string, unknown> | null }).require?.(moduleName)) ?? null;
    } catch {
      api = null;
    }
    if (!api) return `Missing module: ${moduleName}.`;
    const found = api;
    const missing = names.filter((name) => typeof found[name] !== 'function');
    return missing.length ? `Missing ${missing.map((name) => `${moduleName}.${name}`).join(', ')}.` : null;
  }, LINK_CODE_MODULE, LINK_CODE_FUNCTIONS);
}

/** The code WhatsApp gives, without its separator, or null if it is not one. */
export function linkCodeOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.replace(/[-\s]/g, '').toUpperCase();
  return /^[A-Z0-9]{8}$/.test(code) ? code : null;
}

async function pageState(page: Page): Promise<PageState | null> {
  if (await readWhatsAppWebWid(page).catch(() => null)) return 'logged-in';
  return page.evaluate(() => {
    if (document.querySelector('#pane-side')) return 'logged-in' as const;
    // The link API needs WhatsApp's storage, which is ready once the QR of the login page shows.
    if (!document.querySelector('canvas, [data-ref]')) return null;
    try {
      return (window as unknown as { require?: (name: string) => unknown }).require?.('WAWebAltDeviceLinkingApi') ? 'login-page' as const : null;
    } catch {
      return null;
    }
  }).catch(() => null);
}

async function confirmAccount(page: Page, input: { signal: AbortSignal; matchesAccount: (page: Page) => Promise<boolean> },
  timings: WorkspaceLinkTimings): Promise<boolean> {
  return Boolean(await poll(input.signal, timings.identityMs, timings.pollMs,
    async () => (await input.matchesAccount(page).catch(() => false)) ? true : null));
}

async function poll<T>(signal: AbortSignal, timeoutMs: number, everyMs: number, read: () => Promise<T | null>): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const value = await read();
    if (value !== null) return value;
    if (Date.now() >= deadline) return null;
    await pause(everyMs, undefined, { signal });
  }
}
