import { describe, expect, it, vi } from 'vitest';
import { checkWebCompatibility, runningConsoleImage } from '../src/platform/webCompatibility/monitor';
import { compatibilityIncidents, compatibilityStatus, emptyReport, HOUR, reportSchema } from '../src/platform/webCompatibility/report';
import { checkLinkedViewport, type ViewportResult } from '../src/platform/webCompatibility/viewport';
import { WhatsAppWebCompactAdapter } from '../src/platform/operatorConsole/whatsappWebCompact';
import type { Browser, Page } from 'puppeteer';
import { checkLocalizedDocument } from '../src/platform/webCompatibility/viewerLanguage';
const quick = { settleMs: 0, readMs: 50, pollMs: 1 };

const signal = new AbortController().signal;
const target = (sessionId: string) => ({ sessionId, label: sessionId });
const firstBuild = '2.3000.100';
const secondBuild = '2.3000.101';
function health(build = firstBuild, includeEligibility = true) {
  return { sessionReadyState: 'ready', whatsappWebBuild: build, probes: [
    { id: 'community.create', status: 'unsupported' },
    ...(includeEligibility ? [{ id: 'group.historyBundle.check', status: 'available' }] : [])
  ] };
}
function checks() {
  return { published: vi.fn(async () => firstBuild), suites: vi.fn(async (): Promise<Array<string | { name: string; output: string }>> => []),
    prepareRuntime: vi.fn(async (_sessionId: string, _signal: AbortSignal) => {}),
    restoreRuntime: vi.fn(async (_sessionId: string) => {}),
    probes: vi.fn(async (): Promise<unknown> => health()),
    viewport: vi.fn(async (_sessionId: string, ..._rest: unknown[]): Promise<ViewportResult> => ({ build: firstBuild, status: 'passed', detail: '' })),
    probeReadyWait: { limitMs: 20, pollMs: 5 },
    // The monitor's probe logic, exercised with the probe the bots' Web provider used to need.
    probeIds: ['group.historyBundle.check'] as string[] | undefined };
}

function makeLiveChecksDue(state: ReturnType<typeof emptyReport>) {
  for (const account of state.accounts) account.checkedAt -= 24 * HOUR;
}

describe('WABP WhatsApp Web compatibility checks', () => {
  it('reads no runtime probes and clears old probe issues once no Web probe is monitored', async () => {
    const runners = { ...checks(), probeIds: undefined };
    const previous = emptyReport();
    previous.accounts = [{ ...target('test'), expectedProbes: ['group.historyBundle.check'], viewportBuild: null, viewportLanguages: [],
      probesBuild: firstBuild, probeSource: 'runtime', checkedAt: 0,
      issues: { 'probe:group.historyBundle.check': 'missing', probeSession: 'stale' } }];
    const state = await checkWebCompatibility(previous, [{ ...target('test'), designated: true }], runners, signal);
    expect(runners.probes).not.toHaveBeenCalled();
    expect(runners.prepareRuntime).toHaveBeenCalledOnce();
    expect(runners.viewport).toHaveBeenCalledWith('test', signal, false, undefined);
    expect(state.accounts[0]).toMatchObject({ expectedProbes: [], probesBuild: null, viewportBuild: firstBuild, issues: {} });
    expect(compatibilityIncidents(state).filter(incident => incident.id.includes(':probe'))).toEqual([]);
  });

  it('reports missing workspace link codes as their own issue, without failing the viewport', async () => {
    const runners = { ...checks(), probeIds: undefined };
    runners.viewport.mockResolvedValueOnce({ build: firstBuild, status: 'passed', detail: '', linkCodeIssue: 'Missing module: WAWebAltDeviceLinkingApi.' });
    const state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    expect(state.accounts[0]?.issues).toEqual({ linkCode: `Web build ${firstBuild} · Workspace link codes: Missing module: WAWebAltDeviceLinkingApi.` });
    expect(compatibilityIncidents(state).map(incident => incident.title)).toContain('test · The primary device cannot link WhatsApp Web workspaces');
    makeLiveChecksDue(state);
    const again = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(again.accounts[0]?.issues).toEqual({});
  });

  it('records the app each journey saw, as information that raises no issue', async () => {
    const runners = { ...checks(), probeIds: undefined };
    const targets = [target('business'), target('personal')];
    runners.viewport.mockImplementation(async (sessionId: string) =>
      ({ build: firstBuild, status: 'passed', detail: '', app: sessionId === 'business' ? 'business' : 'personal' }));
    const state = await checkWebCompatibility(emptyReport(), targets, runners, signal);
    expect(state.accounts.map(account => account.viewportApp)).toEqual(['business', 'personal']);
    expect(state.issues).toEqual({});
    // The Business account was moved to WhatsApp. Report-level issues fail the maintainers' release qualification,
    // so the missing Business coverage stays information (viewportApp) until that gate treats it as such.
    makeLiveChecksDue(state);
    runners.viewport.mockImplementation(async () => ({ build: firstBuild, status: 'passed', detail: '', app: 'personal' }));
    const moved = await checkWebCompatibility(state, targets, runners, signal);
    expect(moved.accounts.map(account => account.viewportApp)).toEqual(['personal', 'personal']);
    expect(moved.issues).toEqual({});
    // A viewer that does not report the app yet leaves it unknown, and asks for nothing.
    makeLiveChecksDue(moved);
    runners.viewport.mockImplementation(async () => ({ build: firstBuild, status: 'passed', detail: '' }));
    const older = await checkWebCompatibility(moved, targets, runners, signal);
    expect(older.accounts.map(account => account.viewportApp)).toEqual([undefined, undefined]);
    expect(older.issues).toEqual({});
    expect(reportSchema.parse(JSON.parse(JSON.stringify(moved))).accounts[0]?.viewportApp).toBe('personal');
  });

  it('borrows only the designated bot around both live checks and returns it on cancellation', async () => {
    const runners = checks();
    const targets = [target('monitored'), { ...target('dedicated'), designated: true as const }];
    const state = await checkWebCompatibility(emptyReport(), targets, runners, signal);
    expect(runners.prepareRuntime.mock.calls).toEqual([['dedicated', signal]]);
    expect(runners.restoreRuntime.mock.calls).toEqual([['dedicated']]);
    expect(runners.prepareRuntime.mock.invocationCallOrder[0]).toBeLessThan(runners.probes.mock.invocationCallOrder[1]!);
    expect(runners.viewport.mock.invocationCallOrder[1]).toBeLessThan(runners.restoreRuntime.mock.invocationCallOrder[0]!);
    await checkWebCompatibility(state, targets, runners, signal);
    expect(runners.prepareRuntime).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    runners.prepareRuntime.mockImplementationOnce(async () => { controller.abort(); });
    makeLiveChecksDue(state);
    await expect(checkWebCompatibility(state, targets.slice(1), runners, controller.signal)).rejects.toThrow();
    expect(runners.restoreRuntime).toHaveBeenCalledTimes(2);
  });

  it('still checks the viewport after a failed start and reports a failed restore', async () => {
    const runners = checks();
    runners.prepareRuntime.mockRejectedValueOnce(new Error('bridge unavailable'));
    runners.restoreRuntime.mockRejectedValueOnce(new Error('stop unavailable'));
    const state = await checkWebCompatibility(emptyReport(), [{ ...target('dedicated'), designated: true }], runners, signal);
    expect(runners.viewport).toHaveBeenCalledOnce();
    expect(state.accounts[0]!.issues).toMatchObject({ runtimeStart: expect.any(String), runtimeStop: expect.any(String) });
  });

  it('checks the public version hourly and launches live checks daily or when the public build changes', async () => {
    const runners = checks();
    let state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    expect(state.issues).toEqual({});
    expect(runners.suites).toHaveBeenCalledOnce();
    runners.suites.mockClear();
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.published).toHaveBeenCalledTimes(2);
    expect(runners.suites).not.toHaveBeenCalled();
    expect(runners.viewport).toHaveBeenCalledOnce();
    expect(runners.probes).toHaveBeenCalledOnce();
    makeLiveChecksDue(state);
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.viewport).toHaveBeenCalledTimes(2);
    expect(runners.suites).not.toHaveBeenCalled();
    runners.published.mockResolvedValue(secondBuild);
    runners.probes.mockResolvedValue(health(secondBuild, false));
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.viewport).toHaveBeenCalledTimes(3);
    expect(runners.suites).toHaveBeenCalledOnce();
    expect(state.accounts[0]!.issues['probe:group.historyBundle.check']).toContain('group.historyBundle.check (missing)');
    expect(state.accounts[0]!.issues['probe:group.historyBundle.check']).toContain(secondBuild);
    expect(state.accounts[0]!.issues['probe:community.create']).toBeUndefined();
  });

  it('rechecks every offline suite daily even if the Web build stays the same', async () => {
    const runners = checks();
    let state = await checkWebCompatibility(emptyReport(), [target('one')], runners, signal);
    state.suitesCheckedAt -= 24 * HOUR;
    state = await checkWebCompatibility(state, [target('one')], runners, signal);
    expect(runners.suites).toHaveBeenCalledTimes(2);
    await checkWebCompatibility(state, [target('one')], runners, signal);
    expect(runners.suites).toHaveBeenCalledTimes(2);
    expect(runners.viewport).toHaveBeenCalledOnce();
  });

  it('checks legacy reports and runs live and offline checks after deployment even on the same build', async () => {
    const runners = checks();
    const state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal, 'first-image');
    const legacy = reportSchema.parse({
      ...state, accounts: state.accounts.map(account => ({ ...account, checkedAt: undefined }))
    });
    const refreshed = await checkWebCompatibility(legacy, [target('test')], runners, signal, 'first-image');
    expect(runners.viewport).toHaveBeenCalledTimes(2);
    expect(runners.suites).toHaveBeenCalledOnce();
    const deployed = await checkWebCompatibility(refreshed, [target('test')], runners, signal, 'second-image');
    expect(deployed.consoleImage).toBe('second-image');
    expect(runners.viewport).toHaveBeenCalledTimes(3);
    expect(runners.suites).toHaveBeenCalledTimes(2);
  });

  it('keeps the live journeys for a new viewer, not for every console release', async () => {
    const runners = checks();
    const viewer = { runtime: 'r1', chromium: '151.0.1.1', driver: 'd1' };
    const run = (state: ReturnType<typeof emptyReport>, image: string, current: typeof viewer | null) =>
      checkWebCompatibility(state, [target('test')], runners, signal, image, current);
    let state = await run(emptyReport(), 'first-image', viewer);
    expect(state.viewer).toEqual(viewer);
    state = await run(state, 'second-image', viewer);
    expect(runners.viewport).toHaveBeenCalledOnce();
    expect(runners.suites).toHaveBeenCalledTimes(2);
    // The carried-over live result still counts as tested on the new image.
    expect(state.testedBuilds).toEqual([firstBuild]);
    for (const change of [{ runtime: 'r2' }, { chromium: '156.0.1.1' }, { driver: 'd2' }]) {
      runners.viewport.mockClear();
      state = await run(state, 'second-image', { ...state.viewer!, ...change });
      expect(runners.viewport).toHaveBeenCalledOnce();
    }
    runners.viewport.mockClear();
    const known = state.viewer!;
    state = await run(state, 'second-image', null);
    state = await run(state, 'second-image', known);
    expect(runners.viewport).not.toHaveBeenCalled();
    // An unidentified viewer counts as new with every console image.
    state = await run(state, 'third-image', null);
    expect(runners.viewport).toHaveBeenCalledOnce();
    expect(reportSchema.parse(state).viewer).toEqual(known);
  });

  it.each(['not-started', 'client-created'])('checks probes in the linked viewer when the runtime provider is %s', async provider => {
    const runners = checks();
    // The viewer's report of the monitored probe (no probe is active any more, so it is written out here).
    const sample = health(secondBuild);
    for (const probe of sample.probes) probe.status = 'available';
    runners.probes.mockResolvedValue({ sessionReadyState: provider, probes: [] });
    runners.viewport.mockResolvedValue({ build: secondBuild, status: 'unavailable', detail: 'Viewer is syncing',
      probeReport: sample as unknown as NonNullable<ViewportResult['probeReport']> });
    const state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    expect(runners.viewport).toHaveBeenCalledWith('test', signal, true, undefined);
    expect(state.accounts[0]).toMatchObject({ probesBuild: secondBuild, probeSource: 'viewer', issues: { viewportSession: 'Viewer is syncing' } });
    expect(state.accounts[0]!.issues.probeSession).toBeUndefined();
    expect(state.accounts[0]!.expectedProbes).toEqual(['group.historyBundle.check']);

    runners.probes.mockRejectedValue(new Error('Runtime unreachable'));
    makeLiveChecksDue(state);
    const down = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.viewport).toHaveBeenLastCalledWith('test', signal, false, undefined);
    expect(down.accounts[0]!.issues.probeSession).toBeTruthy();
  });

  it('waits for a woken Web provider to finish starting before it asks the viewer for probes', async () => {
    const runners = checks();
    const starting = { sessionReadyState: 'client-created', probes: [] };
    runners.probes.mockResolvedValueOnce(starting).mockResolvedValueOnce(starting);
    const state = await checkWebCompatibility(emptyReport(), [target('test')], { ...runners, probeReadyWait: { limitMs: 5_000, pollMs: 1 } }, signal);
    expect(runners.probes).toHaveBeenCalledTimes(3);
    expect(runners.viewport).toHaveBeenCalledWith('test', signal, false, undefined);
    expect(state.accounts[0]).toMatchObject({ probesBuild: firstBuild, probeSource: 'runtime' });
    expect(state.accounts[0]!.issues).toEqual({});

    // A provider that stays logged out or syncing hands the probes to the viewer once the wait ends.
    runners.probes.mockReset().mockResolvedValue(starting);
    makeLiveChecksDue(state);
    const stuck = await checkWebCompatibility(state, [target('test')], { ...runners, probeReadyWait: { limitMs: 10, pollMs: 5 } }, signal);
    expect(runners.probes.mock.calls.length).toBeGreaterThan(1);
    expect(runners.probes.mock.calls.length).toBeLessThanOrEqual(3);
    expect(runners.viewport).toHaveBeenLastCalledWith('test', signal, true, undefined);
    expect(stuck.accounts[0]!.issues.probeSession).toBeTruthy();

    // A provider the read did not start is not polled.
    runners.probes.mockReset().mockResolvedValue({ sessionReadyState: 'not-started', probes: [] });
    makeLiveChecksDue(stuck);
    await checkWebCompatibility(stuck, [target('test')], { ...runners, probeReadyWait: { limitMs: 5_000, pollMs: 1 } }, signal);
    expect(runners.probes).toHaveBeenCalledOnce();

    // A stopping console does not wait for the provider.
    const controller = new AbortController();
    runners.probes.mockReset().mockImplementation(async () => { controller.abort(); return starting; });
    makeLiveChecksDue(stuck);
    await expect(checkWebCompatibility(stuck, [target('test')], { ...runners, probeReadyWait: { limitMs: 600_000, pollMs: 300_000 } },
      controller.signal)).rejects.toThrow();
    expect(runners.probes).toHaveBeenCalledOnce();
  });

  it('runs the group journey when its fixture changes and flags a missing designated fixture', async () => {
    const runners = checks();
    const account = { ...target('test'), designated: true as const };
    const previous = await checkWebCompatibility(emptyReport(), [account], runners, signal);
    expect(previous.accounts[0]?.issues.groupTarget).toBeTruthy();
    const configured = await checkWebCompatibility(previous, [{ ...account, groupName: 'Fixture' }], runners, signal);
    expect(runners.viewport).toHaveBeenLastCalledWith('test', signal, false, 'Fixture');
    expect(configured.accounts[0]?.issues.groupTarget).toBeUndefined();
    const removed = await checkWebCompatibility(configured, [account], runners, signal);
    expect(removed.accounts[0]?.groupName).toBeUndefined();
    expect(removed.accounts[0]?.issues.groupTarget).toBeTruthy();
  });

  it('retains confirmed regressions through an unreachable session and resolves them on a verified recovery', async () => {
    const runners = checks();
    let state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    runners.probes.mockResolvedValue(health(firstBuild, false));
    runners.viewport.mockResolvedValue({ build: firstBuild, status: 'failed', detail: 'phone composer' });
    makeLiveChecksDue(state);
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    const ids = compatibilityIncidents(state).map(entry => entry.id);
    expect(ids).toContain('whatsapp-web-compatibility:test:viewport');
    expect(ids).toContain('whatsapp-web-compatibility:test:probe:group.historyBundle.check');
    runners.probes.mockResolvedValue({ sessionReadyState: 'not-started', probes: [] });
    runners.viewport.mockResolvedValue({ build: null, status: 'busy', detail: 'Test viewer is in use' });
    makeLiveChecksDue(state);
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(state.accounts[0]!.issues).toMatchObject({ viewport: expect.stringContaining('phone composer'),
      'probe:group.historyBundle.check': expect.stringContaining('missing'), probeSession: expect.any(String), viewportSession: expect.any(String) });
    const poll = checks();
    poll.published.mockRejectedValueOnce(new Error('version feed unreachable'));
    const pollOnly = await checkWebCompatibility(state, [target('test')], poll, signal);
    expect(pollOnly.accounts).toEqual(state.accounts);
    expect(pollOnly.issues.published).toBeTruthy();
    expect(poll.viewport).not.toHaveBeenCalled();
    makeLiveChecksDue(state);
    state = await checkWebCompatibility(state, [target('test')], checks(), signal);
    expect(compatibilityIncidents(state)).toEqual([]);
    expect(compatibilityIncidents(state, state.checkedAt + 4 * 3600_000)[0]?.id).toBe('whatsapp-web-compatibility:worker');
  });

  it('replays a journey following a native document replacement and preserves a layout failure', async () => {
    const page = { goto: vi.fn(), evaluate: vi.fn(), $: vi.fn(async (): Promise<unknown> => null) };
    const run = vi.fn().mockRejectedValueOnce(new Error('reloading')).mockResolvedValueOnce(undefined);
    page.evaluate.mockResolvedValueOnce(1).mockResolvedValue(2);
    const url = 'https://web.whatsapp.com/?locale=pt_PT&lang=pt';
    await checkLocalizedDocument(page as unknown as Page, url, signal, run, quick);
    expect(run).toHaveBeenCalledTimes(2);
    // Each language opens in a new renderer: the one before keeps every document it replaced (12-07).
    expect(page.goto.mock.calls.map(call => call[0])).toEqual(['about:blank', url]);
    const broken = vi.fn().mockRejectedValue(new Error('covered control'));
    await expect(checkLocalizedDocument(page as unknown as Page, url, signal, broken, quick)).rejects.toThrow('covered control');
    expect(broken).toHaveBeenCalledOnce();
  });

  it('waits for a document that is still being replaced, and replays after each of several reloads', async () => {
    // 12-06 ar_AR: the read right after a failure hit "Execution context was destroyed", and a second reload followed.
    const page = { goto: vi.fn(), evaluate: vi.fn(), $: vi.fn(async (): Promise<unknown> => null) };
    const destroyed = new Error('Execution context was destroyed, most likely because of a navigation.');
    page.evaluate.mockResolvedValueOnce(1).mockRejectedValueOnce(destroyed).mockResolvedValueOnce(2)
      .mockResolvedValueOnce(2).mockRejectedValueOnce(destroyed).mockRejectedValueOnce(destroyed).mockResolvedValue(3);
    const run = vi.fn().mockRejectedValueOnce(new Error('Ambiguous compatibility group'))
      .mockRejectedValueOnce(new Error('Ambiguous compatibility group')).mockResolvedValueOnce(undefined);
    await checkLocalizedDocument(page as unknown as Page, 'https://web.whatsapp.com/?locale=ar_AR&lang=ar', signal, run, quick);
    expect(run).toHaveBeenCalledTimes(3);
    // A document that cannot be read at all is no evidence of a reload: the failure stands.
    const gone = { goto: vi.fn(), evaluate: vi.fn().mockResolvedValueOnce(1).mockRejectedValue(destroyed), $: vi.fn(async () => null) };
    const failing = vi.fn().mockRejectedValue(new Error('covered control'));
    await expect(checkLocalizedDocument(gone as unknown as Page, 'https://web.whatsapp.com/?locale=ar_AR&lang=ar', signal, failing, quick))
      .rejects.toThrow('covered control');
    expect(failing).toHaveBeenCalledOnce();
  });

  it('reopens the chat list before replaying a journey that stopped inside a chat', async () => {
    const page = { goto: vi.fn(), evaluate: vi.fn().mockResolvedValueOnce(1).mockResolvedValue(2), $: vi.fn(async () => ({})) };
    const run = vi.fn().mockRejectedValueOnce(new Error('sticker picker')).mockResolvedValueOnce(undefined);
    await checkLocalizedDocument(page as unknown as Page, 'https://web.whatsapp.com/?locale=pt_PT&lang=pt', signal, run, quick);
    expect(page.$).toHaveBeenCalledWith('#main');
    const url = 'https://web.whatsapp.com/?locale=pt_PT&lang=pt';
    expect(page.goto.mock.calls.map(call => call[0])).toEqual(['about:blank', url, 'about:blank', url]);
    expect(page.goto.mock.invocationCallOrder[3]).toBeLessThan(run.mock.invocationCallOrder[1]!);
  });

  it('records completed UI languages and identifies the panel that failed on the next check', async () => {
    const runners = checks();
    const targets = [{ ...target('linked'), groupName: 'Fixture group' }];
    runners.viewport.mockResolvedValueOnce({ status: 'passed', build: firstBuild, detail: '', languages: ['en', 'pt', 'es'] });
    const first = await checkWebCompatibility(emptyReport(), targets, runners, signal);
    expect(first.accounts[0]?.viewportLanguages).toEqual(['en', 'pt', 'es']);
    makeLiveChecksDue(first);
    runners.viewport.mockResolvedValueOnce({ status: 'failed', build: firstBuild, detail: 'es · sticker picker', languages: ['en', 'pt'] });
    const next = await checkWebCompatibility(first, targets, runners, signal);
    expect(next.accounts[0]?.viewportLanguages).toEqual(['en', 'pt']);
    expect(compatibilityIncidents(next).map(i => i.detail)).toContain('Web build ' + firstBuild + ' · es · sticker picker');
  });

  it('pauses an account\'s live checks after WhatsApp answers 429, as WABP\'s sends pause after a throttle', async () => {
    const runners = checks();
    const targets = [{ ...target('limited'), designated: true as const, groupName: 'Fixture' }, target('other')];
    const throttled: ViewportResult = { build: firstBuild, status: 'failed', detail: 'en_GB · attachment image decoding · editor missing', rateLimited: 43 };
    const passed: ViewportResult = { build: firstBuild, status: 'passed', detail: '' };
    runners.viewport.mockImplementation(async (sessionId: string) => sessionId === 'limited' ? throttled : passed);
    let state = await checkWebCompatibility(emptyReport(), targets, runners, signal);
    const limited = () => state.accounts.find(account => account.sessionId === 'limited')!;
    // Time passes for the account: its last check, the 429 and the end of its pause move back together.
    const age = (ms: number) => { const account = limited(); account.checkedAt -= ms; account.rateLimit!.seenAt -= ms; account.rateLimit!.until -= ms; };
    let seenAt = limited().checkedAt;
    expect(limited().rateLimit).toEqual({ seenAt, until: seenAt + 6 * HOUR, streak: 1 });
    expect(limited().issues.rateLimited).toContain('429');
    expect(compatibilityIncidents(state).map(entry => entry.id)).toContain('whatsapp-web-compatibility:limited:rateLimited');
    expect(state.accounts.find(account => account.sessionId === 'other')!.issues).toEqual({});

    // A new public build checks every account but the paused one: no browser and no test bot for it.
    runners.viewport.mockClear();
    runners.prepareRuntime.mockClear();
    runners.published.mockResolvedValue(secondBuild);
    state = await checkWebCompatibility(state, targets, runners, signal, state.consoleImage, { runtime: 'r2', chromium: 'c', driver: 'd' });
    expect(runners.viewport.mock.calls.map(call => call[0])).toEqual(['other']);
    expect(runners.prepareRuntime).not.toHaveBeenCalled();
    expect(limited().checkedAt).toBe(seenAt);
    expect(limited().issues.viewport).toContain('attachment image decoding');

    // Once the pause is over it is checked again, without waiting for a new build; a clean journey closes the incident.
    age(7 * HOUR);
    runners.viewport.mockClear();
    runners.viewport.mockResolvedValue({ ...passed, build: secondBuild });
    state = await checkWebCompatibility(state, targets, runners, signal);
    expect(runners.viewport.mock.calls.map(call => call[0])).toEqual(['limited']);
    expect(limited().issues).toEqual({});
    expect(limited().rateLimit).toMatchObject({ streak: 1 });

    // Another 429 within a day of the last doubles the pause, up to a day.
    runners.viewport.mockResolvedValue(throttled);
    runners.published.mockResolvedValue('2.3000.102');
    state = await checkWebCompatibility(state, targets, runners, signal);
    seenAt = limited().checkedAt;
    expect(limited().rateLimit).toEqual({ seenAt, until: seenAt + 12 * HOUR, streak: 2 });
    age(13 * HOUR);
    state = await checkWebCompatibility(state, targets, runners, signal);
    seenAt = limited().checkedAt;
    expect(limited().rateLimit).toEqual({ seenAt, until: seenAt + 24 * HOUR, streak: 3 });
    // Still paused a day later is not checked; the first 429 after a day without one starts over at 6 hours.
    age(23 * HOUR);
    runners.viewport.mockClear();
    state = await checkWebCompatibility(state, targets, runners, signal);
    expect(runners.viewport.mock.calls.map(call => call[0])).toEqual([]);
    age(2 * HOUR);
    state = await checkWebCompatibility(state, targets, runners, signal);
    seenAt = limited().checkedAt;
    expect(limited().rateLimit).toEqual({ seenAt, until: seenAt + 6 * HOUR, streak: 1 });
  });

  it('pauses an account whose last failure, saved before the console counted 429s, shows one', async () => {
    const runners = checks();
    let state = await checkWebCompatibility(emptyReport(), [target('giz')], runners, signal, 'old-image');
    const account = state.accounts[0]!;
    account.checkedAt -= HOUR;
    account.issues.viewport = 'Web build 2.3000.100 · en_GB · attachment image decoding · editor missing, canvas missing · last page signals: ' +
      'console.error: Failed to load resource: the server responded with a status of 429 () ; console.warn: x';
    const seenAt = account.checkedAt;
    runners.viewport.mockClear();
    // A console deployment checks every account, but not this one.
    state = await checkWebCompatibility(state, [target('giz')], runners, signal, 'new-image');
    expect(runners.viewport).not.toHaveBeenCalled();
    expect(state.accounts[0]!.rateLimit).toEqual({ seenAt, until: seenAt + 6 * HOUR, streak: 1 });
    expect(state.accounts[0]!.issues.rateLimited).toContain(new Date(seenAt + 6 * HOUR).toISOString());
  });

  it('puts the last output of a suite that failed twice into its incident', async () => {
    const runners = checks();
    runners.suites.mockResolvedValue([{ name: 'authenticated Chromium viewer', output: 'Error: overlay did not appear within 15000 ms' }]);
    const state = await checkWebCompatibility(emptyReport(), [], runners, signal);
    expect(state.issues['suite:authenticated Chromium viewer']).toContain('failed twice');
    expect(state.issues['suite:authenticated Chromium viewer']).toContain('Last output:\nError: overlay did not appear within 15000 ms');
  });

  it('uses public builds without a linked session, retries failed suites and preserves outcomes if the feed is unavailable', async () => {
    const runners = checks();
    runners.suites.mockResolvedValue(['compact layout']);
    let state = await checkWebCompatibility(emptyReport(), [], runners, signal);
    expect(state.testedBuilds).toEqual([]);
    expect(state.issues['suite:compact layout']).toContain('compact layout');
    expect(state.issues.target).toBeTruthy();
    expect(runners.viewport).not.toHaveBeenCalled();
    expect(runners.probes).not.toHaveBeenCalled();
    runners.published.mockRejectedValueOnce(new Error('unavailable'));
    state = await checkWebCompatibility(state, [], runners, signal);
    expect(state.issues['suite:compact layout']).toContain('compact layout');
    runners.suites.mockResolvedValue([]);
    state = await checkWebCompatibility(state, [], runners, signal);
    expect(state.testedBuilds).toEqual([firstBuild]);
    expect(Object.keys(state.issues)).toEqual(['target']);
  });

  it('isolates account failures and shares one suite run across their builds', async () => {
    const runners = checks();
    runners.probes.mockResolvedValueOnce(health()).mockRejectedValueOnce(new Error('runtime stopped'));
    runners.viewport.mockResolvedValueOnce({ build: secondBuild, status: 'failed', detail: 'composer' });
    const wanted = [target('one'), target('two')];
    let state = await checkWebCompatibility(emptyReport(), wanted, runners, signal);
    expect(runners.suites).toHaveBeenCalledOnce();
    expect(compatibilityIncidents(state).map(entry => entry.id)).toEqual([
      'whatsapp-web-compatibility:one:viewport', 'whatsapp-web-compatibility:two:probeSession'
    ]);
    const onlySecond = [target('two')];
    state = await checkWebCompatibility(state, onlySecond, runners, signal);
    expect(state.accounts.map(account => account.sessionId)).toEqual(['two']);
    expect(state.accounts[0]!.issues.probeSession).toBeTruthy();
    expect(runners.viewport).toHaveBeenCalledTimes(2);
    makeLiveChecksDue(state);
    state = await checkWebCompatibility(state, onlySecond, runners, signal);
    expect(compatibilityIncidents(state)).toEqual([]);
    expect(runners.suites).toHaveBeenCalledOnce();
  });

  it('reads the build after Web initializes and distinguishes a syncing viewer from a broken layout', async () => {
    const install = vi.spyOn(WhatsAppWebCompactAdapter, 'install').mockImplementation(async (_page, update) => {
      update({ state: 'ready', chatOpen: false, navAvailable: true });
      return { close() {} } as WhatsAppWebCompactAdapter;
    });
    let initialized = false;
    const page = { setDefaultTimeout() {}, setUserAgent: vi.fn(), setViewport: vi.fn(), goto: vi.fn(), mouse: { move: vi.fn() },
      waitForFunction: vi.fn(async () => { initialized = true; }),
      evaluate: vi.fn(async (fn: Function) => fn.toString().includes('Debug.VERSION') ? (initialized ? firstBuild : null) : 'sync')
    };
    const browser = { pages: async () => [page], userAgent: async () => 'Chrome' } as unknown as Browser;
    try {
      const input = { browser, phone: '10000000000', matchesAccount: async () => true, signal };
      expect(await checkLinkedViewport(input)).toMatchObject({ status: 'passed', build: firstBuild });
      page.goto.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Navigation timeout of 30000 ms exceeded'));
      const timeout = await checkLinkedViewport(input);
      expect(timeout).toMatchObject({ status: 'unavailable', detail: expect.stringContaining('timed out loading') });
      const runners = checks();
      runners.viewport.mockResolvedValueOnce(timeout);
      const state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
      expect(state.accounts[0]?.issues).toEqual({ viewportSession: timeout.detail });
      makeLiveChecksDue(state);
      const recovered = await checkWebCompatibility(state, [target('test')], runners, signal);
      expect(recovered.accounts[0]?.issues).toEqual({});
      page.waitForFunction.mockRejectedValueOnce(new Error('waiting for chats'));
      expect(await checkLinkedViewport(input)).toMatchObject({ status: 'unavailable', detail: expect.stringContaining('syncing') });
    } finally { install.mockRestore(); }
  });

  it('checks a newly selected test account without reopening accounts that are current', async () => {
    const runners = checks();
    const state = await checkWebCompatibility(emptyReport(), [target('one')], runners, signal);
    runners.probes.mockResolvedValue({ ...health(), probes: health().probes.filter(p => p.id !== 'chat.list.read') });
    const updated = await checkWebCompatibility(state, [target('one'), target('two')], runners, signal);
    expect(updated.accounts[0]).toEqual(state.accounts[0]);
    expect(updated.accounts[1]!.issues['probe:chat.list.read']).toBeUndefined();
    expect(runners.viewport.mock.calls.map(([sessionId]) => sessionId)).toEqual(['one', 'two']);
  });
});

describe('the console image the monitor checks', () => {
  it('is a console release image when the console runs one, else the release image', () => {
    expect(runningConsoleImage({ WABP_OPERATOR_CONSOLE_IMAGE: 'registry/wabp@sha256:a' })).toBe('registry/wabp@sha256:a');
    expect(runningConsoleImage({ WABP_OPERATOR_CONSOLE_IMAGE: 'registry/wabp@sha256:a', WABP_CONSOLE_RELEASE_IMAGE: 'registry/wabp@sha256:b' }))
      .toBe('registry/wabp@sha256:b');
    expect(runningConsoleImage({ WABP_OPERATOR_CONSOLE_IMAGE: 'registry/wabp@sha256:a', WABP_CONSOLE_RELEASE_IMAGE: ' ' })).toBe('registry/wabp@sha256:a');
    expect(runningConsoleImage({})).toBe('local');
  });
});

describe('installed version and compatibility status', () => {
  const installed = { coreApiVersion: '0.3.53', revision: 'abc', consoleRevision: null, consoleImage: null };
  const now = Date.parse('2026-12-02T12:00:00Z');
  const account = { sessionId: 'session-1', label: 'Test bot', expectedProbes: [], viewportBuild: firstBuild, probesBuild: firstBuild,
    viewportLanguages: [], checkedAt: now, issues: {} as Record<string, string> };

  it('is unknown without a recent completed check', () => {
    expect(compatibilityStatus(null, installed, now)).toMatchObject({ installed, status: 'unknown', checkedAt: null, accounts: [] });
    expect(compatibilityStatus({ ...emptyReport(), checkedAt: now - 4 * HOUR }, installed, now).status).toBe('unknown');
  });

  it('separates unavailable capabilities from other issues and omits session IDs', () => {
    const report = { ...emptyReport(), checkedAt: now, published: firstBuild, accounts: [account] };
    expect(compatibilityStatus(report, installed, now).status).toBe('compatible');
    const limited = compatibilityStatus({ ...report, accounts: [{ ...account, issues: { 'probe:poll.votes.read': 'x', viewport: 'y' } }] }, installed, now);
    expect(limited).toMatchObject({ status: 'limited', publishedWebBuild: firstBuild,
      accounts: [{ label: 'Test bot', webBuild: firstBuild, unavailableCapabilities: ['poll.votes.read'], issues: ['viewport'] }] });
    expect(JSON.stringify(limited)).not.toContain('session-1');
  });
});
