import { describe, expect, it } from 'vitest';
import type { Browser, Page } from 'puppeteer';
import { commandSchemas, eventSchemas, resultSchemas } from '../packages/web-viewer-protocol/src';
import { readWhatsAppWebWid } from '../src/platform/operatorConsole/whatsappWebEngine';
import { linkCodeIssue, linkCodeOf, linkWorkspaceWithCode } from '../src/platform/operatorConsole/whatsappWebLinkCode';

const ACCOUNT = '351910000003@c.us';
const FAST = { loadMs: 50, loginMs: 50, identityMs: 20, pollMs: 1 };

/** A WhatsApp Web page: on its login page until a code is entered, then logged in as `loginAs`. */
function fakePage(options: { wid?: string | null; loginPage?: boolean; code?: unknown; loginAs?: string | null } = {}) {
  const state = { wid: options.wid ?? null, requestedFor: null as string | null, agent: '' };
  const page = {
    setUserAgent: async (agent: string) => { state.agent = agent; },
    goto: async () => null,
    evaluate: async (fn: (...args: unknown[]) => unknown, arg?: unknown) => {
      const source = fn.toString();
      if (source.includes('WAWebUserPrefsMeUser')) return state.wid;
      if (source.includes('startAltLinkingFlow')) {
        state.requestedFor = String(arg);
        return options.code === undefined ? 'ABCD-1234' : options.code;
      }
      if (source.includes('#pane-side')) return state.wid ? 'logged-in' : options.loginPage === false ? null : 'login-page';
      throw new Error('unexpected evaluate');
    }
  };
  const browser = { pages: async () => [page], userAgent: async () => 'Mozilla/5.0 HeadlessChrome/150.0.0.0 Safari/537.36' };
  const login = () => { if (options.loginAs !== null) state.wid = options.loginAs ?? ACCOUNT; };
  return { state, browser: browser as unknown as Browser, login };
}

const isAccount = async (page: Page) => (await readWhatsAppWebWid(page)) === ACCOUNT;

describe('linkWorkspaceWithCode', () => {
  it('asks WhatsApp Web for a link code, hands it out and confirms the account that logs in', async () => {
    const f = fakePage();
    const codes: string[] = [];
    const result = await linkWorkspaceWithCode({
      browser: f.browser, phone: '351910000003', signal: AbortSignal.timeout(5000), timings: FAST, matchesAccount: isAccount,
      sendCode: (code) => { codes.push(code); f.login(); }
    });
    expect(result).toEqual({ status: 'linked', detail: 'The workspace is linked to the account.' });
    expect(codes).toEqual(['ABCD1234']);
    expect(f.state.requestedFor).toBe('351910000003');
    expect(f.state.agent).toBe('Mozilla/5.0 Chrome/150.0.0.0 Safari/537.36');
  });

  it('only checks a workspace that is already logged in', async () => {
    const codes: string[] = [];
    const mine = fakePage({ wid: ACCOUNT });
    expect(await linkWorkspaceWithCode({ browser: mine.browser, phone: '351910000003', signal: AbortSignal.timeout(5000), timings: FAST,
      matchesAccount: isAccount, sendCode: (code) => codes.push(code) })).toMatchObject({ status: 'already-linked' });
    const other = fakePage({ wid: '351999999999@c.us' });
    expect(await linkWorkspaceWithCode({ browser: other.browser, phone: '351910000003', signal: AbortSignal.timeout(5000), timings: FAST,
      matchesAccount: isAccount, sendCode: (code) => codes.push(code) })).toMatchObject({ status: 'other-account' });
    expect(codes).toEqual([]);
  });

  it('reports a login as another account, no code, no login and no login page', async () => {
    const signal = () => AbortSignal.timeout(5000);
    const wrong = fakePage({ loginAs: '351999999999@c.us' });
    expect(await linkWorkspaceWithCode({ browser: wrong.browser, phone: '351910000003', signal: signal(), timings: FAST,
      matchesAccount: isAccount, sendCode: () => wrong.login() })).toMatchObject({ status: 'other-account' });
    const noCode = fakePage({ code: null });
    expect(await linkWorkspaceWithCode({ browser: noCode.browser, phone: '351910000003', signal: signal(), timings: FAST,
      matchesAccount: isAccount, sendCode: () => undefined })).toMatchObject({ status: 'failed', detail: expect.stringContaining('did not give a link code') });
    const never = fakePage({ loginAs: null });
    expect(await linkWorkspaceWithCode({ browser: never.browser, phone: '351910000003', signal: signal(), timings: FAST,
      matchesAccount: isAccount, sendCode: () => never.login() })).toMatchObject({ status: 'failed', detail: expect.stringContaining('in time') });
    const blank = fakePage({ loginPage: false });
    expect(await linkWorkspaceWithCode({ browser: blank.browser, phone: '351910000003', signal: signal(), timings: FAST,
      matchesAccount: isAccount, sendCode: () => undefined })).toMatchObject({ status: 'failed', detail: expect.stringContaining('neither') });
  });

  it('stops when the link is aborted', async () => {
    const f = fakePage({ loginAs: null });
    const stop = new AbortController();
    const linking = linkWorkspaceWithCode({ browser: f.browser, phone: '351910000003', signal: stop.signal,
      timings: { ...FAST, loginMs: 60_000 }, matchesAccount: isAccount, sendCode: () => setTimeout(() => stop.abort(), 5) });
    await expect(linking).rejects.toThrow();
  });

  it('normalises the code WhatsApp shows', () => {
    expect(linkCodeOf('abcd-1234')).toBe('ABCD1234');
    expect(linkCodeOf('ABCD 1234')).toBe('ABCD1234');
    expect(linkCodeOf('ABC-123')).toBeNull();
    expect(linkCodeOf(12345678)).toBeNull();
  });
});

describe('linkCodeIssue', () => {
  /** Runs the page function against a stub module loader; nothing in the module is called. */
  const pageWith = (modules: Record<string, unknown>) => ({
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
      const scope = globalThis as unknown as { window?: unknown };
      const previous = scope.window;
      scope.window = { require: (name: string) => { if (!(name in modules)) throw new Error('unknown module'); return modules[name]; } };
      try { return await fn(...args); } finally { scope.window = previous; }
    }
  }) as unknown as Page;
  const never = () => { throw new Error('called'); };

  it('finds the module and its three functions without calling them', async () => {
    expect(await linkCodeIssue(pageWith({ WAWebAltDeviceLinkingApi: { setPairingType: never, initializeAltDeviceLinking: never, startAltLinkingFlow: never } }))).toBeNull();
    expect(await linkCodeIssue(pageWith({ WAWebAltDeviceLinkingApi: { setPairingType: never } })))
      .toBe('Missing WAWebAltDeviceLinkingApi.initializeAltDeviceLinking, WAWebAltDeviceLinkingApi.startAltLinkingFlow.');
    expect(await linkCodeIssue(pageWith({}))).toBe('Missing module: WAWebAltDeviceLinkingApi.');
  });
});

describe('web viewer link protocol', () => {
  it('carries a number of digits, an 8-character code and the outcome', () => {
    expect(commandSchemas.link.parse({ phone: '351910000003' })).toEqual({ phone: '351910000003' });
    expect(() => commandSchemas.link.parse({ phone: '+351 910 000 003' })).toThrow();
    expect(eventSchemas.linkCode.parse({ code: 'ABCD1234' })).toEqual({ code: 'ABCD1234' });
    expect(() => eventSchemas.linkCode.parse({ code: 'ABCD-1234' })).toThrow();
    expect(resultSchemas.link.parse({ status: 'already-linked', detail: '' })).toMatchObject({ status: 'already-linked' });
    expect(() => resultSchemas.link.parse({ status: 'unavailable', detail: '' })).toThrow();
    const check = { status: 'passed', build: null, detail: '', probeCode: '0'.repeat(64) };
    expect(resultSchemas.check.parse({ ...check, linkCodeIssue: 'Missing module: X.' })).toMatchObject({ linkCodeIssue: 'Missing module: X.' });
    expect(resultSchemas.check.parse(check)).not.toHaveProperty('linkCodeIssue');
    expect(resultSchemas.check.parse({ ...check, app: 'business' })).toMatchObject({ app: 'business' });
    expect(() => resultSchemas.check.parse({ ...check, app: 'enterprise' })).toThrow();
  });
});
