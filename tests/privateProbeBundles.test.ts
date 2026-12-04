import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandSchemas, helloSchema, PROBE_RUNNER_FEATURE } from '../packages/web-viewer-protocol/src';
import { installPrivateProbeBundles, PRIVATE_PROBE_BUNDLE_REFRESH_MS } from '../src/platform/transport/privateProbeBundles';
import {
  activePrivateProbeRunner, builtInPrivateProbeRunner, executePrivateProbe, PRIVATE_PROBES, usePrivateProbeRunner
} from '../src/platform/transport/privateProbes';
import {
  acceptPrivateProbeBundle, PRIVATE_PROBE_BUNDLE_KEY, PRIVATE_PROBE_BUNDLE_SCHEMA, PRIVATE_PROBE_INTERFACE, privateProbeRunner,
  receivedPrivateProbeRunner, sha256Hex
} from '../src/platform/transport/privateProbes/runner';

const ids = PRIVATE_PROBES.map(probe => probe.id);
const SOURCE = 'async function runPrivateProbeInPage(request) { return { ok: true, value: "repaired " + request.probeId }; }';

function bundle(changes: Record<string, unknown> = {}) {
  return {
    schemaVersion: PRIVATE_PROBE_BUNDLE_SCHEMA, interface: PRIVATE_PROBE_INTERFACE, revision: 'a'.repeat(40),
    replaces: builtInPrivateProbeRunner().sha256, probes: ids, sha256: sha256Hex(SOURCE), source: SOURCE, ...changes
  };
}

afterEach(() => { usePrivateProbeRunner(undefined); vi.restoreAllMocks(); });

describe('private-probe bundles', () => {
  it('replace the built-in page code only when they fit this build exactly', () => {
    const builtIn = builtInPrivateProbeRunner();
    expect(acceptPrivateProbeBundle(bundle(), builtIn, ids)).toEqual({ runner: { source: SOURCE, sha256: sha256Hex(SOURCE), revision: 'a'.repeat(40) } });
    const rejected = (value: unknown) => 'rejected' in acceptPrivateProbeBundle(value, builtIn, ids);
    expect(rejected(bundle({ interface: PRIVATE_PROBE_INTERFACE + 1 }))).toBe(true);
    expect(rejected(bundle({ sha256: '0'.repeat(64) }))).toBe(true);
    // Qualified against other built-in code: a core release that changed the probes sets the bundle aside.
    expect(rejected(bundle({ replaces: '1'.repeat(64) }))).toBe(true);
    expect(rejected(bundle({ probes: ids.slice(1) }))).toBe(true);
    const other = 'function somethingElse() { return 1; }';
    expect(rejected(bundle({ source: other, sha256: sha256Hex(other) }))).toBe(true);
    expect(rejected(bundle({ schemaVersion: 'wabp.private-probe-bundle.v0' }))).toBe(true);
    expect(rejected(null)).toBe(true);
    // A bundle may carry probes this build does not know yet.
    expect(rejected(bundle({ probes: [...ids, 'future.probe'] }))).toBe(false);
  });

  it('accept the built-in page code itself as a bundle', () => {
    const builtIn = builtInPrivateProbeRunner();
    const same = bundle({ source: builtIn.source, sha256: builtIn.sha256 });
    expect(acceptPrivateProbeBundle(same, builtIn, ids)).toMatchObject({ runner: { sha256: builtIn.sha256 } });
  });

  it('run the active runner in the page, and the built-in code when the source fails', async () => {
    const evaluate = vi.fn(async (_bootstrap: unknown, _source: string, request: { probeId: string }) => ({ ok: true, value: request.probeId }));
    const page = { evaluate } as never;
    await executePrivateProbe(page, 'group.historyBundle.check');
    expect(evaluate.mock.calls[0]![1]).toBe(builtInPrivateProbeRunner().source);
    const released = privateProbeRunner(SOURCE, 'b'.repeat(40));
    usePrivateProbeRunner(async () => released);
    await executePrivateProbe(page, 'group.historyBundle.check');
    expect(evaluate.mock.calls[1]![1]).toBe(SOURCE);
    usePrivateProbeRunner(async () => { throw new Error('database down'); });
    expect(await activePrivateProbeRunner()).toEqual(builtInPrivateProbeRunner());
  });

  it('are read at most once a minute, and a database error keeps the code in use', async () => {
    let now = 1_000_000;
    const findUnique = vi.fn(async () => ({ valueJson: bundle() as unknown }));
    const log = { warn: vi.fn(), info: vi.fn() };
    installPrivateProbeBundles({ botSetting: { findUnique } } as never, { now: () => now, log: log as never });
    expect((await activePrivateProbeRunner()).sha256).toBe(sha256Hex(SOURCE));
    expect(findUnique).toHaveBeenCalledWith({ where: { key: PRIVATE_PROBE_BUNDLE_KEY }, select: { valueJson: true } });
    now += PRIVATE_PROBE_BUNDLE_REFRESH_MS - 1;
    await activePrivateProbeRunner();
    expect(findUnique).toHaveBeenCalledTimes(1);
    now += 1;
    findUnique.mockRejectedValueOnce(new Error('connection reset'));
    expect((await activePrivateProbeRunner()).sha256).toBe(sha256Hex(SOURCE));
    // The row is gone (a rollback to the built-in code): the next read follows.
    findUnique.mockResolvedValueOnce(null as never);
    expect(await activePrivateProbeRunner()).toEqual(builtInPrivateProbeRunner());
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('that do not fit are logged once and the built-in code runs', async () => {
    let now = 0;
    const findUnique = vi.fn(async () => ({ valueJson: bundle({ replaces: '2'.repeat(64) }) as unknown }));
    const log = { warn: vi.fn(), info: vi.fn() };
    installPrivateProbeBundles({ botSetting: { findUnique } } as never, { now: () => now, log: log as never });
    expect(await activePrivateProbeRunner()).toEqual(builtInPrivateProbeRunner());
    now += PRIVATE_PROBE_BUNDLE_REFRESH_MS;
    expect(await activePrivateProbeRunner()).toEqual(builtInPrivateProbeRunner());
    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![1]).toMatch(/other built-in probe code/);
  });
});

describe('the probe runner over the viewer protocol', () => {
  it('travels with a check and names its source', () => {
    const runner = privateProbeRunner(SOURCE, 'c'.repeat(40));
    const params = { phone: '351000000001', checkIdleProbes: true, groupName: null, probes: runner };
    expect(commandSchemas.check.parse(params).probes).toEqual(runner);
    expect(commandSchemas.check.parse({ ...params, probes: undefined }).probes).toBeUndefined();
    expect(() => commandSchemas.check.parse({ ...params, probes: { ...runner, extra: 1 } })).toThrow();
    expect(receivedPrivateProbeRunner(runner)).toEqual(runner);
    expect(() => receivedPrivateProbeRunner({ ...runner, sha256: '0'.repeat(64) })).toThrow(/does not match/);
  });

  it('is offered by the viewer in /hello', () => {
    const hello = helloSchema.parse({ protocol: 1, protocols: [1, 2], features: [PROBE_RUNNER_FEATURE], revision: 'v', chromium: '156.0.8078.114' });
    expect(hello.features).toEqual(['probe-runner']);
    expect(helloSchema.parse({ protocol: 1, revision: 'v', chromium: '156.0.8078.114' }).features).toBeUndefined();
  });
});
