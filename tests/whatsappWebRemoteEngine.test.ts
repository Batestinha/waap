import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { encodeMessage, MessageReader } from '../packages/web-viewer-protocol/src';
import { StaleControlError, type EngineHost } from '../src/platform/operatorConsole/whatsappWebEngine';
import { checkLinkedProfile } from '../src/platform/operatorConsole/whatsappWebEngineLaunch';
import { RemoteWhatsAppWebEngine } from '../src/platform/operatorConsole/whatsappWebRemoteEngine';
import { runtimeRequest } from '../src/platform/operatorConsole/whatsappWebRuntime';
import { PRIVATE_PROBE_CODE_HASH } from '../src/platform/transport/privateProbes/codeHash';
import { builtInPrivateProbeRunner } from '../src/platform/transport/privateProbes';

vi.mock('../src/platform/operatorConsole/whatsappWebRuntime', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform/operatorConsole/whatsappWebRuntime')>(), runtimeRequest: vi.fn()
}));
const roots: string[] = [];
afterEach(() => { vi.clearAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A sidecar double: answers each command with `answer`, and can end the channel. */
async function sidecar(answer: (command: string, params: any) => unknown) {
  const files = mkdtempSync(path.join(tmpdir(), 'wabp-remote-engine-'));
  roots.push(files);
  const endpoint = path.join(files, 'engine.sock');
  let peer!: net.Socket;
  const server = net.createServer(socket => {
    peer = socket;
    socket.setEncoding('utf8');
    const reader = new MessageReader((message: any) => {
      try { socket.write(encodeMessage({ id: message.id, result: answer(message.command, message.params) })); }
      catch (error: any) { socket.write(encodeMessage({ id: message.id, error: { message: error.message, ...(error.stale ? { code: 'stale' } : {}) } })); }
    });
    socket.on('data', (chunk: string) => reader.push(chunk));
  });
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  vi.mocked(runtimeRequest).mockImplementation(async (method: string) => method === 'POST'
    ? { id: '6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e6f', endpoint, files, media: true, protocol: 2 } : {});
  const host = { frame: vi.fn(), failed: vi.fn(), error: vi.fn(), changed: vi.fn(), surfaceChanged: vi.fn(), clipboard: vi.fn(), link: vi.fn(),
    location: vi.fn(), notification: vi.fn(), displayReset: vi.fn(async () => undefined), controllerViewerId: () => 'desktop' } satisfies EngineHost;
  const engine = await RemoteWhatsAppWebEngine.launch({ profile: '/profiles/a/operator-console-browser', media: true, host });
  return { engine, host, files, server, peer: () => peer, event: (name: string, data: unknown) => peer.write(encodeMessage({ event: name, data })) };
}

it('sends the core decisions and maps answers back, including stale control and screenshots', async () => {
  const seen: [string, any][] = [];
  const { engine, server } = await sidecar((command, params) => {
    seen.push([command, params]);
    if (command === 'action' && params.action.action === 'paste') throw Object.assign(new Error('This WhatsApp viewer action is unavailable.'), { stale: true });
    if (command === 'action') return { png: Buffer.from([137, 80, 78, 71]).toString('base64') };
    if (command === 'control') return { released: true };
    return {};
  });
  expect(vi.mocked(runtimeRequest).mock.calls[0]).toEqual(['POST', '/browsers', { profile: '/profiles/a/operator-console-browser', media: true, protocol: 2 }]);
  await engine.control(4);
  await expect(engine.action(4, 'desktop', { action: 'paste', text: 'x', html: '' })).rejects.toBeInstanceOf(StaleControlError);
  await expect(engine.action(4, 'desktop', { action: 'screenshot' })).resolves.toEqual(Buffer.from([137, 80, 78, 71]));
  expect(seen[0]).toEqual(['control', { epoch: 4, controller: 'desktop' }]);
  await engine.close();
  server.close();
});

it('reports a channel that ends unexpectedly once, but not one it closed itself', async () => {
  const first = await sidecar(() => ({}));
  first.event('state', { url: 'https://web.whatsapp.com/', layout: { compactLayout: 'active', chatOpen: true, backAvailable: true, navAvailable: false }, files: null });
  await vi.waitFor(() => expect(first.host.changed).toHaveBeenCalled());
  expect(first.engine.onWhatsAppWeb()).toBe(true);
  expect(first.engine.layout(true).compactLayout).toBe('active');
  expect(first.engine.layout(false).compactLayout).toBe('desktop');
  first.peer().destroy();
  await vi.waitFor(() => expect(first.host.failed).toHaveBeenCalledTimes(1));
  expect(first.engine.isOpen).toBe(false);
  first.server.close();

  const second = await sidecar(command => { if (command === 'close') setImmediate(() => second.peer().destroy()); return {}; });
  await second.engine.close();
  expect(second.host.failed).not.toHaveBeenCalled();
  expect(vi.mocked(runtimeRequest)).toHaveBeenCalledWith('DELETE', '/browsers/6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e6f');
  second.server.close();
});

it('streams a download only from inside the shared directory', async () => {
  let reply: unknown = {};
  const { engine, files, server } = await sidecar(command => command === 'download' ? reply : {});
  mkdirSync(path.join(files, 'wabp-web-files-abc123', 'downloads'), { recursive: true });
  const id = '0b8f7c6e-1d2a-4e3f-8a9b-0c1d2e3f4a5b';
  writeFileSync(path.join(files, 'wabp-web-files-abc123', 'downloads', id), 'bytes');
  reply = { name: 'report.pdf', path: `wabp-web-files-abc123/downloads/${id}` };
  const file = await engine.downloadFile('desktop', id);
  expect(file.name).toBe('report.pdf');
  file.body.destroy();
  reply = { name: 'passwd', path: '../../etc/passwd' };
  await expect(engine.downloadFile('desktop', id)).rejects.toThrow();
  await engine.close();
  server.close();
});

it('runs the live check in the viewer, lets the core decide the account, and keeps the evidence', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'wabp-remote-home-'));
  const files = mkdtempSync(path.join(tmpdir(), 'wabp-remote-engine-'));
  roots.push(home, files);
  const endpoint = path.join(files, 'engine.sock');
  const seen: [string, any][] = [];
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    let check = 0;
    const reader = new MessageReader((message: any) => {
      seen.push([message.command, message.params]);
      if (message.command === 'check') {
        check = message.id;
        mkdirSync(path.join(files, 'evidence'));
        writeFileSync(path.join(files, 'evidence', 'stage-2026-12-03T22-00-00-000Z.json'), '{}');
        socket.write(encodeMessage({ event: 'accountQuery', data: { query: 1, wid: '351000000001@c.us' } }));
        return;
      }
      socket.write(encodeMessage({ id: message.id, result: {} }));
      if (message.command === 'accountAnswer') socket.write(encodeMessage({ id: check, result: {
        status: 'passed', build: '2.3000.1', detail: '', languages: ['en_GB'], probeReport: { probes: [] }, probeCode: 'f'.repeat(64) } }));
    });
    socket.on('data', (chunk: string) => reader.push(chunk));
  });
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  vi.mocked(runtimeRequest).mockImplementation(async (method: string) => method === 'POST'
    ? { id: '6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e6f', endpoint, files, media: false, protocol: 2 } : {});
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const result = await RemoteWhatsAppWebEngine.check({ profile: '/profiles/a/operator-console-browser', phone: '351000000001',
      signal: new AbortController().signal, checkIdleProbes: true, matchesAccount: async wid => wid === '351000000001@c.us' });
    expect(result).toEqual({ status: 'passed', build: '2.3000.1', detail: '', languages: ['en_GB'], probeReport: { probes: [] }, probeCode: 'f'.repeat(64) });
  } finally {
    process.env.HOME = previousHome;
    server.close();
  }
  expect(vi.mocked(runtimeRequest).mock.calls[0]).toEqual(['POST', '/browsers', { profile: '/profiles/a/operator-console-browser', media: false, protocol: 2, check: true }]);
  expect(seen).toEqual([['check', { phone: '351000000001', checkIdleProbes: true, groupName: null }], ['accountAnswer', { query: 1, matches: true }], ['close', {}]]);
  expect(readdirSync(path.join(home, 'compat-evidence'))).toEqual(['stage-2026-12-03T22-00-00-000Z.json']);
});

it('counts the viewer\'s probe results only when it runs the console\'s probe code', async () => {
  process.env.WABP_WEB_RUNTIME_SOCKET = '/run/wabp-web/control.sock';
  vi.mocked(runtimeRequest).mockImplementation(async () => ({ protocol: 1, protocols: [1, 2], revision: 'viewer-1', chromium: '156.0.8078.114' }));
  const check = vi.spyOn(RemoteWhatsAppWebEngine, 'check');
  const found = { status: 'passed', build: '2.3000.1', detail: '', languages: ['en_GB'], probeReport: { probes: [] } } as const;
  const options = { profile: '/profiles/a/operator-console-browser', phone: '351000000001', signal: new AbortController().signal,
    checkIdleProbes: true, matchesAccount: async () => true };
  try {
    check.mockResolvedValueOnce({ ...found, languages: ['en_GB'], probeCode: PRIVATE_PROBE_CODE_HASH });
    expect(await checkLinkedProfile(options)).toEqual({ status: 'passed', build: '2.3000.1', detail: '', languages: ['en_GB'], probeReport: { probes: [] } });
    check.mockResolvedValueOnce({ ...found, languages: ['en_GB'], probeCode: '0'.repeat(64) });
    const other = await checkLinkedProfile(options);
    expect(other.probeReport).toBeUndefined();
    expect(other.probeNote).toMatch(/other private-probe code/);
    check.mockRejectedValueOnce(new Error('Browser profile is in use'));
    expect(await checkLinkedProfile(options)).toMatchObject({ status: 'unavailable', build: null });
  } finally {
    delete process.env.WABP_WEB_RUNTIME_SOCKET;
    check.mockRestore();
  }
});

it('sends its private-probe code to a viewer that takes it, and counts results only for that code', async () => {
  process.env.WABP_WEB_RUNTIME_SOCKET = '/run/wabp-web/control.sock';
  vi.mocked(runtimeRequest).mockImplementation(async () => ({
    protocol: 1, protocols: [1, 2], features: ['probe-runner'], revision: 'viewer-2', chromium: '156.0.8078.114' }));
  const check = vi.spyOn(RemoteWhatsAppWebEngine, 'check');
  const runner = builtInPrivateProbeRunner();
  const found = { status: 'passed', build: '2.3000.1', detail: '', probeReport: { probes: [] } } as const;
  const options = { profile: '/profiles/a/operator-console-browser', phone: '351000000001', signal: new AbortController().signal,
    checkIdleProbes: true, matchesAccount: async () => true };
  try {
    check.mockResolvedValueOnce({ ...found, probeCode: runner.sha256 });
    expect((await checkLinkedProfile(options)).probeReport).toEqual({ probes: [] });
    expect(check.mock.calls[0]![0].probes).toEqual(runner);
    // This viewer took the code, so a report about the code it was built with does not count.
    check.mockResolvedValueOnce({ ...found, probeCode: PRIVATE_PROBE_CODE_HASH });
    expect((await checkLinkedProfile(options)).probeNote).toMatch(/other private-probe code/);
  } finally {
    delete process.env.WABP_WEB_RUNTIME_SOCKET;
    check.mockRestore();
  }
});

/** A viewer double for `link`: hands out a link code, then answers `linked` at once, as the page logs in before the device is done. */
async function linkingSidecar(seen: string[]) {
  const files = mkdtempSync(path.join(tmpdir(), 'wabp-remote-engine-'));
  roots.push(files);
  const endpoint = path.join(files, 'engine.sock');
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    const reader = new MessageReader((message: any) => {
      seen.push(message.command);
      if (message.command === 'link') {
        socket.write(encodeMessage({ event: 'linkCode', data: { code: 'ABCD1234' } }));
        socket.write(encodeMessage({ id: message.id, result: { status: 'linked', detail: 'The workspace is linked to the account.' } }));
        return;
      }
      socket.write(encodeMessage({ id: message.id, result: {} }));
    });
    socket.on('data', (chunk: string) => reader.push(chunk));
  });
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  vi.mocked(runtimeRequest).mockImplementation(async (method: string) => method === 'POST'
    ? { id: '6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e6f', endpoint, files, media: false, protocol: 2 } : {});
  return server;
}

it('keeps a linked browser open until the primary device reports its side of the link', async () => {
  const seen: string[] = [];
  const server = await linkingSidecar(seen);
  let finish!: () => void;
  const options = { profile: '/profiles/a/operator-console-browser', phone: '351000000001', signal: new AbortController().signal,
    matchesAccount: async () => true, enterCode: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })) };
  try {
    const linking = RemoteWhatsAppWebEngine.link(options);
    await vi.waitFor(() => expect(options.enterCode).toHaveBeenCalledWith('ABCD1234'));
    await new Promise(resolve => setTimeout(resolve, 50));
    // Business keeps "Logging in…" until this device has synced: the browser must still be open.
    expect(seen).not.toContain('close');
    finish();
    await expect(linking).resolves.toEqual({ status: 'linked', detail: 'The workspace is linked to the account.' });
    await vi.waitFor(() => expect(seen).toContain('close'));
  } finally {
    server.close();
  }
});

it('reports a link the primary device refused after the page logged in as failed', async () => {
  const seen: string[] = [];
  const server = await linkingSidecar(seen);
  const options = { profile: '/profiles/a/operator-console-browser', phone: '351000000001', signal: new AbortController().signal,
    matchesAccount: async () => true, enterCode: vi.fn(async () => { throw new Error("blocked: WhatsApp did not link the device: Couldn't link device"); }) };
  try {
    const result = await RemoteWhatsAppWebEngine.link(options);
    expect(result.status).toBe('failed');
    expect(result.detail).toMatch(/Couldn't link device/);
  } finally {
    server.close();
  }
});
