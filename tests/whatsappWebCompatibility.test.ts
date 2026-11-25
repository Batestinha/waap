import { describe, expect, it, vi } from 'vitest';
import { checkWebCompatibility } from '../src/platform/webCompatibility/monitor';
import { compatibilityIncidents, emptyReport } from '../src/platform/webCompatibility/report';
import { checkLinkedViewport, type ViewportResult } from '../src/platform/webCompatibility/viewport';
import { WhatsAppWebCompactAdapter } from '../src/platform/operatorConsole/whatsappWebCompact';
import type { Browser } from 'puppeteer';
import { getPrivateProbeHealthReport } from '../src/platform/transport/privateProbes';

const signal = new AbortController().signal;
const target = (sessionId: string) => ({ sessionId, label: sessionId });
const firstBuild = '2.3000.100';
const secondBuild = '2.3000.101';
function health(build = firstBuild, includeMetadata = true) {
  return { sessionReadyState: 'ready', whatsappWebBuild: build, probes: [
    { id: 'session.webVersion.read', status: 'available' }, { id: 'chat.list.read', status: 'available' },
    { id: 'community.create', status: 'unsupported' },
    ...(includeMetadata ? [{ id: 'metadata.chatModel.read', status: 'available' }] : [])
  ] };
}
function checks() {
  return { published: vi.fn(async () => firstBuild), suites: vi.fn(async (): Promise<string[]> => []),
    probes: vi.fn(async (): Promise<unknown> => health()),
    viewport: vi.fn(async (): Promise<ViewportResult> => ({ build: firstBuild, status: 'passed', detail: '' })) };
}

describe('WABP WhatsApp Web compatibility checks', () => {
  it('runs both suites on first sight and on a new linked build, and rechecks live behavior on the same build', async () => {
    const runners = checks();
    let state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    expect(state.issues).toEqual({});
    expect(runners.suites).toHaveBeenCalledOnce();
    runners.suites.mockClear();
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.suites).not.toHaveBeenCalled();
    expect(runners.viewport).toHaveBeenCalledTimes(2);
    runners.probes.mockResolvedValue(health(secondBuild, false));
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.suites).toHaveBeenCalledOnce();
    expect(state.accounts[0]!.issues['probe:metadata.chatModel.read']).toContain('metadata.chatModel.read (missing)');
    expect(state.accounts[0]!.issues['probe:metadata.chatModel.read']).toContain(secondBuild);
    expect(state.accounts[0]!.issues['probe:community.create']).toBeUndefined();
  });

  it('checks probes in the linked viewer when the runtime explicitly reports an idle provider', async () => {
    const runners = checks();
    const sample = await getPrivateProbeHealthReport({ sessionReadyState: 'ready' });
    sample.whatsappWebBuild = secondBuild;
    for (const probe of sample.probes) probe.status = 'available';
    runners.probes.mockResolvedValue({ sessionReadyState: 'not-started', probes: [] });
    runners.viewport.mockResolvedValue({ build: secondBuild, status: 'unavailable', detail: 'Viewer is syncing', probeReport: sample });
    const state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    expect(runners.viewport).toHaveBeenCalledWith('test', signal, true);
    expect(state.accounts[0]).toMatchObject({ probesBuild: secondBuild, probeSource: 'viewer', issues: { viewportSession: 'Viewer is syncing' } });
    expect(state.accounts[0]!.issues.probeSession).toBeUndefined();
    expect(state.accounts[0]!.expectedProbes).toHaveLength(sample.probes.length);

    runners.probes.mockRejectedValue(new Error('Runtime unreachable'));
    const down = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(runners.viewport).toHaveBeenLastCalledWith('test', signal, false);
    expect(down.accounts[0]!.issues.probeSession).toBeTruthy();
  });

  it('retains confirmed regressions through an unreachable session and resolves them on a verified recovery', async () => {
    const runners = checks();
    let state = await checkWebCompatibility(emptyReport(), [target('test')], runners, signal);
    runners.probes.mockResolvedValue(health(firstBuild, false));
    runners.viewport.mockResolvedValue({ build: firstBuild, status: 'failed', detail: 'phone composer' });
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    const ids = compatibilityIncidents(state).map(entry => entry.id);
    expect(ids).toContain('whatsapp-web-compatibility:test:viewport');
    expect(ids).toContain('whatsapp-web-compatibility:test:probe:metadata.chatModel.read');
    runners.probes.mockResolvedValue({ sessionReadyState: 'not-started', probes: [] });
    runners.viewport.mockResolvedValue({ build: null, status: 'busy', detail: 'Test viewer is in use' });
    state = await checkWebCompatibility(state, [target('test')], runners, signal);
    expect(state.accounts[0]!.issues).toMatchObject({ viewport: expect.stringContaining('phone composer'),
      'probe:metadata.chatModel.read': expect.stringContaining('missing'), probeSession: expect.any(String), viewportSession: expect.any(String) });
    state = await checkWebCompatibility(state, [target('test')], checks(), signal);
    expect(compatibilityIncidents(state)).toEqual([]);
    expect(compatibilityIncidents(state, state.checkedAt + 4 * 3600_000)[0]?.id).toBe('whatsapp-web-compatibility:worker');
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
    expect(compatibilityIncidents(state)).toEqual([]);
    expect(runners.suites).toHaveBeenCalledOnce();
  });

  it('reads the build after Web initializes and distinguishes a syncing viewer from a broken layout', async () => {
    const install = vi.spyOn(WhatsAppWebCompactAdapter, 'install').mockImplementation(async (_page, update) => {
      update({ state: 'ready', chatOpen: false, navAvailable: true });
      return { close() {} } as WhatsAppWebCompactAdapter;
    });
    let initialized = false;
    const page = { setDefaultTimeout() {}, setUserAgent: vi.fn(), setViewport: vi.fn(), goto: vi.fn(),
      waitForFunction: vi.fn(async () => { initialized = true; }),
      evaluate: vi.fn(async (_fn: unknown, request?: unknown) => request ? { ok: true, value: initialized ? firstBuild : null } : 'sync')
    };
    const browser = { pages: async () => [page], userAgent: async () => 'Chrome' } as unknown as Browser;
    try {
      const input = { browser, phone: '10000000000', matchesAccount: async () => true, signal };
      expect(await checkLinkedViewport(input)).toMatchObject({ status: 'passed', build: firstBuild });
      page.waitForFunction.mockRejectedValueOnce(new Error('waiting for chats'));
      expect(await checkLinkedViewport(input)).toMatchObject({ status: 'unavailable', detail: expect.stringContaining('syncing') });
    } finally { install.mockRestore(); }
  });

  it('clears the old account baseline when the operator selects a different test account', async () => {
    const runners = checks();
    const state = await checkWebCompatibility(emptyReport(), [target('one')], runners, signal);
    runners.probes.mockResolvedValue({ ...health(), probes: health().probes.filter(p => p.id !== 'chat.list.read') });
    expect((await checkWebCompatibility(state, [target('two')], runners, signal)).accounts[0]!.issues['probe:chat.list.read']).toBeUndefined();
  });
});
