import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type { ServerResponse } from 'node:http';
import {
  encodeViewportMessage,
  VIEWPORT_CONTROL_IDLE_MS,
  VIEWPORT_MESSAGE,
  VIEWPORT_STREAM_TYPE,
  type Slot,
  type ViewportInput,
  type ViewportSession,
  type ViewportState,
  type ViewportStatus,
  viewportKeyAllowed
} from '../../primary-device-protocol/src';
import type { DeviceHolder } from './service';

/*
 * The viewport relays the host's Wayland viewport (ops/primary-device/host/viewport) to the console.
 * The bridge's protocol is in host/viewport/viewport-protocol.h; these numbers mirror it.
 */
const BRIDGE = { watch: 0x57, unwatch: 0x58, keyframe: 0x4b, input: 0x49, hello: 0x48, frame: 0x46, clipboard: 0x43, error: 0x45 } as const;
const RECORD = { touch: 1, touchFrame: 2, key: 3, selection: 4, release: 5 } as const;
const TOUCH = { down: 0, move: 1, up: 2 } as const;
const MAX_BRIDGE_MESSAGE = 8 * 1024 * 1024;
const MAX_SELECTION_BYTES = 65_000;
export const VIEWPORT_FPS = 8;
export const VIEWPORT_QUALITY = 70;

export const KEY = { leftCtrl: 29, leftShift: 42, v: 47, enter: 28, tab: 15, space: 57, back: 158 } as const;

/** Characters a US keyboard types, as [evdev code, shift]. Everything else is pasted. */
const US_KEYS: ReadonlyMap<string, readonly [number, boolean]> = (() => {
  const map = new Map<string, readonly [number, boolean]>();
  const rows: Array<[string, string, number]> = [
    ['1234567890', '!@#$%^&*()', 2], ['qwertyuiop', 'QWERTYUIOP', 16], ['asdfghjkl', 'ASDFGHJKL', 30], ['zxcvbnm', 'ZXCVBNM', 44]
  ];
  for (const [plain, shifted, first] of rows) {
    [...plain].forEach((c, i) => map.set(c, [first + i, false]));
    [...shifted].forEach((c, i) => map.set(c, [first + i, true]));
  }
  const symbols: Array<[string, string, number]> = [
    ['-', '_', 12], ['=', '+', 13], ['[', '{', 26], [']', '}', 27], [';', ':', 39], ["'", '"', 40], ['`', '~', 41],
    ['\\', '|', 43], [',', '<', 51], ['.', '>', 52], ['/', '?', 53]
  ];
  for (const [plain, shifted, code] of symbols) {
    map.set(plain, [code, false]);
    map.set(shifted, [code, true]);
  }
  map.set(' ', [KEY.space, false]);
  map.set('\n', [KEY.enter, false]);
  map.set('\t', [KEY.tab, false]);
  return map;
})();

/** Typing as keys: short text that a US keyboard types entirely. Longer or other text is pasted. */
export function typedKeys(text: string): Array<readonly [number, boolean]> | null {
  if (text.length > 200) return null;
  const keys: Array<readonly [number, boolean]> = [];
  for (const c of text) {
    const key = US_KEYS.get(c);
    if (!key) return null;
    keys.push(key);
  }
  return keys;
}

function record(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(type, 0);
  header.writeUInt16LE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

export function touchRecord(action: keyof typeof TOUCH, x: number, y: number): Buffer {
  const payload = Buffer.alloc(12);
  payload[0] = TOUCH[action];
  payload[1] = 0;
  payload.writeFloatLE(x, 4);
  payload.writeFloatLE(y, 8);
  return record(RECORD.touch, payload);
}

export function keyRecord(code: number, pressed: boolean): Buffer {
  const payload = Buffer.alloc(8);
  payload.writeUInt32LE(code, 0);
  payload.writeUInt32LE(pressed ? 1 : 0, 4);
  return record(RECORD.key, payload);
}

export const touchFrameRecord = (): Buffer => record(RECORD.touchFrame);
export const releaseRecord = (): Buffer => record(RECORD.release);
export const selectionRecord = (text: string): Buffer => record(RECORD.selection, Buffer.from(text, 'utf8'));

/** The bridge on the host: frames out, input in. Reconnects on its own. */
export class ViewportBridge {
  private socket: Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;
  width = 0;
  height = 0;
  input = false;
  watching = false;

  constructor(
    private readonly path: string,
    private readonly handlers: {
      frame(message: Buffer): void;
      clipboard(text: string): void;
      changed(): void;
      log(line: string): void;
    }
  ) {}

  get connected(): boolean {
    return this.socket !== null && this.width > 0;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.destroy();
    this.socket = null;
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    if (!existsSync(this.path)) {
      this.schedule();
      return;
    }
    const socket = connect(this.path);
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.on('connect', () => {
      this.handlers.log('viewport bridge connected');
      if (this.watching) this.send(BRIDGE.watch, Buffer.from([VIEWPORT_FPS, VIEWPORT_QUALITY]));
    });
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.width = this.height = 0;
      this.input = false;
      this.handlers.changed();
      this.schedule();
    });
  }

  private schedule(): void {
    clearTimeout(this.retry);
    if (!this.stopped) this.retry = setTimeout(() => this.connect(), 3_000);
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 5) {
      const length = this.buffer.readUInt32LE(0);
      if (length < 1 || length > MAX_BRIDGE_MESSAGE) {
        this.handlers.log('viewport bridge sent an invalid message; reconnecting');
        this.socket?.destroy();
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const type = this.buffer[4]!;
      const payload = this.buffer.subarray(5, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      if (type === BRIDGE.frame && payload.length > 8) {
        this.handlers.frame(encodeViewportMessage(VIEWPORT_MESSAGE.frame, payload));
      } else if (type === BRIDGE.hello) {
        try {
          const hello = JSON.parse(payload.toString('utf8')) as { width?: unknown; height?: unknown; input?: unknown };
          this.width = typeof hello.width === 'number' ? hello.width : 0;
          this.height = typeof hello.height === 'number' ? hello.height : 0;
          this.input = hello.input === true;
        } catch {
          this.width = this.height = 0;
        }
        this.handlers.changed();
      } else if (type === BRIDGE.clipboard) {
        this.handlers.clipboard(payload.toString('utf8'));
      } else if (type === BRIDGE.error) {
        this.handlers.log(`viewport bridge: ${payload.toString('utf8').slice(0, 200)}`);
      }
    }
  }

  private send(type: number, payload: Buffer = Buffer.alloc(0)): boolean {
    if (!this.socket || this.socket.connecting) return false;
    const header = Buffer.alloc(5);
    header.writeUInt32LE(1 + payload.length, 0);
    header[4] = type;
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }

  watch(on: boolean): void {
    if (this.watching === on) return;
    this.watching = on;
    this.send(on ? BRIDGE.watch : BRIDGE.unwatch, on ? Buffer.from([VIEWPORT_FPS, VIEWPORT_QUALITY]) : undefined);
  }

  keyframe(): void {
    this.send(BRIDGE.keyframe);
  }

  /** One module record; false when the bridge is not connected. */
  sendInput(record: Buffer): boolean {
    return this.send(BRIDGE.input, record);
  }
}

/** What the viewport needs from the rest of the sidecar. */
export interface ViewportDevice {
  showAccount(number: string): Promise<Slot>;
  holdForViewport(waitMs: number, released: Promise<void>): Promise<void>;
  deviceHolder(): DeviceHolder | null;
  onDeviceHolder(listener: (holder: DeviceHolder | null) => void): () => void;
  journal(op: string, outcome: string, detail?: string): void;
}

export class ViewportError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

interface Session {
  id: string;
  number: string;
  slot: string;
  state: ViewportState;
  detail: string | null;
  control: boolean;
  stream: ServerResponse | null;
  /** The stream's socket is full: frames wait for 'drain', and a keyframe follows. */
  draining: boolean;
  releaseControl: (() => void) | null;
  idle: NodeJS.Timeout | undefined;
  /** Bumped by every show and by the end, so a stale show never marks the session shown. */
  shows: number;
  /** A show waits for the device or runs; another one only resets the state it will settle. */
  showing: boolean;
  /** Input reached the display during this control: the account is proved again when it ends. */
  touched: boolean;
}

const CONTROL_WAIT_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One viewport session at a time: the display shows one account. A person in control holds the
 * device, so the sidecar's own steps wait; while one of those steps runs, frames stop, and the
 * account is shown and proved again before they resume.
 */
export class Viewport {
  private session: Session | null = null;
  private inputChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly bridge: ViewportBridge, private readonly device: ViewportDevice) {
    device.onDeviceHolder((holder) => this.holderChanged(holder));
  }

  static bridgeHandlers(viewport: () => Viewport | undefined, log: (line: string) => void) {
    return {
      frame: (message: Buffer) => viewport()?.frame(message),
      clipboard: (text: string) => viewport()?.clipboard(text),
      changed: () => viewport()?.changed(),
      log
    };
  }

  status(): ViewportStatus {
    return {
      available: this.bridge.connected,
      width: this.bridge.width,
      height: this.bridge.height,
      input: this.bridge.input,
      session: this.session ? this.view(this.session) : null
    };
  }

  private view(session: Session): ViewportSession {
    return { id: session.id, slot: session.slot, state: session.state, control: session.control, detail: session.detail };
  }

  private find(id: string): Session {
    if (!this.session || this.session.id !== id) throw new ViewportError(404, 'not-found', 'No such viewport session.');
    return this.session;
  }

  get(id: string): ViewportSession {
    return this.view(this.find(id));
  }

  /** Shows the account of `number`. Replaces a session nobody controls; refuses while someone does. */
  async open(number: string): Promise<ViewportSession> {
    if (!this.bridge.connected) throw new ViewportError(503, 'unavailable', 'The primary device viewport is not running on the host.');
    const current = this.session;
    if (current?.control) {
      if (current.number === number) return this.view(current);
      throw new ViewportError(409, 'busy', 'Someone controls the primary device in another viewer.');
    }
    if (current) this.end(current, 'replaced');
    const session: Session = {
      id: randomUUID(), number, slot: '', state: 'showing', detail: null, control: false, stream: null, draining: false,
      releaseControl: null, idle: undefined, shows: 0, showing: false, touched: false
    };
    this.session = session;
    await this.show(session);
    if (session.state === 'failed') {
      const detail = session.detail ?? 'The account could not be shown.';
      if (this.session === session) this.session = null;
      throw new ViewportError(409, 'not-shown', detail);
    }
    return this.view(session);
  }

  private async show(session: Session): Promise<void> {
    this.setState(session, 'showing', null);
    if (session.showing) return;
    session.showing = true;
    const attempt = ++session.shows;
    try {
      const slot = await this.device.showAccount(session.number);
      if (this.session !== session || attempt !== session.shows) return;
      session.slot = slot.key;
      // A step that took the device as the show let go has made the session busy; it shows again after.
      if (session.state !== 'showing' || this.device.deviceHolder() === 'journey') {
        if (session.state === 'showing') this.setState(session, 'busy', 'The primary device is running another step.');
        return;
      }
      this.setState(session, 'shown', null);
      this.bridge.keyframe();
      this.device.journal('viewport', 'shown', `slot ${slot.key}`);
    } catch (error) {
      if (this.session !== session || attempt !== session.shows) return;
      const message = (error as Error).message;
      this.setState(session, 'failed', message.slice(0, 300));
      this.device.journal('viewport', 'show-failed', message);
    } finally {
      if (attempt === session.shows) session.showing = false;
    }
  }

  private setState(session: Session, state: ViewportState, detail: string | null): void {
    session.state = state;
    session.detail = detail;
    this.updateWatch();
    this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(this.view(session)))), true);
  }

  /** Another step took the device: stop frames; show the account again once it lets go. */
  private holderChanged(holder: DeviceHolder | null): void {
    const session = this.session;
    if (!session) return;
    if (holder === 'journey' && session.state !== 'closed') {
      this.setState(session, 'busy', 'The primary device is running another step.');
    } else if (holder === null && session.state === 'busy') {
      void this.show(session);
    }
  }

  attach(id: string, response: ServerResponse): void {
    const session = this.find(id);
    if (session.stream) session.stream.end();
    session.stream = response;
    session.draining = false;
    response.writeHead(200, { 'content-type': VIEWPORT_STREAM_TYPE, 'cache-control': 'no-store' });
    response.on('drain', () => {
      if (session.stream !== response) return;
      session.draining = false;
      this.bridge.keyframe();
    });
    response.on('close', () => {
      if (session.stream !== response) return;
      session.stream = null;
      // The console holds the stream for as long as its viewer is open.
      if (this.session === session) this.end(session, 'stream closed');
    });
    this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(this.view(session)))), true);
    this.updateWatch();
    this.bridge.keyframe();
  }

  private write(session: Session, message: Buffer, always: boolean): void {
    const stream = session.stream;
    if (!stream || stream.writableEnded) return;
    if (session.draining && !always) return;
    if (!stream.write(message)) session.draining = true;
  }

  private updateWatch(): void {
    const session = this.session;
    this.bridge.watch(Boolean(session?.stream && session.state === 'shown'));
  }

  frame(message: Buffer): void {
    const session = this.session;
    // Only while the display is proved to show this session's account.
    if (session?.state === 'shown') this.write(session, message, false);
  }

  clipboard(text: string): void {
    const session = this.session;
    if (session?.control && session.state === 'shown') {
      this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.clipboard, Buffer.from(text, 'utf8')), true);
    }
  }

  changed(): void {
    const session = this.session;
    if (!session) return;
    if (!this.bridge.connected) {
      this.release(session, 'viewport stopped', true);
      this.setState(session, 'failed', 'The primary device viewport stopped on the host.');
    } else if (session.state === 'failed') {
      // The bridge is back: prove the account again before frames flow.
      void this.show(session);
    }
  }

  async control(id: string, on: boolean): Promise<ViewportSession> {
    const session = this.find(id);
    if (!on) {
      this.release(session, 'released');
      return this.view(session);
    }
    if (session.control) return this.view(session);
    if (session.state !== 'shown') throw new ViewportError(409, 'not-shown', 'The account is not on the display yet.');
    if (!this.bridge.input) throw new ViewportError(503, 'no-input', 'Touches and keys do not reach the primary device (the Weston module is not loaded).');
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    try {
      await this.device.holdForViewport(CONTROL_WAIT_MS, released);
    } catch {
      release();
      throw new ViewportError(409, 'busy', 'The primary device is busy with another step; try again in a moment.');
    }
    if (this.session !== session || session.state !== 'shown') {
      release();
      throw new ViewportError(409, 'not-shown', 'The viewer closed while waiting for the primary device.');
    }
    session.control = true;
    session.touched = false;
    session.releaseControl = release;
    this.touchIdle(session);
    this.device.journal('viewport', 'control', `slot ${session.slot}`);
    this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(this.view(session)))), true);
    return this.view(session);
  }

  private touchIdle(session: Session): void {
    clearTimeout(session.idle);
    session.idle = setTimeout(() => this.release(session, 'idle'), VIEWPORT_CONTROL_IDLE_MS);
    session.idle.unref();
  }

  private release(session: Session, why: string, ending = false): void {
    if (!session.control) return;
    this.bridge.sendInput(releaseRecord());
    clearTimeout(session.idle);
    session.control = false;
    const release = session.releaseControl;
    session.releaseControl = null;
    release?.();
    this.device.journal('viewport', 'control-ended', why);
    this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(this.view(session)))), true);
    // Whoever controlled could have switched accounts or apps: prove the account before frames resume.
    if (!ending && session.touched && this.session === session && session.state === 'shown') void this.show(session);
  }

  /** Input only from the session in control, in order. */
  input(id: string, events: ViewportInput[]): Promise<{ accepted: boolean }> {
    const session = this.find(id);
    if (!session.control || session.state !== 'shown') return Promise.resolve({ accepted: false });
    this.touchIdle(session);
    const run = this.inputChain.then(() => this.dispatch(session, events));
    this.inputChain = run.catch(() => undefined);
    return run;
  }

  private async dispatch(session: Session, events: ViewportInput[]): Promise<{ accepted: boolean }> {
    const live = () => this.session === session && session.control;
    for (const event of events) {
      if (!live()) return { accepted: false };
      if (event.kind === 'key' && !viewportKeyAllowed(event.code)) continue;
      // Lifting what is held changes nothing on the display; everything else may.
      if (event.kind !== 'release') session.touched = true;
      let sent = true;
      switch (event.kind) {
        case 'touch':
          sent = this.bridge.sendInput(touchRecord(event.action, event.x, event.y)) && this.bridge.sendInput(touchFrameRecord());
          break;
        case 'key':
          sent = this.bridge.sendInput(keyRecord(event.code, event.pressed));
          break;
        case 'release':
          sent = this.bridge.sendInput(releaseRecord());
          break;
        case 'scroll':
          sent = await this.scroll(event.x, event.y, event.steps, live);
          break;
        case 'text':
          sent = await this.type(event.text, live);
          break;
      }
      if (!sent) return { accepted: false };
    }
    return { accepted: true };
  }

  /** A wheel turn as a swipe that stops before lifting, so Android does not fling. */
  private async scroll(x: number, y: number, steps: number, live: () => boolean): Promise<boolean> {
    if (steps === 0) return true;
    const distance = Math.max(-0.45, Math.min(0.45, -steps * 0.06));
    const endY = Math.max(0, Math.min(1, y + distance));
    if (!this.bridge.sendInput(touchRecord('down', x, y)) || !this.bridge.sendInput(touchFrameRecord())) return false;
    for (let i = 1; i <= 6; i++) {
      await sleep(16);
      if (!live()) break;
      this.bridge.sendInput(touchRecord('move', x, y + ((endY - y) * i) / 6));
      this.bridge.sendInput(touchFrameRecord());
    }
    await sleep(90);
    return this.bridge.sendInput(touchRecord('up', x, endY)) && this.bridge.sendInput(touchFrameRecord());
  }

  private async type(text: string, live: () => boolean): Promise<boolean> {
    const keys = typedKeys(text);
    if (keys) {
      for (const [code, shift] of keys) {
        if (!live()) return false;
        if (shift) this.bridge.sendInput(keyRecord(KEY.leftShift, true));
        this.bridge.sendInput(keyRecord(code, true));
        this.bridge.sendInput(keyRecord(code, false));
        if (shift) this.bridge.sendInput(keyRecord(KEY.leftShift, false));
      }
      return true;
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_SELECTION_BYTES || text.includes('\0')) return false;
    // The display's clipboard, then Ctrl+V: Waydroid hands the clipboard to Android when it pastes.
    if (!this.bridge.sendInput(selectionRecord(text))) return false;
    await sleep(150);
    if (!live()) return false;
    return this.bridge.sendInput(keyRecord(KEY.leftCtrl, true)) && this.bridge.sendInput(keyRecord(KEY.v, true))
      && this.bridge.sendInput(keyRecord(KEY.v, false)) && this.bridge.sendInput(keyRecord(KEY.leftCtrl, false));
  }

  close(id: string): ViewportSession {
    const session = this.find(id);
    this.end(session, 'closed');
    return this.view(session);
  }

  private end(session: Session, why: string): void {
    this.release(session, why, true);
    session.shows++;
    session.state = 'closed';
    if (this.session === session) this.session = null;
    const stream = session.stream;
    session.stream = null;
    stream?.end();
    this.updateWatch();
  }
}
