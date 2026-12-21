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
import { guardAction, parseForeground, parseSystemBars } from '../../../packages/primary-device/src/appLock';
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

  /** Called with each size asked for, as the host gets it. */
  onResize: (size: string) => void = () => undefined;

  private resized(width: number, height: number): void {
    this.resizes.push(`${width}x${height}`);
    this.onResize(`${width}x${height}`);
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

const WHATSAPP_HOME = { user: 0, component: 'com.whatsapp/com.whatsapp.home.ui.HomeActivity', task: 88 };

/** adb as the sidecar's app lock sees Android: what is in front, the lock task mode, the system bars. */
class FakeAndroid {
  front: { user: number; component: string; task: number } = { ...WHATSAPP_HOME };
  lock: 'NONE' | 'PINNED' = 'NONE';
  /** system_server's pid: a new one is a soft reboot of Android. */
  serverPid = 1234;
  /** Commands that change something, in order (and what fakes of other steps add). */
  readonly commands: string[] = [];
  /** Android's answer to Back, a force-stop or a start. */
  react: (command: string) => void = () => undefined;

  constructor(private readonly other: (args: string[]) => string = () => '') {}

  async ensureConnected(): Promise<'device'> {
    return 'device';
  }

  /** Milliseconds `dumpsys window displays` takes (the last read of control). */
  slowBars = 0;

  async shell(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    if (this.slowBars && args.join(' ') === 'dumpsys window displays') await sleep(this.slowBars);
    return { code: 0, stdout: this.answer(args), stderr: '' };
  }

  async shellOk(args: string[]): Promise<string> {
    return this.answer(args);
  }

  whatsapp(): void {
    this.front = { ...WHATSAPP_HOME };
  }

  private answer(args: string[]): string {
    const command = args.join(' ');
    if (command.startsWith('dumpsys activity activities')) {
      return `    topResumedActivity=ActivityRecord{61a2740 u${this.front.user} ${this.front.component}} t${this.front.task}}\n`
        + `  LockTaskController:\n    mLockTaskModeState=${this.lock}\n`;
    }
    if (command === 'pidof system_server') return `${this.serverPid}\n`;
    if (command === 'dumpsys window displays') {
      return '        InsetsSource type=ITYPE_STATUS_BAR frame=[0,0][720,32] visible=true insetsRoundedCornerFrame=false\n'
        + '        InsetsSource type=ITYPE_NAVIGATION_BAR frame=[0,1546][720,1600] visible=true insetsRoundedCornerFrame=false\n';
    }
    if (command.startsWith('am task lock ')) {
      this.commands.push(command);
      this.lock = command.endsWith(' stop') ? 'NONE' : 'PINNED';
      return '';
    }
    if (command.startsWith('input keyevent') || command.startsWith('am force-stop') || command.startsWith('am start')) {
      this.commands.push(command);
      this.react(command);
      return '';
    }
    return this.other(args);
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
  // A line break is pasted: typed, Enter could send half of it.
  assert.equal(typedKeys('one\ntwo'), null);
  assert.equal(typedKeys('a\tb'), null);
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
    linkedDevices: async () => { adb.commands.push(`journey ${adb.lock}`); linkedDevicesRan++; await sleep(50); return []; }
  };
  const adb = new FakeAndroid(args => args.join(' ') === 'wm density' ? 'Physical density: 180\n' : '');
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
    const withDensity = await call(socket, 'GET', '/viewport?density=1');
    assert.deepEqual(withDensity.json, { ...status.json, density: 180 });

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
    assert.equal(adb.lock, 'PINNED', 'control pins WhatsApp');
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
    assert.deepEqual(adb.commands.filter((c) => c.startsWith('journey')), ['journey NONE'], 'Android unpinned before the journey ran');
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
  // Android's density is read and reset, never set: a density change racing a size change crashed Android.
  // An earlier sidecar left 320 over Android's own 180.
  const adb = new FakeAndroid((args) => {
    assert.deepEqual(args.slice(0, 2), ['wm', 'density']);
    if (args.length === 2) return `Physical density: 180\n${densities.length === 0 ? 'Override density: 320\n' : ''}`;
    assert.deepEqual(args.slice(2), ['reset'], 'no density is ever set');
    densities.push('own');
    return '';
  });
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

test('app lock: reads what is in front and the system bars', () => {
  const activities = '  ResumedActivity: x\n    topResumedActivity=ActivityRecord{61a2740 u10 com.whatsapp.w4b/com.whatsapp.home.ui.HomeActivity} t77}\n'
    + '  LockTaskController:\n    mLockTaskModeState=PINNED\n';
  assert.deepEqual(parseForeground(activities), {
    user: 10, pkg: 'com.whatsapp.w4b', component: 'com.whatsapp.w4b/com.whatsapp.home.ui.HomeActivity', task: 77, lock: 'pinned'
  });
  assert.deepEqual(parseForeground('topResumedActivity=ActivityRecord{7383697 u0 com.android.calculator2/.Calculator} t13}'), {
    user: 0, pkg: 'com.android.calculator2', component: 'com.android.calculator2/.Calculator', task: 13, lock: null
  });
  assert.equal(parseForeground('nothing resumed'), null);
  assert.deepEqual(parseSystemBars('InsetsSource type=ITYPE_STATUS_BAR frame=[0,0][720,32] visible=true\n'
    + 'InsetsSource type=ITYPE_NAVIGATION_BAR frame=[0,1546][720,1600] visible=true'), { top: 32, bottom: 54 });
  assert.deepEqual(parseSystemBars('InsetsSource type=ITYPE_NAVIGATION_BAR frame=[1546,0][1600,720] visible=true'), { top: 0, bottom: 0 }, 'a bar on a side leaves the bottom free');
  assert.deepEqual(parseSystemBars('InsetsSource type=ITYPE_STATUS_BAR frame=[0,0][1280,32] visible=false\n'
    + 'InsetsSource type=ITYPE_NAVIGATION_BAR frame=[0,846][1280,900] visible=false\n'
    + 'InsetsSource type=ITYPE_EXTRA_NAVIGATION_BAR frame=[0,780][1280,900] visible=true'), { top: 32, bottom: 120 }, 'the taskbar and hidden bars count');
  assert.deepEqual(parseSystemBars('InsetsSource id=1 type=navigationBars frame=[0,1546][720,1600] visible=true'), { top: 0, bottom: 54 }, 'later Android names');
  assert.equal(parseSystemBars(''), null);
});

test('app lock: the guard keeps WhatsApp in front and pinned', () => {
  const want = { user: 0, pkg: 'com.whatsapp' };
  const front = (pkg: string, task: number, lock: 'none' | 'pinned' = 'pinned', user = 0) => ({ user, pkg, component: `${pkg}/.A`, task, lock });
  assert.deepEqual(guardAction(null, want, 88, 0), { kind: 'none' });
  assert.deepEqual(guardAction(front('com.whatsapp', 88), want, 88, 0), { kind: 'none' });
  assert.deepEqual(guardAction(front('com.whatsapp', 88, 'none'), want, 88, 0), { kind: 'repin', task: 88 });
  assert.deepEqual(guardAction(front('com.android.permissioncontroller', 88), want, 88, 0), { kind: 'none' }, 'a permission prompt over WhatsApp');
  assert.deepEqual(guardAction(front('com.android.soundpicker', 88), want, 88, 0), { kind: 'none' }, 'the tone picker WhatsApp opens');
  assert.deepEqual(guardAction(front('com.android.settings', 88), want, 88, 0), { kind: 'back', pkg: 'com.android.settings' });
  assert.deepEqual(guardAction(front('com.android.settings', 88), want, 88, 1), { kind: 'stop', pkg: 'com.android.settings', user: 0 });
  assert.deepEqual(guardAction(front('com.android.systemui', 88), want, 88, 1), { kind: 'back', pkg: 'com.android.systemui' }, 'Android itself is never force-stopped');
  assert.deepEqual(guardAction(front('com.android.settings', 88), want, 88, 2), { kind: 'lost', pkg: 'com.android.settings' });
  assert.deepEqual(guardAction(front('com.android.launcher3', 85, 'none'), want, 88, 0), { kind: 'reopen', pkg: 'com.android.launcher3' });
  assert.deepEqual(guardAction(front('com.whatsapp', 74, 'none', 10), want, 88, 0), { kind: 'reopen', pkg: 'com.whatsapp' }, 'the same app of another Android user');
  assert.deepEqual(guardAction(front('com.android.permissioncontroller', 90, 'none'), want, 88, 0), { kind: 'reopen', pkg: 'com.android.permissioncontroller' }, 'outside the pinned task nothing passes');
});

test('viewport: control keeps the display inside WhatsApp', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-viewport-lock-'));
  const bridge = new FakeBridge(join(dir, 'viewport.sock'));
  await bridge.listen();
  const adb = new FakeAndroid();
  // A run before this one left a task pinned.
  adb.lock = 'PINNED';
  const journey = {
    present: async () => { adb.commands.push('present'); adb.whatsapp(); await sleep(5); },
    linkedDevices: async () => { adb.commands.push(`journey ${adb.lock}`); return []; }
  };
  const inventory = new Inventory(join(dir, 'inventory.json'), [0]);
  inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [{ name: 'Bot', digits: NUMBER }] });
  const service = new PrimaryDeviceService(adb as never, { forApp: () => journey } as never, inventory, 'test', join(dir, 'journal.log'));
  let viewport: Viewport | undefined;
  const relay = new ViewportBridge(bridge.path, Viewport.bridgeHandlers(() => viewport, () => undefined));
  viewport = new Viewport(relay, service, { width: 720, height: 1600 }, 0, 20);
  relay.start();
  const server = createPrimaryDeviceServer(service, viewport);
  const socket = join(dir, 'pd.sock');
  await listen(server, socket);
  const input = (id: string, events: unknown[]) => call(socket, 'POST', `/viewport/sessions/${id}/input`, { events });
  try {
    await until('the bridge hello', () => relay.connected);
    const opened = await call(socket, 'POST', '/viewport/sessions', { number: NUMBER });
    assert.equal(opened.json.state, 'shown');
    const id = opened.json.id as string;
    assert.deepEqual(adb.commands, ['am task lock stop', 'present'], 'the first step unpins what a previous run left');

    assert.equal((await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true })).json.control, true);
    assert.equal(adb.lock, 'PINNED');
    assert.equal(adb.commands.at(-1), 'am task lock 88');

    // Touches that start on the status bar or the navigation bar never reach Android; the rest do.
    const before = bridge.inputs().length;
    assert.deepEqual((await input(id, [
      { kind: 'touch', action: 'down', x: 0.5, y: 0.01 }, { kind: 'touch', action: 'move', x: 0.5, y: 0.4 }, { kind: 'touch', action: 'up', x: 0.5, y: 0.4 },
      { kind: 'touch', action: 'down', x: 0.3, y: 0.99 }, { kind: 'touch', action: 'up', x: 0.3, y: 0.99 },
      { kind: 'scroll', x: 0.5, y: 0.985, steps: 3 }
    ])).json, { accepted: true });
    assert.equal(bridge.inputs().length, before);
    await input(id, [{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }, { kind: 'touch', action: 'move', x: 0.5, y: 0.99 }, { kind: 'touch', action: 'up', x: 0.5, y: 0.99 }]);
    assert.equal(bridge.inputs().length, before + 6, 'a touch that starts on the app may end over a bar');

    // WhatsApp opened another app's page inside its task: Back takes the display back.
    adb.react = (command) => { if (command === 'input keyevent KEYCODE_BACK') adb.whatsapp(); };
    adb.front = { user: 0, component: 'com.android.settings/.SubSettings', task: 88 };
    await until('Back', () => adb.front.component === WHATSAPP_HOME.component);
    assert.equal(adb.commands.at(-1), 'input keyevent KEYCODE_BACK');

    // A page that ignores Back is force-stopped.
    adb.react = (command) => { if (command.startsWith('am force-stop')) adb.whatsapp(); };
    adb.front = { user: 0, component: 'org.lineageos.jelly/.MainActivity', task: 88 };
    await until('a force-stop', () => adb.front.component === WHATSAPP_HOME.component);
    assert.deepEqual(adb.commands.slice(-2), ['input keyevent KEYCODE_BACK', 'am force-stop --user 0 org.lineageos.jelly']);

    // The pinning ended and the home screen came up: WhatsApp comes back and is pinned again.
    adb.react = (command) => { if (command.startsWith('am start')) adb.whatsapp(); };
    adb.lock = 'NONE';
    adb.front = { user: 0, component: 'com.android.launcher3/.uioverrides.QuickstepLauncher', task: 85 };
    await until('pinned again', () => adb.lock === 'PINNED');
    assert.deepEqual(adb.commands.slice(-2), ['am start --user 0 -n com.whatsapp/.Main', 'am task lock 88']);

    // A permission prompt over WhatsApp is left alone.
    const commands = adb.commands.length;
    adb.front = { user: 0, component: 'com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity', task: 88 };
    await sleep(100);
    assert.equal(adb.commands.length, commands);
    adb.whatsapp();

    // A step takes the device from control: Android unpins before it runs.
    await service.linkedDevices(NUMBER);
    assert.equal(viewport!.status().session?.control, false);
    assert.ok(adb.commands.indexOf('journey NONE') > adb.commands.lastIndexOf('am task lock stop'));
    assert.ok(!adb.commands.includes('journey PINNED'));
    await until('shown again', () => viewport!.status().session?.state === 'shown');

    // A step that asks for the device while WhatsApp is being pinned goes first, unpinned; control is refused.
    adb.slowBars = 200;
    const pinning = call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true });
    await until('pinned', () => adb.lock === 'PINNED');
    const stepDuringPin = service.linkedDevices(NUMBER);
    const refusedDuringPin = await pinning;
    await stepDuringPin;
    adb.slowBars = 0;
    assert.equal(refusedDuringPin.status, 409);
    assert.equal(refusedDuringPin.json.error, 'busy');
    assert.ok(!adb.commands.includes('journey PINNED'), 'no step ever runs pinned');
    await until('shown after the step', () => viewport!.status().session?.state === 'shown' && viewport!.status().session?.control === false);

    // Something that never gives the display back ends control, and the account is proved again.
    assert.equal((await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true })).json.control, true);
    await input(id, [{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }, { kind: 'touch', action: 'up', x: 0.5, y: 0.5 }]);
    const presents = adb.commands.filter((c) => c === 'present').length;
    adb.react = () => undefined;
    adb.front = { user: 0, component: 'com.android.settings/.SubSettings', task: 88 };
    await until('control ended', () => viewport!.status().session?.control === false);
    await until('proved again', () => adb.commands.filter((c) => c === 'present').length === presents + 1 && viewport!.status().session?.state === 'shown');
    assert.equal(adb.lock, 'NONE');

    // Android restarted under control (its tasks are gone): WhatsApp is not started again, control ends.
    assert.equal((await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true })).json.control, true);
    const starts = adb.commands.filter((c) => c.startsWith('am start')).length;
    adb.serverPid = 4321;
    adb.lock = 'NONE';
    adb.front = { user: 0, component: 'com.android.launcher3/.uioverrides.QuickstepLauncher', task: 2 };
    await until('control ended after the restart', () => viewport!.status().session?.control === false);
    assert.equal(adb.commands.filter((c) => c.startsWith('am start')).length, starts);
    await until('proved after the restart', () => viewport!.status().session?.state === 'shown');

    // While WhatsApp is not in front, control is refused and the device is let go.
    adb.front = { user: 0, component: 'com.android.launcher3/.uioverrides.QuickstepLauncher', task: 85 };
    const refused = await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, 'not-locked');
    assert.equal(service.deviceHolder(), null);
    assert.equal(adb.lock, 'NONE');
  } finally {
    relay.stop();
    server.closeAllConnections();
    server.close();
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('viewport: the display never changes size while WhatsApp is pinned', async () => {
  // 12-07 live: the display grew to a viewer's landscape size just after Interact pinned WhatsApp; its two
  // panes asked Android for a multi-window pane, which Android refuses in lock task mode, and WhatsApp crashed.
  const dir = mkdtempSync(join(tmpdir(), 'pd-viewport-pin-size-'));
  const bridge = new FakeBridge(join(dir, 'viewport.sock'), true);
  await bridge.listen();
  const adb = new FakeAndroid((args) => {
    assert.deepEqual(args.slice(0, 2), ['wm', 'density']);
    return args.length === 2 ? 'Physical density: 180\n' : '';
  });
  // Each size the host gets, with Android's lock task mode at that moment.
  bridge.onResize = (size) => adb.commands.push(`resize ${size} ${adb.lock}`);
  const journey = {
    present: async () => { adb.commands.push('present'); adb.whatsapp(); await sleep(5); },
    linkedDevices: async () => []
  };
  const inventory = new Inventory(join(dir, 'inventory.json'), [0]);
  inventory.recordApp({ androidUser: 0, app: 'whatsapp' }, { kind: 'accounts', accounts: [{ name: 'Bot', digits: NUMBER }] });
  const service = new PrimaryDeviceService(adb as never, { forApp: () => journey } as never, inventory, 'test', join(dir, 'journal.log'));
  let viewport: Viewport | undefined;
  const relay = new ViewportBridge(bridge.path, Viewport.bridgeHandlers(() => viewport, () => undefined));
  viewport = new Viewport(relay, service, { width: 720, height: 1600 }, 30, 20);
  relay.start();
  const server = createPrimaryDeviceServer(service, viewport);
  const socket = join(dir, 'pd.sock');
  await listen(server, socket);
  try {
    await until('the bridge hello', () => relay.connected);
    await until('the start-up restore', () => bridge.resizes.length === 1);
    const opened = await call(socket, 'POST', '/viewport/sessions', { number: NUMBER });
    assert.equal(opened.json.state, 'shown');
    const id = opened.json.id as string;

    // The viewer's size and its Interact arrive together, as when Interact was chosen before the window opened.
    const [fitted, controlled] = await Promise.all([
      call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 1280, height: 900, density: 160 }),
      call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: true })
    ]);
    assert.equal(fitted.status, 200);
    assert.equal(controlled.json.control, true);
    await until('the viewer\'s size, pinned', () => bridge.resizes.at(-1) === '1440x1012' && adb.lock === 'PINNED', 3_000, () => adb.commands.join(', '));

    // A size change under control: the pin is lifted for it and set again after it.
    await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 1000, height: 800, density: 160 });
    await until('the new size, pinned again', () => bridge.resizes.at(-1) === '1124x900' && adb.lock === 'PINNED', 3_000, () => adb.commands.join(', '));
    const at = adb.commands.indexOf('resize 1124x900 NONE');
    assert.deepEqual(adb.commands.slice(at - 1, at + 2), ['am task lock stop', 'resize 1124x900 NONE', 'am task lock 88']);
    assert.deepEqual(adb.commands.filter((c) => c.startsWith('resize') && c.endsWith('PINNED')), [], 'no size change while pinned');
    await sleep(100);
    assert.equal(viewport!.status().session?.control, true, 'control stays');
    assert.equal(adb.lock, 'PINNED');

    const picker = { ...WHATSAPP_HOME, component: 'com.android.documentsui/.picker.PickActivity' };
    adb.front = picker;
    await call(socket, 'POST', `/viewport/sessions/${id}/display`, { width: 800, height: 600, density: 160 });
    await sleep(180);
    assert.equal(bridge.resizes.at(-1), '1124x900', 'the open document picker must keep its size');
    assert.equal(adb.lock, 'PINNED');
    adb.whatsapp();
    await until('size requested while the picker was open', () => bridge.resizes.at(-1) === '900x674' && adb.lock === 'PINNED',
      4_000, () => adb.commands.join(', '));

    adb.react = command => { if (command === 'input keyevent KEYCODE_BACK') adb.whatsapp(); };
    adb.front = picker;
    await call(socket, 'POST', `/viewport/sessions/${id}/control`, { control: false });
    await until('the owned document picker closed before unpinning', () => adb.lock === 'NONE');
    const back = adb.commands.lastIndexOf('input keyevent KEYCODE_BACK');
    assert.ok(back >= 0);
    assert.equal(adb.commands[back + 1], 'am task lock stop');
  } finally {
    relay.stop();
    server.closeAllConnections();
    server.close();
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("viewport: while Android's graphics buffers fail, the session says why instead of showing black, then shows again", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pd-viewport-graphics-'));
  const bridge = new FakeBridge(join(dir, 'viewport.sock'));
  await bridge.listen();
  const presented: string[] = [];
  const journey = { present: async (_user: number, number: string) => { await sleep(20); presented.push(number); } };
  const adb = new FakeAndroid();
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
  const problem = 'Android cannot draw its screen: its graphics buffers keep failing since 19:32 UTC.';
  try {
    await until('the bridge hello', () => relay.connected);
    const opened = await call(socket, 'POST', '/viewport/sessions', { number: NUMBER });
    assert.equal(opened.json.state, 'shown');
    const id = opened.json.id as string;
    const stream = await openStream(socket, id);
    await until('watch', () => bridge.watching);

    viewport.graphicsChanged(problem);
    await until('busy with the reason', () => states(stream.messages).at(-1) === 'busy');
    assert.deepEqual((await call(socket, 'GET', `/viewport/sessions/${id}`)).json.detail, problem);
    const framesBefore = stream.messages.filter((m) => m.type === VIEWPORT_MESSAGE.frame).length;
    bridge.frame(1);
    await sleep(30);
    assert.equal(stream.messages.filter((m) => m.type === VIEWPORT_MESSAGE.frame).length, framesBefore, 'no black frames');

    viewport.graphicsChanged(null);
    await until('shown again', () => states(stream.messages).at(-1) === 'shown');
    assert.equal(presented.length, 2, 'the account is proved again before frames flow');
    bridge.frame(2);
    await until('frames again', () => stream.messages.filter((m) => m.type === VIEWPORT_MESSAGE.frame).length > framesBefore);
    stream.res.destroy();
    await until('unwatch', () => !bridge.watching);

    // A viewer that opens while they fail gets its account proved, and the reason instead of frames.
    viewport.graphicsChanged(problem);
    const again = await call(socket, 'POST', '/viewport/sessions', { number: NUMBER });
    assert.equal(again.status, 200);
    assert.equal(again.json.state, 'busy');
    assert.equal(again.json.detail, problem);
    assert.equal(presented.length, 3);
    assert.equal((await call(socket, 'DELETE', `/viewport/sessions/${again.json.id as string}`)).status, 200);
  } finally {
    relay.stop();
    server.closeAllConnections();
    server.close();
    bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
