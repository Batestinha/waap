import type { AndroidViewerNavigation } from './viewerNavigation';
import type { AndroidViewerFiles } from './viewerFiles';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type { ServerResponse } from 'node:http';
import {
  type App,
  encodeViewportMessage,
  VIEWPORT_CONTROL_IDLE_MS,
  VIEWPORT_DISPLAY_LIMITS,
  VIEWPORT_MESSAGE,
  VIEWPORT_STREAM_TYPE,
  type Slot,
  type ViewportChatPanel,
  type ViewportChatTarget,
  type ViewportDisplayRequest,
  type ViewportInput,
  type ViewportSession,
  type ViewportState,
  type ViewportStatus,
  viewportKeyAllowed
} from '../../primary-device-protocol/src';
import { type AppLock, guardAction, isPinnedDocumentPicker, type SystemBars } from './appLock';
import type { DeviceHolder } from './service';
import { APPS } from './ui';

/*
 * The viewport relays the host's Wayland viewport (ops/primary-device/host/viewport) to the console.
 * The bridge's protocol is in host/viewport/viewport-protocol.h; these numbers mirror it.
 */
const BRIDGE = {
  video: 0x56, watch: 0x57, unwatch: 0x58, keyframe: 0x4b, input: 0x49, resize: 0x53,
  hello: 0x48, frame: 0x46, clipboard: 0x43, error: 0x45, resized: 0x52
} as const;
/** VP_RESIZE_* in the bridge's answer. */
export const RESIZE_STATUS = { done: 0, unsupported: 1, failed: 2 } as const;
const RESIZE_ANSWER_MS = 5_000;
/** Android's relayout after the display goes back to its own size, before a step reads the screen. */
const DISPLAY_SETTLE_MS = 1_000;
/**
 * After a density another run left is reset: SystemUI recreates its navigation bar, which a display
 * change must not overlap (it crashed Android live, 12-06). Five times the size settle, so 0 in tests.
 */
const DENSITY_SETTLE_FACTOR = 5;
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
  return map;
})();

/**
 * Typing as keys: short text that a US keyboard types entirely. Longer or other text is pasted, and so is
 * text with a line break or tab: typed, Enter could send a half-pasted message and Tab would move on.
 */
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

export interface ResizeAnswer { width: number; height: number; status: number }
interface PendingResize { resolve(answer: ResizeAnswer): void; reject(error: Error): void; settled: boolean }

/** The bridge on the host: frames out, input in. Reconnects on its own. */
export class ViewportBridge {
  private socket: Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;
  /** The bridge answers resizes in order, one each. */
  private resizes: PendingResize[] = [];
  width = 0;
  height = 0;
  input = false;
  /** The host can change the display's size (its resizable Weston backend runs). */
  resizable = false;
  video = false;
  private videoSession: string | null = null;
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
      this.resizable = false;
      this.video = false;
      for (const pending of this.resizes.splice(0)) {
        if (!pending.settled) pending.reject(new Error('The viewport bridge closed.'));
        pending.settled = true;
      }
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
          const hello = JSON.parse(payload.toString('utf8')) as { width?: unknown; height?: unknown; input?: unknown; resize?: unknown; video?: unknown };
          this.width = typeof hello.width === 'number' ? hello.width : 0;
          this.height = typeof hello.height === 'number' ? hello.height : 0;
          this.input = hello.input === true;
          // Bridges before resizing say nothing: a fixed size.
          this.resizable = hello.resize === true;
          if (!this.video && hello.video === true && this.videoSession) {
            this.send(BRIDGE.video, Buffer.from(this.videoSession));
          }
          this.video = hello.video === true;
        } catch {
          this.width = this.height = 0;
        }
        this.handlers.changed();
      } else if (type === BRIDGE.resized && payload.length === 8) {
        const answer = { width: payload.readUInt16LE(0), height: payload.readUInt16LE(2), status: payload.readUInt32LE(4) };
        if (answer.width && answer.height) {
          this.width = answer.width;
          this.height = answer.height;
        }
        const pending = this.resizes.shift();
        if (pending && !pending.settled) {
          pending.settled = true;
          pending.resolve(answer);
        }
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

  authorizeVideo(session: string | null): void {
    if (this.videoSession === session) return;
    this.videoSession = session;
    if (this.video) this.send(BRIDGE.video, session ? Buffer.from(session) : undefined);
  }

  keyframe(): void {
    this.send(BRIDGE.keyframe);
  }

  /** One module record; false when the bridge is not connected. */
  sendInput(record: Buffer): boolean {
    return this.send(BRIDGE.input, record);
  }

  /** Resizes the display; answers with the size it has afterwards. */
  resize(width: number, height: number): Promise<ResizeAnswer> {
    const payload = Buffer.alloc(4);
    payload.writeUInt16LE(width, 0);
    payload.writeUInt16LE(height, 2);
    return new Promise<ResizeAnswer>((resolve, reject) => {
      if (!this.send(BRIDGE.resize, payload)) {
        reject(new Error('The viewport bridge is not connected.'));
        return;
      }
      // A late answer still belongs to this request: the entry stays queued, settled.
      const pending: PendingResize = { resolve, reject, settled: false };
      this.resizes.push(pending);
      const timer = setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        reject(new Error('The viewport bridge did not answer the resize.'));
      }, RESIZE_ANSWER_MS);
      timer.unref();
    });
  }
}

/** A display size and the density Android lays out at; null density is Android's own. */
export interface DisplaySpec { width: number; height: number; density: number | null }

/** Android's display density, as the viewport needs it: read, and reset, never set. */
export interface DisplayDensity {
  /** What `wm density` reports: Android's own (physical) density, and one set over it, if any. */
  read(): Promise<{ own: number; override: number | null }>;
  /** Drops a density set over Android's own (`wm density reset`). */
  reset(): Promise<void>;
}

/**
 * The size, in pixels at Android's own density, of a display asked for at another density: the same
 * size in dp, so WhatsApp lays out for the viewer's box as asked. It stays within the limits the
 * console's requests are held to, by scaling down whole.
 */
export function displayAtDensity(display: { width: number; height: number; density: number }, density: number): { width: number; height: number } {
  const { minSide, maxSide, maxPixels } = VIEWPORT_DISPLAY_LIMITS;
  const scale = Math.min(density / display.density, Math.sqrt(maxPixels / (display.width * display.height)),
    maxSide / display.width, maxSide / display.height);
  const side = (pixels: number) => Math.max(minSide, Math.min(maxSide, 2 * Math.floor((pixels * scale) / 2 + 1e-9)));
  return { width: side(display.width), height: side(display.height) };
}

/** Steps around a size change. */
export interface DisplayChangeHooks {
  /** Defer the fit or request that `after` wait for Android to lay out at the new size. */
  before(): Promise<boolean | 'defer'>;
  after(): Promise<void>;
}

/**
 * The device's display: its size (the host's Weston output, which Waydroid follows). The device's own
 * steps need it as it starts (canonical); a viewer may ask for another while it watches.
 *
 * Android's density is never changed. Live on 12-06 a `wm density` change followed at once by a new
 * display size crashed both SystemUI processes (recreating the navigation bar: "Adding window failed",
 * "bad array lengths") and then system_server (Task.updateSurfaceSize during onDisplayChanged): Android
 * restarted its framework and came back without a network until Waydroid's session was restarted. Size
 * changes alone, at Android's own density, held through every size tried. So a viewer's display is
 * applied as its size in dp at Android's own density (displayAtDensity). Before the display first changes
 * size, a density an earlier sidecar left over Android's own is reset, on its own, and Android settles.
 *
 * Size changes and the pinning of control take turns here (between): WhatsApp lays its panes out again
 * after a size change, and it cannot while its task is pinned (12-07, below at keepPinAround).
 */
export class DeviceDisplay {
  private chain: Promise<unknown> = Promise.resolve();
  /** When the display last changed size: Android and its apps lay out again for a moment after. */
  private changedAt = 0;
  /** Android's own density, once read with no density left over it. */
  private ownDensity: number | null = null;
  /** On the device: a viewer's display, 'own' (its own size and density), or null when not known. */
  applied: DisplaySpec | 'own' | null = null;

  constructor(
    private readonly bridge: ViewportBridge,
    readonly size: { width: number; height: number },
    private readonly density: DisplayDensity,
    private readonly settleMs = DISPLAY_SETTLE_MS
  ) {}

  /** The display's own size and density, which the device's steps expect. */
  canonical(): Promise<void> {
    return this.enqueue(async () => {
      const was = this.applied;
      this.applied = null;
      // The device's steps need the own size even when Android cannot be asked about its density now;
      // a size change with no density change near it is safe.
      await this.ownDensityOnce().catch(() => undefined);
      await this.resize(this.size.width, this.size.height);
      this.applied = 'own';
      // Android lays its apps out again; the step that follows reads the screen.
      if (was !== 'own' && was !== null) await sleep(this.settleMs);
    });
  }

  /** A viewer's display: its size in dp, at Android's own density. `around` runs just before the size changes and after it settled. */
  fit(display: DisplaySpec, around?: DisplayChangeHooks): Promise<void> {
    return this.enqueue(async () => {
      const own = await this.ownDensityOnce();
      const size = display.density === null ? display : displayAtDensity({ ...display, density: display.density }, own);
      let settle = false;
      try {
        const change = await around?.before();
        if (change === 'defer') return;
        settle = change === true;
        this.applied = null;
        await this.resize(size.width, size.height);
        this.applied = display;
      } finally {
        if (settle) await sleep(this.settleMs);
        await around?.after();
      }
    });
  }

  /** Runs `step` between size changes, once the last one has settled. */
  between<T>(step: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const wait = this.changedAt + this.settleMs - Date.now();
      if (wait > 0) await sleep(wait);
      return step();
    });
  }

  /** Weston restarted (at its own size) or the bridge went away: what is on the device is not known. */
  forget(): void {
    this.applied = null;
  }

  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const run = this.chain.then(step);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Android's own density; a density an earlier sidecar left over it goes first, and Android settles. */
  private async ownDensityOnce(): Promise<number> {
    if (this.ownDensity !== null) return this.ownDensity;
    const { own, override } = await this.density.read();
    if (override !== null && override !== own) {
      await this.density.reset();
      await sleep(this.settleMs * DENSITY_SETTLE_FACTOR);
    }
    this.ownDensity = own;
    return own;
  }

  private async resize(width: number, height: number): Promise<void> {
    // Weston answers a resize to the size it has at once, so it is always asked: the bridge's idea of
    // the size can lag (it learns it from captures and answers).
    if (!this.bridge.resizable) return;
    const answer = await this.bridge.resize(width, height);
    this.changedAt = Date.now();
    if (answer.status !== RESIZE_STATUS.done) {
      throw new Error(answer.status === RESIZE_STATUS.unsupported
        ? 'The host cannot resize the primary device display.'
        : `The host kept the primary device display at ${answer.width}x${answer.height}.`);
    }
  }
}

/** What the viewport needs from the rest of the sidecar. */
export interface ViewportDevice {
  showAccount(number: string): Promise<Slot>;
  holdForViewport(waitMs: number, released: Promise<void>): Promise<void>;
  deviceHolder(): DeviceHolder | null;
  onDeviceHolder(listener: (holder: DeviceHolder | null) => void): () => void;
  /** A journey needs the device while a person controls it here: `preempt` ends that control. */
  onJourneyWaiting(preempt: () => void): () => void;
  /** Runs `guard` inside the device lock before every step but a person's control. */
  guardSteps(guard: () => Promise<void>): void;
  /** Android's display density: its own, and a reset of one set before. */
  readonly displayDensity: DisplayDensity;
  /** Keeps the display inside one WhatsApp app while a person controls it. */
  readonly appLock: Pick<AppLock, 'foreground' | 'pin' | 'unpin' | 'systemBars' | 'systemServer' | 'repair'>;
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
  /** The display the viewer asked for. */
  wanted: DisplaySpec | null;
  /** A fit runs; another request during it runs once it ends, with the latest size. */
  fitting: boolean;
  refit: boolean;
  fitDeferred: boolean;
  /** The Android user and WhatsApp app of the shown account: the display stays inside it under control. */
  app: { androidUser: number; app: App } | null;
  /** Under control: the pinned task and its guard. */
  lock: AppGuard | null;
  /** Control wants the account's app pinned (from the pinning until control ends): a size change lifts the pin and sets it again. */
  pinWanted: boolean;
  /** The touch in progress started on the status or navigation bar: none of it reaches Android. */
  barTouch: boolean;
}

interface AppGuard {
  task: number;
  /** Repairs in a row that did not bring the app back yet, for what is in front now (`intruder`). */
  strikes: number;
  intruder: string;
  timer: NodeJS.Timeout;
  checking: boolean;
  bars: SystemBars | null;
  /** system_server's pid when control started. */
  server: number | null;
}

const CONTROL_WAIT_MS = 10_000;
/** How often the app lock checks what is in front while a person controls. */
export const APP_GUARD_MS = 1_200;
/** The bars' share of the display when Android does not say (24 dp and 48 dp at 1600 px, 180 dpi). */
const BAR_FALLBACK = { top: 0.02, bottom: 0.034 } as const;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One viewport session at a time: the display shows one account. A person in control holds the
 * device, so the sidecar's own steps wait; while one of those steps runs, frames stop, and the
 * account is shown and proved again before they resume.
 */
export class Viewport {
  private session: Session | null = null;
  private inputChain: Promise<unknown> = Promise.resolve();
  private navigating: Session | undefined;
  private readonly display: DeviceDisplay;
  private bridgeUp = false;
  /** A journey asked for the device while a person's control was being granted. */
  private preemptPending = false;
  /** Whether Android has a task pinned: unknown until this sidecar unpins once (a previous run may have left one). */
  private pinState: 'unknown' | 'unpinned' | 'pinned' = 'unknown';
  private unpinning: Promise<void> = Promise.resolve();
  /** A size change lifted the pin on purpose: the guard leaves the display alone until it is set again. */
  private resizing = false;
  /** Why Android cannot draw its screen (graphics.ts); null while it can. A session shows it instead of black frames. */
  private graphicsProblem: string | null = null;

  /** `display`: the size the device's own steps expect (the display's size when Weston starts). */
  constructor(
    private readonly bridge: ViewportBridge,
    private readonly device: ViewportDevice,
    display: { width: number; height: number },
    settleMs?: number,
    private readonly guardMs = APP_GUARD_MS,
    readonly files?: AndroidViewerFiles,
    readonly navigation?: AndroidViewerNavigation
  ) {
    this.display = new DeviceDisplay(bridge, display, device.displayDensity, settleMs);
    device.onDeviceHolder((holder) => this.holderChanged(holder));
    device.onJourneyWaiting(() => this.preempted());
    // The device's steps start other apps, which a pinned display refuses, and read and tap the
    // display as it starts: unpin and put it back before each of them.
    device.guardSteps(async () => {
      await this.unpinning;
      if (this.pinState !== 'unpinned') await this.unpin('step');
      await this.display.canonical().catch((error: unknown) => {
        this.device.journal('viewport', 'display-restore-failed', (error as Error).message);
      });
    });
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
      resizable: this.bridge.resizable,
      ...(this.bridge.video ? { video: true } : {}),
      ...(this.files ? { files: true } : {}),
      ...(this.navigation ? { navigation: true, navigationPanels: true } : {}),
      session: this.session ? this.view(this.session) : null
    };
  }

  async statusWithDensity(): Promise<ViewportStatus> {
    const density = await this.device.displayDensity.read().then(({ own }) => own, () => undefined);
    return { ...this.status(), density };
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
      releaseControl: null, idle: undefined, shows: 0, showing: false, touched: false,
      wanted: current?.number === number ? current.wanted : null, fitting: false, refit: false, fitDeferred: false, pinWanted: false,
      app: null, lock: null, barTouch: false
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
      session.app = { androidUser: slot.androidUser, app: slot.app };
      // The account was proved at the display's own size; the viewer's comes back before frames flow.
      if (session.state === 'showing' && this.device.deviceHolder() !== 'journey') await this.fit(session);
      if (this.session !== session || attempt !== session.shows) return;
      // A step that took the device as the show let go has made the session busy; it shows again after.
      if (session.state !== 'showing' || this.device.deviceHolder() === 'journey') {
        if (session.state === 'showing') this.setState(session, 'busy', 'The primary device is running another step.');
        return;
      }
      if (this.graphicsProblem) {
        this.setState(session, 'busy', this.graphicsProblem);
        return;
      }
      this.setState(session, 'shown', null);
      this.bridge.keyframe();
      this.device.journal('viewport', 'shown', `slot ${slot.key}`);
      // The viewer may have asked for another size during the show.
      if (session.wanted && session.wanted !== this.display.applied) this.fitLater(session);
    } catch (error) {
      if (this.session !== session || attempt !== session.shows) return;
      const message = (error as Error).message;
      this.setState(session, 'failed', message.slice(0, 300));
      this.device.journal('viewport', 'show-failed', message);
    } finally {
      if (attempt === session.shows) session.showing = false;
    }
  }

  /** Asks for the display the viewer wants; it goes on the device while the account is shown. */
  setDisplay(id: string, display: ViewportDisplayRequest): ViewportSession {
    const session = this.find(id);
    if (!this.bridge.resizable) throw new ViewportError(409, 'fixed-size', 'The primary device display has a fixed size on this host.');
    session.wanted = { width: display.width, height: display.height, density: display.density };
    if (session.state === 'shown') this.fitLater(session);
    return this.view(session);
  }

  /** The viewer's display, now; a failure is journaled and the display keeps what it had. */
  private async fit(session: Session): Promise<void> {
    const wanted = session.wanted;
    if (!wanted || !this.bridge.resizable || wanted === this.display.applied) return;
    try {
      await this.display.fit(wanted, this.keepPinAround(session));
    } catch (error) {
      this.device.journal('viewport', 'display-fit-failed', (error as Error).message);
    }
    // Under control the bars that take no touches moved with the size.
    const lock = session.lock;
    if (lock) lock.bars = await this.device.appLock.systemBars().catch(() => lock.bars);
  }

  /**
   * WhatsApp cannot lay its panes out again while its task is pinned. Live on 12-07 the display grew to a
   * viewer's landscape size just after Interact pinned WhatsApp: its two-pane layout asked Android for a
   * multi-window pane, Android refused ("Not supported to set multi-window windowing mode during locked
   * task mode") and WhatsApp crashed, so control was refused. A size change under control lifts the pin,
   * and sets it again once WhatsApp has laid out at the new size; control's pinning waits for a size change
   * in progress (DeviceDisplay.between).
   */
  private keepPinAround(session: Session): DisplayChangeHooks {
    let lifted = false;
    return {
      before: async () => {
        if (!session.pinWanted && this.pinState === 'unpinned') return false;
        const lock = session.lock;
        const app = session.app;
        if (lock && app) {
          const front = await this.device.appLock.foreground();
          if (this.session !== session || session.lock !== lock) return 'defer';
          if (isPinnedDocumentPicker(front, app.androidUser, lock.task)) {
            session.fitDeferred = true;
            return 'defer';
          }
        }
        session.fitDeferred = false;
        lifted = true;
        this.resizing = true;
        // A guard check in progress ends first: it may pin again.
        for (const end = Date.now() + 3_000; session.lock?.checking && Date.now() < end;) await sleep(20);
        await this.unpin('resize');
        return true;
      },
      after: async () => {
        if (!lifted) return;
        try {
          if (!session.pinWanted || this.session !== session || !session.app) return;
          this.pinState = 'unknown';
          const task = await this.device.appLock.pin(session.app.androidUser, session.app.app);
          this.pinState = 'pinned';
          if (session.lock) session.lock.task = task;
        } catch (error) {
          this.device.journal('viewport', 'app-lock-failed', `after a size change: ${(error as Error).message}`);
          session.touched = true;
          this.release(session, 'not kept inside WhatsApp');
        } finally {
          this.resizing = false;
        }
      }
    };
  }

  /** Fits while the account stays shown and no other step holds the device; latest size wins. */
  private fitLater(session: Session): void {
    if (session.fitting) {
      session.refit = true;
      return;
    }
    session.fitting = true;
    void (async () => {
      try {
        do {
          session.refit = false;
          const holder = this.device.deviceHolder();
          if (this.session !== session || session.state !== 'shown' || holder === 'journey' || holder === 'viewport-show') break;
          await this.fit(session);
        } while (session.refit);
      } finally {
        session.fitting = false;
      }
    })();
  }

  private setState(session: Session, state: ViewportState, detail: string | null): void {
    session.state = state;
    session.detail = detail;
    if (state !== 'shown') void this.files?.close(session.id);
    this.updateWatch();
    this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(this.view(session)))), true);
  }

  /**
   * One of the device's own steps needs it while a person controls it (user 12-06): control ends now, through
   * release() like any other end, and the step runs. The console moves the session's viewers to WhatsApp Web and
   * closes it; a session nobody closes shows its account again once the step lets go.
   */
  private preempted(): void {
    const session = this.session;
    if (session?.control) this.release(session, 'preempted', true);
    // Control granted but not taken yet (control() resumes after the device hold): it gives the device back.
    else this.preemptPending = true;
  }

  /**
   * Android's graphics buffers began or stopped failing (graphics.ts). While they fail, the display has nothing
   * but black to show: the session says why instead, and shows its account again once they work.
   */
  graphicsChanged(problem: string | null): void {
    const before = this.graphicsProblem;
    this.graphicsProblem = problem;
    const session = this.session;
    if (!session) return;
    if (problem && session.state === 'shown') this.setState(session, 'busy', problem);
    else if (!problem && before && session.state === 'busy' && session.detail === before
      && this.device.deviceHolder() !== 'journey') void this.show(session);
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
    const shown = session?.stream && session.state === 'shown' ? session : null;
    this.bridge.watch(Boolean(shown));
    this.bridge.authorizeVideo(shown?.id ?? null);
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
    const up = this.bridge.connected;
    const cameUp = up && !this.bridgeUp;
    if (up !== this.bridgeUp) this.display.forget();
    this.bridgeUp = up;
    if (!session) {
      // A display left resized (this sidecar restarted mid-session) goes back to its own size.
      if (cameUp) void this.restore('bridge connected');
      return;
    }
    if (!this.bridge.connected) {
      this.release(session, 'viewport stopped', true);
      this.setState(session, 'failed', 'The primary device viewport stopped on the host.');
    } else if (session.state === 'failed') {
      // The bridge is back: prove the account again before frames flow.
      void this.show(session);
    }
  }

  openChat(id: string, target: { phone: string } | ViewportChatTarget): Promise<{ reached: ViewportChatPanel }> {
    const session = this.find(id);
    const app = session.app;
    const lock = session.lock;
    const navigation = this.navigation;
    if (!navigation || !session.control || session.state !== 'shown' || !app || !lock) {
      throw new ViewportError(403, 'unavailable', 'Control of the Android viewer is required.');
    }
    if (this.navigating) {
      throw new ViewportError(409, 'busy', 'The Android viewer is already opening a chat.');
    }
    const task = lock.task;
    const pkg = app.app === 'business' ? 'com.whatsapp.w4b' : 'com.whatsapp';
    const check = async () => {
      const front = await this.device.appLock.foreground();
      if (this.session !== session || !session.control || session.state !== 'shown' || session.lock !== lock ||
          lock.task !== task || front?.pkg !== pkg || front.user !== app.androidUser || front.task !== task ||
          (front.lock !== 'pinned' && front.lock !== 'locked')) {
        throw new ViewportError(409, 'not-shown', 'Switch to the verified WhatsApp screen first.');
      }
      return front.component;
    };
    this.navigating = session;
    return this.enqueueInput(async () => {
      await check();
      this.touchIdle(session);
      let reached: ViewportChatPanel = 'chat';
      if ('phone' in target) {
        await navigation.openChat(app.androidUser, pkg, target.phone);
      } else {
        const display = { width: this.bridge.width || this.display.size.width, height: this.bridge.height || this.display.size.height };
        reached = await navigation.openPanel(app.androidUser, pkg, target, display, check);
      }
      await check();
      return { reached };
    }).finally(() => { this.navigating = undefined; });
  }

  filesAccess(id: string): { user: number; app: string } {
    const session = this.find(id);
    if (!this.files || !session.control || session.state !== 'shown' || !session.app) {
      throw new ViewportError(403, 'unavailable', 'Control of the Android viewer is required.');
    }
    return { user: session.app.androidUser, app: session.app.app === 'business' ? 'com.whatsapp.w4b' : 'com.whatsapp' };
  }

  watchLinks(id: string): void {
    if (!this.files) return;
    const session = this.find(id);
    const { user, app } = this.filesAccess(id);
    void this.files.listen(id, user, app, url => {
      if (this.session === session && session.control && session.state === 'shown') {
        this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.link, Buffer.from(url, 'utf8')), false);
      }
    }).catch(() => undefined);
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
    this.preemptPending = false;
    try {
      await this.device.holdForViewport(CONTROL_WAIT_MS, released);
    } catch {
      release();
      throw new ViewportError(409, 'busy', 'The primary device is busy with another step; try again in a moment.');
    }
    if (this.preemptPending) {
      this.preemptPending = false;
      release();
      throw new ViewportError(409, 'busy', 'A background step needs the primary device; try again when it ends.');
    }
    if (this.session !== session || session.state !== 'shown') {
      release();
      throw new ViewportError(409, 'not-shown', 'The viewer closed while waiting for the primary device.');
    }
    // Control only with the display kept inside the account's app.
    let task: number;
    let bars: SystemBars | null = null;
    let server: number | null = null;
    try {
      const app = session.app;
      if (!app) throw new Error('The shown account has no app.');
      session.pinWanted = true;
      // After a size change in progress, once WhatsApp laid out at it (keepPinAround).
      task = await this.display.between(async () => {
        this.pinState = 'unknown';
        const pinned = await this.device.appLock.pin(app.androidUser, app.app);
        this.pinState = 'pinned';
        return pinned;
      });
      bars = await this.device.appLock.systemBars().catch(() => null);
      server = await this.device.appLock.systemServer().catch(() => null);
    } catch (error) {
      session.pinWanted = false;
      this.device.journal('viewport', 'app-lock-failed', (error as Error).message);
      await this.unpin('control refused');
      release();
      throw new ViewportError(409, 'not-locked', 'The primary device could not be kept inside WhatsApp, so it cannot be controlled now. Try again, or use Web.');
    }
    if (this.session !== session || session.state !== 'shown') {
      session.pinWanted = false;
      await this.unpin('viewer closed');
      release();
      throw new ViewportError(409, 'not-shown', 'The viewer closed while waiting for the primary device.');
    }
    // A step asked for the device while WhatsApp was being pinned: it goes first, unpinned.
    if (this.preemptPending) {
      this.preemptPending = false;
      session.pinWanted = false;
      await this.unpin('preempted');
      release();
      throw new ViewportError(409, 'busy', 'A background step needs the primary device; try again when it ends.');
    }
    session.control = true;
    session.touched = false;
    session.barTouch = false;
    session.releaseControl = release;
    session.lock = { task, strikes: 0, intruder: '', checking: false, bars, server, timer: setInterval(() => void this.guard(session), this.guardMs) };
    session.lock.timer.unref();
    this.touchIdle(session);
    this.device.journal('viewport', 'control', `slot ${session.slot}`);
    this.watchLinks(session.id);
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
    session.pinWanted = false;
    this.bridge.sendInput(releaseRecord());
    clearTimeout(session.idle);
    const lock = session.lock;
    const app = session.app;
    if (lock) clearInterval(lock.timer);
    session.lock = null;
    session.control = false;
    const release = session.releaseControl;
    session.releaseControl = null;
    // The device stays held until Android unpins: the next step may start another app.
    const dismissPicker = async () => {
      if (!lock || !app) return;
      const front = await this.device.appLock.foreground();
      if (isPinnedDocumentPicker(front, app.androidUser, lock.task)) {
        await this.device.appLock.repair({ kind: 'back', pkg: front.pkg }, app.androidUser, app.app);
      }
    };
    const unpin = dismissPicker().catch((error: Error) => this.device.journal('viewport', 'picker-close-failed', error.message))
      .then(() => this.unpin(why));
    this.unpinning = Promise.all([unpin, this.files?.close(session.id)]).then(() => undefined).finally(() => release?.());
    this.device.journal('viewport', 'control-ended', why);
    this.write(session, encodeViewportMessage(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(this.view(session)))), true);
    // Whoever controlled could have switched accounts or apps: prove the account before frames resume.
    if (!ending && session.touched && this.session === session && session.state === 'shown') void this.show(session);
  }

  /** Ends Android's pinning; a failure leaves the state unknown, so the next step tries again. */
  private async unpin(why: string): Promise<void> {
    try {
      await this.device.appLock.unpin();
      this.pinState = 'unpinned';
    } catch (error) {
      this.pinState = 'unknown';
      this.device.journal('viewport', 'app-unlock-failed', `${why}: ${(error as Error).message}`);
    }
  }

  /**
   * While a person controls: the display shows the account's app, pinned. Another app inside its
   * task (a settings page WhatsApp opened) gets Back, then a force-stop; another task in front means
   * the pinning ended, so WhatsApp comes back and is pinned again. When nothing works, control ends
   * and the account is proved again.
   */
  private async guard(session: Session): Promise<void> {
    const lock = session.lock;
    const app = session.app;
    if (!lock || !app || lock.checking || this.resizing || !session.control || this.session !== session) return;
    lock.checking = true;
    try {
      const front = await this.device.appLock.foreground();
      if (session.lock !== lock || this.resizing) return;
      const want = { user: app.androidUser, pkg: APPS[app.app].pkg };
      // Something else in front starts its own count.
      const intruder = front ? `${front.user}:${front.pkg}:${front.task}` : '';
      if (intruder !== lock.intruder) lock.strikes = 0;
      lock.intruder = intruder;
      const action = guardAction(front, want, lock.task, lock.strikes);
      if (action.kind === 'none') {
        lock.strikes = 0;
        if (session.fitDeferred && front?.pkg === want.pkg && front.user === want.user && front.task === lock.task) {
          session.fitDeferred = false;
          this.fitLater(session);
        }
        return;
      }
      // The pinning ended. After a soft reboot of Android (its network may stay down) WhatsApp is not
      // started again here: control ends, and the device's owner restarts the session if needed.
      if ((action.kind === 'repin' || action.kind === 'reopen') && lock.server !== null) {
        const server = await this.device.appLock.systemServer().catch(() => lock.server);
        if (session.lock !== lock || this.resizing) return;
        if (server !== lock.server) {
          this.device.journal('viewport', 'app-lock-android-restarted', `system_server ${lock.server} -> ${server ?? 'none'}`);
          session.touched = true;
          this.release(session, 'Android restarted');
          return;
        }
      }
      this.device.journal('viewport', `app-lock-${action.kind}`, 'pkg' in action ? action.pkg : '');
      if (action.kind === 'lost') {
        session.touched = true;
        this.release(session, 'left WhatsApp');
        return;
      }
      if (action.kind === 'repin') {
        this.pinState = 'unknown';
        lock.task = await this.device.appLock.pin(app.androidUser, app.app);
        this.pinState = 'pinned';
        lock.strikes = 0;
        return;
      }
      lock.strikes++;
      await this.device.appLock.repair(action, app.androidUser, app.app);
    } catch (error) {
      if (session.lock === lock) this.device.journal('viewport', 'app-lock-check-failed', (error as Error).message);
    } finally {
      lock.checking = false;
    }
  }

  /** The status bar (shade) and navigation bar (Home, Recents, unpinning) take no touches from the console. */
  private onBar(session: Session, y: number): boolean {
    const height = this.bridge.height || 1600;
    const bars = session.lock?.bars;
    const top = bars ? bars.top : height * BAR_FALLBACK.top;
    const bottom = bars ? bars.bottom : height * BAR_FALLBACK.bottom;
    const pixel = y * (height - 1);
    return pixel < top || pixel >= height - bottom;
  }

  /** Input only from the session in control, in order. */
  input(id: string, events: ViewportInput[]): Promise<{ accepted: boolean }> {
    const session = this.find(id);
    if (!session.control || session.state !== 'shown' || this.navigating === session) return Promise.resolve({ accepted: false });
    this.touchIdle(session);
    return this.enqueueInput(() => this.dispatch(session, events));
  }

  private enqueueInput<T>(effect: () => Promise<T>): Promise<T> {
    const run = this.inputChain.then(effect);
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
          if (event.action === 'down') session.barTouch = this.onBar(session, event.y);
          if (session.barTouch) {
            if (event.action === 'up') session.barTouch = false;
            break;
          }
          sent = this.bridge.sendInput(touchRecord(event.action, event.x, event.y)) && this.bridge.sendInput(touchFrameRecord());
          break;
        case 'key':
          sent = this.bridge.sendInput(keyRecord(event.code, event.pressed));
          break;
        case 'release':
          sent = this.bridge.sendInput(releaseRecord());
          break;
        case 'scroll':
          if (!this.onBar(session, event.y)) sent = await this.scroll(event.x, event.y, event.steps, live);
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
    // Nobody watches: the display goes back to the size the device's own steps expect.
    if (this.display.applied !== 'own' && !this.session) void this.restore(why);
  }

  private restore(why: string): Promise<void> {
    return this.display.canonical().catch((error: unknown) => {
      this.device.journal('viewport', 'display-restore-failed', `${why}: ${(error as Error).message}`);
    });
  }

  /** The sidecar stops: end the session and leave the display as the device's steps expect it. */
  async shutdown(): Promise<void> {
    if (this.session) this.end(this.session, 'stopping');
    await Promise.all([this.restore('stopping'), this.unpinning]);
  }
}
