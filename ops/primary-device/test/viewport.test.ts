/**
 * The viewport relay: a fake host bridge on a Unix socket, the real service lock, the HTTP routes.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { VIEWPORT_MESSAGE, ViewportStreamReader } from '../../../packages/primary-device-protocol/src';
import { Inventory } from '../../../packages/primary-device/src/inventory';
import { createPrimaryDeviceServer, listen } from '../../../packages/primary-device/src/server';
import { PrimaryDeviceService } from '../../../packages/primary-device/src/service';
import { displayAtDensity, keyRecord, touchRecord, typedKeys, Viewport, ViewportBridge } from '../../../packages/primary-device/src/viewport';

const NUMBER = '491511234567';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, ms = 3_000, detail: () => string = () => ''): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} ${detail()}`);
    await sleep(10);
  }
}

/** The host bridge as the sidecar sees it: hello, frames while watched, input records collected. */
class FakeBridge {
  readonly messages: Array<{ type: string; payload: Buffer }> = [];
  /** Sizes asked for, in order; the output's size follows when resizable. */
  readonly resizes: string[] = [];
  watching = false;
  width = 720;
  height = 1600;
  private client: Socket | null = null;
  private readonly server = createServer((socket) => {
    this.client = socket;
    let buffer: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const length = buffer.readUInt32LE(0);
        const type = String.fromCharCode(buffer[4]!);
        const payload = buffer.subarray(5, 4 + length);
        buffer = buffer.subarray(4 + length);
        if (type === 'W') this.watching = true;
        if (type === 'X') this.watching = false;
        if (type === 'S') this.resized(payload.readUInt16LE(0), payload.readUInt16LE(2));
        this.messages.push({ type, payload });
      }
    });
    socket.on('error', () => undefined);
    this.send('H', Buffer.from(JSON.stringify({ protocol: 1, width: this.width, height: this.height, input: true, ...(this.resizable ? { resize: true } : {}) })));
  });

  constructor(readonly path: string, private readonly resizable = false) {}

  private resized(width: number, height: number): void {
    this.resizes.push(`${width}x${height}`);
    if (this.resizable) {
      this.width = width;
      this.height = height;
    }
    const answer = Buffer.alloc(8);
    answer.writeUInt16LE(this.width, 0);
    answer.writeUInt16LE(this.height, 2);
    answer.writeUInt32LE(this.resizable ? 0 : 1, 4);
    this.send('R', answer);
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(this.path, resolve));
  }

  send(type: string, payload: Buffer): void {
    const header = Buffer.alloc(5);
    header.writeUInt32LE(1 + payload.length, 0);
    header[4] = type.charCodeAt(0);
    this.client?.write(Buffer.concat([header, payload]));
  }

  frame(seq: number): void {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(seq, 0);
    head.writeUInt16LE(720, 4);
    head.writeUInt16LE(1600, 6);
    this.send('F', Buffer.concat([head, Buffer.from([0xff, 0xd8, 0xff, 0xd9])]));
  }

  inputs(): Buffer[] {
    return this.messages.filter((m) => m.type === 'I').map((m) => m.payload);
  }

  close(): void {
    this.client?.destroy();
    this.server.close();
  }
}

function call(socket: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: payload ? { 'content-type': 'application/json' } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function openStream(socket: string, id: string): Promise<{ res: IncomingMessage; messages: Array<{ type: number; payload: Buffer }> }> {
  return new Promise((resolve, reject) => {
    const messages: Array<{ type: number; payload: Buffer }> = [];
    const reader = new ViewportStreamReader((type, payload) => messages.push({ type, payload }));
    const req = request({ socketPath: socket, method: 'GET', path: `/viewport/sessions/${id}/stream` }, (res) => {
      res.on('data', (c: Buffer) => reader.push(c));
      resolve({ res, messages });
    });
    req.on('error', reject);
    req.end();
  });
}

function states(messages: Array<{ type: number; payload: Buffer }>): string[] {
  return messages.filter((m) => m.type === VIEWPORT_MESSAGE.session).map((m) => (JSON.parse(m.payload.toString('utf8')) as { state: string }).state);
}

test('viewport: text a US keyboard types goes as keys, other text is pasted', () => {
  assert.deepEqual(typedKeys('aB 1!'), [[30, false], [48, true], [57, false], [2, false], [2, true]]);
  assert.equal(typedKeys('olá'), null);
  assert.equal(typedKeys('😀'), null);
  assert.equal(typedKeys('x'.repeat(201)), null);
  const touch = touchRecord('down', 0.5, 0.25);
  assert.equal(touch.readUInt16LE(0), 1);
  assert.equal(touch.readUInt16LE(2), 12);
  assert.equal(touch[4], 0);
  assert.equal(touch.readFloatLE(8), 0.5);
  assert.equal(touch.readFloatLE(12), 0.25);
  const key = keyRecord(28, true);
  assert.deepEqual([key.readUInt16LE(0), key.readUInt16LE(2), key.readUInt32LE(4), key.readUInt32LE(8)], [3, 8, 28, 1]);
});

test('viewport: shows the proved account, relays frames, holds the device while controlled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-viewport-'));
  const bridge = new FakeBridge(join(dir, 'viewport.sock'));
  await bridge.listen();
  const presented: string[] = [];
  let linkedDevicesRan = 0;
  const journey = {
    present: async (_user: number, number: string) => { await sleep(20); presented.push(number); },
    linkedDevices: async () => { linkedDevicesRan++; await sleep(50); return []; }
  };
  const adb = { ensureConnected: async () => 'device' as const, shellOk: async () => '', shell: async () => ({ stdout: '' }) };
  const inventory = new Inventory(join(dir, 'inventory.json'), [0]);
  inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [{ name: 'Bot', digits: NUMBER }] });
  const service = new PrimaryDeviceService(adb as never, { forApp: () => journey } as never, inventory, 'test', join(dir, 'journal.log'));
  let viewport: Viewport | undefined;
  const relay = new ViewportBridge(bridge.path, Viewport.bridgeHandlers(() => viewport, () => undefined));
  viewport = new Viewport(relay, service, { width: 720, height: 1600 }, 0);
  relay.start();
  const server = createPrimaryDeviceServer(service, viewport);
  const socket = join(dir, 'pd.sock');
  await listen(server, socket);
  try {
    await until('the bridge hello', () => relay.connected);
    const status = await call(socket, 'GET', '/viewport');
    assert.deepEqual(status.json, { available: true, width: 720, height: 1600, input: true, resizable: false, session: null });

    assert.equal((await call(socket, 'POST', '/viewport/sessions', { number: '491519999999' })).status, 409, 'a number the device does not hold');
    const opened = await call(socket, 'POST', '/viewport/sessions', { number: NUMBER });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.state, 'shown');
    assert.equal(opened.json.slot, 'u0a1');
    assert.deepEqual(presented, [NUMBER]);
    const id = opened.json.id as string;

    // Input before control is refused; nothing reaches the bridge.
    assert.deepEqual((await call(socket, 'POST', `/viewport/sessions/${id}/input`, { events: [{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }] })).json, { accepted: false });
    assert.equal(bridge.inputs().length, 0);

    // A host whose Weston cannot resize keeps the display as it is.
    const fixed = await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 1280, height: 900, density: 160 });
    assert.equal(fixed.status, 409);
    assert.equal(fixed.json.error, 'fixed-size');
    assert.deepEqual(bridge.resizes, []);

    const stream = await openStream(socket, id);
    await until('watch', () => bridge.watching);
    bridge.frame(1);
    await until('a frame', () => stream.messages.some((m) => m.type === VIEWPORT_MESSAGE.frame));
    const frame = stream.messages.find((m) => m.type === VIEWPORT_MESSAGE.frame)!;
    assert.equal(frame.payload.readUInt32LE(0), 1);
    assert.equal(frame.payload.length, 12);

    // Control holds the device: a journey waits until control ends, frames stop while it runs.
    const control = await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true });
    assert.equal(control.json.control, true);
    assert.equal(service.deviceHolder(), 'viewport-control');
    const accepted = await call(socket, 'POST', `/viewport/sessions/${id}/input`, {
      events: [{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }, { kind: 'touch', action: 'up', x: 0.5, y: 0.5 }, { kind: 'text', text: 'hi' }, { kind: 'text', text: 'olá' }]
    });
    assert.deepEqual(accepted.json, { accepted: true });
    const records = bridge.inputs().map((r) => r.readUInt16LE(0));
    // down+frame, up+frame, h and i as key down/up, then the selection and Ctrl+V.
    assert.deepEqual(records, [1, 2, 1, 2, 3, 3, 3, 3, 4, 3, 3, 3, 3]);
    assert.equal(bridge.inputs()[8]!.subarray(4).toString('utf8'), 'olá');

    bridge.send('C', Buffer.from('copied', 'utf8'));
    await until('the clipboard', () => stream.messages.some((m) => m.type === VIEWPORT_MESSAGE.clipboard));

    // Keys that would leave WhatsApp are dropped.
    const inputsBefore = bridge.inputs().length;
    assert.deepEqual((await call(socket, 'POST', `/viewport/sessions/${id}/input`, { events: [{ kind: 'key', code: 172, pressed: true }, { kind: 'key', code: 125, pressed: true }] })).json, { accepted: true });
    assert.equal(bridge.inputs().length, inputsBefore);

    assert.equal((await call(socket, 'GET', '/hello')).json.holder, 'viewport-control');
    const released = await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: false });
    assert.equal(released.json.control, false);
    assert.equal(bridge.inputs().at(-1)!.readUInt16LE(0), 5, 'ending control lifts every touch and key');
    // Input happened under control, so the account is proved again.
    await until('shown again', () => states(stream.messages).at(-1) === 'shown' && presented.length === 2, 3_000,
      () => `states ${states(stream.messages).join(',')} presented ${presented.length} holder ${service.deviceHolder()}`);
    assert.deepEqual(presented, [NUMBER, NUMBER], 'one proof after control');

    // A journey takes the device from a person in control (user 12-06): control ends at once, the journey runs
    // without waiting for it, frames stop meanwhile, and the account is proved again after it.
    assert.equal((await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true })).json.control, true);
    const lifted = bridge.inputs().length;
    const started = Date.now();
    await service.linkedDevices(NUMBER);
    assert.equal(linkedDevicesRan, 1);
    assert.ok(Date.now() - started < 2_000, 'the journey did not wait for control to lapse');
    assert.equal(bridge.inputs().at(-1)!.readUInt16LE(0), 5, 'preemption lifts every touch and key');
    assert.ok(bridge.inputs().length > lifted);
    await until('shown after the journey', () => states(stream.messages).at(-1) === 'shown' && presented.length === 3, 3_000,
      () => `states ${states(stream.messages).join(',')} presented ${presented.length} holder ${service.deviceHolder()}`);
    assert.deepEqual(states(stream.messages).slice(-3), ['busy', 'showing', 'shown']);
    assert.equal((await call(socket, 'GET', '/viewport')).json.session.control, false);
    assert.equal((await call(socket, 'GET', '/hello')).json.holder, null);

    // Frames are not relayed while busy.
    const framesBefore = stream.messages.filter((m) => m.type === VIEWPORT_MESSAGE.frame).length;
    const busyRun = service.linkedDevices(NUMBER);
    await until('busy', () => states(stream.messages).at(-1) === 'busy');
    bridge.frame(2);
    await sleep(30);
    assert.equal(stream.messages.filter((m) => m.type === VIEWPORT_MESSAGE.frame).length, framesBefore);
    await busyRun;
    await until('shown after the second step', () => states(stream.messages).at(-1) === 'shown');

    // Closing the stream ends the session and stops watching.
    stream.res.destroy();
    await until('unwatch', () => !bridge.watching);
    assert.equal((await call(socket, 'GET', '/viewport')).json.session, null);
  } finally {
    relay.stop();
    server.closeAllConnections();
    server.close();
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('viewport: the size a viewer asks for goes on the device while shown, at the density Android has; device steps get the own size back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-viewport-size-'));
  const bridge = new FakeBridge(join(dir, 'viewport.sock'), true);
  await bridge.listen();
  const densities: string[] = [];
  /** The display each step ran at: size and density. */
  const seen: string[] = [];
  const display = () => `${bridge.width}x${bridge.height}@${densities.at(-1) ?? 'own'}`;
  const journey = {
    present: async () => { seen.push(`present ${display()}`); await sleep(10); },
    linkedDevices: async () => { seen.push(`journey ${display()}`); await sleep(30); return []; }
  };
  const adb = {
    ensureConnected: async () => 'device' as const,
    // Android's density is read and reset, never set: a density change racing a size change crashed Android.
    // An earlier sidecar left 320 over Android's own 180.
    shellOk: async (args: string[]) => {
      assert.deepEqual(args.slice(0, 2), ['wm', 'density']);
      if (args.length === 2) return `Physical density: 180\n${densities.length === 0 ? 'Override density: 320\n' : ''}`;
      assert.deepEqual(args.slice(2), ['reset'], 'no density is ever set');
      densities.push('own');
      return '';
    }
  };
  const inventory = new Inventory(join(dir, 'inventory.json'), [0]);
  inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [{ name: 'Bot', digits: NUMBER }] });
  const service = new PrimaryDeviceService(adb as never, { forApp: () => journey } as never, inventory, 'test', join(dir, 'journal.log'));
  let viewport: Viewport | undefined;
  const relay = new ViewportBridge(bridge.path, Viewport.bridgeHandlers(() => viewport, () => undefined));
  viewport = new Viewport(relay, service, { width: 720, height: 1600 }, 0);
  relay.start();
  const server = createPrimaryDeviceServer(service, viewport);
  const socket = join(dir, 'pd.sock');
  await listen(server, socket);
  try {
    await until('the bridge hello', () => relay.connected);
    // Connecting puts the display back as it starts, in case a previous run left it resized.
    await until('the start-up restore', () => bridge.resizes.length === 1);
    assert.deepEqual(bridge.resizes, ['720x1600']);
    assert.deepEqual(densities, ['own'], 'the density left over Android\'s own goes once, before the size');
    assert.equal((await call(socket, 'GET', '/viewport')).json.resizable, true);

    const opened = await call(socket, 'POST', '/viewport/sessions', { number: NUMBER });
    assert.equal(opened.json.state, 'shown');
    const id = opened.json.id as string;
    assert.deepEqual(seen, ['present 720x1600@own'], 'the account is proved at the own size');

    assert.equal((await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 2560, height: 1600, density: 160 })).status, 400, 'too many pixels');
    const fitted = await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 1280, height: 900, density: 160 });
    assert.equal(fitted.status, 200);
    // 1280x900 at 160 dpi is 1280x900 dp: 1440x1012 pixels at Android's 180.
    await until('the size the viewer asked for', () => display() === '1440x1012@own', 3_000, display);

    // A device step gets the display's own size and density back before it runs, the viewer's after it.
    await service.linkedDevices(NUMBER);
    assert.equal(seen.at(-1), 'journey 720x1600@own');
    await until('shown at the asked size again', () => viewport!.status().session?.state === 'shown' && display() === '1440x1012@own', 3_000, display);
    assert.equal(seen.at(-1), 'present 720x1600@own', 'the proof after the step ran at the own size too');

    // Sizes asked for while busy wait for the account to be shown again; the latest wins.
    const busyRun = service.linkedDevices(NUMBER);
    await until('busy', () => viewport!.status().session?.state === 'busy');
    await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 800, height: 1000, density: 320 });
    await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 900, height: 1200, density: 320 });
    assert.notEqual(display(), '506x674@own');
    await busyRun;
    await until('the latest size', () => display() === '506x674@own', 3_000, display);
    assert.ok(!bridge.resizes.includes('450x562'), 'a size replaced before it applied never reaches the host');

    // The viewer closes: the display goes back to its own size and density.
    assert.deepEqual((await call(socket, 'DELETE', `/viewport/sessions/${id}`)).json.state, 'closed');
    await until('restored', () => display() === '720x1600@own', 3_000, display);
    assert.deepEqual(densities, ['own'], 'Android\'s density was reset once and never set');
    assert.equal((await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 1280, height: 900, density: 160 })).status, 404);
  } finally {
    relay.stop();
    server.closeAllConnections();
    server.close();
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('viewport: a display asked for at another density keeps its size in dp at the density Android has, within the limits', () => {
  // The console's two cases: one pixel per CSS pixel at 160 dpi, two at 320 dpi.
  assert.deepEqual(displayAtDensity({ width: 1280, height: 900, density: 160 }, 180), { width: 1440, height: 1012 });
  assert.deepEqual(displayAtDensity({ width: 780, height: 1688, density: 320 }, 180), { width: 438, height: 948 });
  assert.deepEqual(displayAtDensity({ width: 720, height: 1600, density: 180 }, 180), { width: 720, height: 1600 });
  // Past the pixel budget or the longest side it scales down whole; below the shortest side it stops.
  assert.deepEqual(displayAtDensity({ width: 1920, height: 1200, density: 160 }, 180), { width: 1920, height: 1200 });
  assert.deepEqual(displayAtDensity({ width: 2400, height: 600, density: 160 }, 180), { width: 2560, height: 640 });
  assert.deepEqual(displayAtDensity({ width: 640, height: 640, density: 640 }, 180), { width: 320, height: 320 });
});
