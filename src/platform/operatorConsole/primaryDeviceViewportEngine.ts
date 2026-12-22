import type { Readable } from 'node:stream';
import {
  VIEWPORT_DISPLAY_LIMITS,
  VIEWPORT_MESSAGE,
  viewportKeyAllowed,
  viewportChatTargetSchema,
  viewportSessionSchema,
  type ViewportDisplayRequest,
  type ViewportInput,
  type ViewportSession
} from '../../../packages/primary-device-protocol/src';
import { PrimaryDeviceRequestError, type PrimaryDeviceClient } from '../primaryDevice/client';
import type { EngineAction, EngineHost, EngineInput, EngineLayout, ViewportPatch, WhatsAppWebEngine } from './whatsappWebEngine';
import type { WhatsAppWebFilesStatus } from './whatsappWebFiles';
import { WHATSAPP_WEB_COMPACT_BREAKPOINT, type WhatsAppWebViewport } from './whatsappWebViewport';

export type PrimaryDeviceViewportClient = Pick<PrimaryDeviceClient,
  'viewport' | 'inventory' | 'openViewport' | 'viewportControl' | 'viewportInput' | 'viewportDisplay' | 'closeViewport' | 'viewportStream'>
  & Partial<Pick<PrimaryDeviceClient, 'viewportFiles' | 'viewportFilesBegin' | 'viewportFilesEnd' |
    'viewportFilesFinish' | 'viewportFileUpload' | 'viewportFileDownload' | 'viewportOpenChat' | 'viewportOpenChatPanel'>>;

/** What the console's status adds while the viewer shows the primary device. */
export interface PrimaryDeviceDisplayStatus {
  display: 'primary-device';
  /** showing: the account is being brought to the front and proved; busy: another device step runs. */
  deviceState: ViewportSession['state'] | 'opening';
  deviceDetail: string | null;
  deviceControl: boolean;
}

/** KeyboardEvent.code → Linux evdev code. Keys not listed are not sent. */
const EVDEV: Readonly<Record<string, number>> = (() => {
  const map: Record<string, number> = {
    Escape: 1, Minus: 12, Equal: 13, Backspace: 14, Tab: 15, BracketLeft: 26, BracketRight: 27, Enter: 28,
    ControlLeft: 29, Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43, Comma: 51, Period: 52,
    Slash: 53, ShiftRight: 54, NumpadMultiply: 55, AltLeft: 56, Space: 57, CapsLock: 58, NumpadSubtract: 74,
    NumpadAdd: 78, NumpadDecimal: 83, NumpadEnter: 96, ControlRight: 97, NumpadDivide: 98, AltRight: 100,
    Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109,
    Insert: 110, Delete: 111, BrowserBack: 158
  };
  [...'1234567890'].forEach((d, i) => { map[`Digit${d}`] = 2 + i; });
  const rows: Array<[string, number]> = [['QWERTYUIOP', 16], ['ASDFGHJKL', 30], ['ZXCVBNM', 44]];
  for (const [letters, first] of rows) [...letters].forEach((l, i) => { map[`Key${l}`] = first + i; });
  for (let f = 1; f <= 10; f++) map[`F${f}`] = 58 + f;
  map.F11 = 87;
  map.F12 = 88;
  const keypad: Array<[string, number]> = [['7', 71], ['8', 72], ['9', 73], ['4', 75], ['5', 76], ['6', 77], ['1', 79], ['2', 80], ['3', 81], ['0', 82]];
  for (const [digit, code] of keypad) map[`Numpad${digit}`] = code;
  return map;
})();
const KEY_BACK = 158;
const KEY_LEFTCTRL = 29;
const KEY_LEFTSHIFT = 42;
const KEY_LEFTALT = 56;
const KEY_C = 46;
const KEY_V = 47;
/** Ctrl, Shift, Alt (left and right) and Caps Lock: never held on the device. */
const MODIFIER_KEYS: ReadonlySet<number> = new Set([29, 42, 54, 56, 58, 97, 100]);
/** Backspace, Home, Up, Left, Right, End, Down, Delete: Android takes Ctrl for a word and Alt for a line. */
const EDITING_MOVES: ReadonlySet<number> = new Set([14, 102, 103, 105, 106, 107, 108, 111]);
/** The browser's modifier bits (keyModifiers in the console client). */
const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;
/** Keys that type a character: the main block, Space, and the keypad's digits and operators. */
const typesCharacter = (code: number) => (code >= 2 && code <= 13) || (code >= 16 && code <= 27) || (code >= 30 && code <= 41)
  || (code >= 43 && code <= 53) || code === 55 || code === 57 || (code >= 71 && code <= 83) || code === 98;
/** A wheel notch in pixels, as browsers report it. */
const WHEEL_NOTCH = 100;
const LONG_PRESS_MS = 650;
/** A window being dragged sends many sizes: the device gets the one it settles on. */
const DISPLAY_SETTLE_MS = 400;
/**
 * After a new size, pointer input waits for a frame of another size than the one on screen (the old frame
 * maps elsewhere), at most this long. A sidecar may apply another size than asked: the same size in dp at
 * Android's own density, which it never changes.
 */
const DISPLAY_FRAME_WAIT_MS = 4_000;
/** Android lays out in dp; at this density one dp is one pixel. */
const BASE_DENSITY = 160;
/** Older sidecars omit density. Keep the existing sizing for those installations. */
const DEFAULT_DEVICE_DENSITY = 320;
/** 600 dp for WhatsApp's tablet layout and 88 dp for Android system bars. */
const TABLET_MIN_DP = 688;

/** Down to an even number: the device's video planes want even sides, and the budget is never overshot. */
const even = (value: number) => 2 * Math.floor(value / 2);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * The sidecar scales the request to Android's fixed density and caps the pixel area.
 * The budget at that density determines how wide a tablet layout can be.
 * Keep the requested aspect where it fits.
 * Never set Android density while resizing a session.
 */
export function deviceDisplayFor(viewport: WhatsAppWebViewport, density = DEFAULT_DEVICE_DENSITY): ViewportDisplayRequest {
  const { minSide, maxSide, maxPixels, minDensity, maxDensity } = VIEWPORT_DISPLAY_LIMITS;
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));
  const compact = viewport.layout === 'phone' || (viewport.layout !== 'desktop' && width <= WHATSAPP_WEB_COMPACT_BREAKPOINT);
  const tabletPixels = TABLET_MIN_DP * density / BASE_DENSITY;
  const maxRatio = Math.max(1, Math.min(maxPixels / tabletPixels ** 2, maxSide / tabletPixels));
  const ratio = clamp(width / height, 1 / maxRatio, maxRatio);
  const phoneScale = Math.min(1, 560 / width);
  const cssWidth = compact ? width * phoneScale : Math.max(width, TABLET_MIN_DP * Math.max(1, ratio));
  const cssHeight = compact ? height * phoneScale : cssWidth / ratio;
  const scale = Math.min(compact ? 2 : 1, maxDensity / BASE_DENSITY,
    Math.sqrt(maxPixels / (cssWidth * cssHeight)), maxSide / cssWidth, maxSide / cssHeight);
  return {
    width: clamp(even(cssWidth * scale), minSide, maxSide),
    height: clamp(even(cssHeight * scale), minSide, maxSide),
    density: clamp(Math.round(BASE_DENSITY * scale), minDensity, maxDensity)
  };
}

const sameDisplay = (a: ViewportDisplayRequest | null, b: ViewportDisplayRequest | null) =>
  a !== null && b !== null && a.width === b.width && a.height === b.height && a.density === b.density;

export function evdevCode(code: string | undefined): number | null {
  const value = code ? EVDEV[code] : undefined;
  return value !== undefined && viewportKeyAllowed(value) ? value : null;
}

/**
 * A key as the device gets it: pressed and released at once inside its modifiers, as the web viewer sends
 * a key with its modifier bits; the browser's own repeat repeats it. Nothing stays held on the device, so
 * a Shift, Caps Lock or AltGr never changes what is typed next. Characters come as text (insertText), in
 * whatever layout the operator's keyboard has: a character key reaches the device only as a shortcut
 * (Ctrl or Cmd, by the letter it shows: select all, cut, undo). Ctrl+C and Ctrl+V are the browser's copy
 * and paste (the operator's clipboard), not Android's. On the editing moves Alt (Option) is a word and
 * Cmd a line, as on a Mac; Android takes Ctrl for a word and Alt for a line.
 */
export function deviceKeyChord(input: Pick<EngineInput, 'type' | 'key' | 'code' | 'modifiers'>): ViewportInput[] {
  let code = evdevCode(input.code);
  // The keypad without Num Lock moves the cursor: the key it names (Home, ArrowUp) is meant.
  if (code !== null && typesCharacter(code) && input.key && input.key.length > 1) code = evdevCode(input.key) ?? code;
  if (input.type !== 'down' || code === null || MODIFIER_KEYS.has(code)) return [];
  const bits = input.modifiers ?? 0;
  const held: number[] = [];
  if (typesCharacter(code)) {
    // Ctrl+Alt is AltGr typing a character, which comes as text.
    if (!(bits & (MODIFIER.ctrl | MODIFIER.meta)) || bits & MODIFIER.alt) return [];
    if (input.key && /^[a-z]$/i.test(input.key)) code = evdevCode(`Key${input.key.toUpperCase()}`) ?? code;
    if (code === KEY_C || code === KEY_V) return [];
    held.push(KEY_LEFTCTRL);
  } else if (EDITING_MOVES.has(code)) {
    if (bits & (MODIFIER.ctrl | MODIFIER.alt)) held.push(KEY_LEFTCTRL);
    if (bits & MODIFIER.meta) held.push(KEY_LEFTALT);
  } else {
    if (bits & (MODIFIER.ctrl | MODIFIER.meta)) held.push(KEY_LEFTCTRL);
    if (bits & MODIFIER.alt) held.push(KEY_LEFTALT);
  }
  if (bits & MODIFIER.shift) held.push(KEY_LEFTSHIFT);
  return [
    ...held.map((key) => ({ kind: 'key' as const, code: key, pressed: true })),
    { kind: 'key', code, pressed: true },
    { kind: 'key', code, pressed: false },
    ...[...held].reverse().map((key) => ({ kind: 'key' as const, code: key, pressed: false }))
  ];
}

export class PrimaryDeviceViewportUnavailableError extends Error {
  readonly statusCode = 403;
  constructor(what: string) { super(`${what} is not available on the primary device's display.`); }
}

/**
 * The console's viewer on the primary device's display, in place of WhatsApp Web: frames come from
 * the device sidecar (which captures Waydroid's Wayland display), touches and keys go back to it.
 * The sidecar proves the account on the display before frames flow and stops them while its own
 * steps run. Control here is control there: it holds the device, so the sidecar's steps wait.
 */
export class PrimaryDeviceViewportEngine implements WhatsAppWebEngine {
  readonly media = false;
  readonly instance = null;
  private rawVideo = false;
  private androidFiles = false;
  private androidNavigation = false;
  private androidNavigationPanels = false;
  private fileScope = new AbortController();
  private downloads: WhatsAppWebFilesStatus['downloads'] = [];

  get canOpenChat(): boolean {
    return this.androidNavigation && this.proved();
  }

  get canOpenPanels(): boolean {
    return this.canOpenChat && this.androidNavigationPanels && !!this.device.viewportOpenChatPanel;
  }

  get canTransferFiles(): boolean {
    return this.androidFiles && this.proved();
  }

  get mediaSession(): string | null {
    return this.rawVideo && this.session?.state === 'shown' ? this.session.id : null;
  }
  private session: ViewportSession | null = null;
  private stopStream: (() => void) | null = null;
  private closed = false;
  private epoch = 0;
  private width = 720;
  private height = 1600;
  private lastPoint: { x: number; y: number } | null = null;
  private pointerDown = false;
  private wheel = 0;
  private wheelPoint = { x: 0.5, y: 0.5 };
  private scrolling: Promise<unknown> | null = null;
  /** Requests to the sidecar in the order they were issued. */
  private chain: Promise<unknown> = Promise.resolve();
  private wantControl = false;
  // Only an explicit request during an account check should resume on "shown".
  // An idle or preempted viewer waits for fresh input before holding the device again.
  private pendingControl = false;
  /** The display the viewers' box asks for, the one the sidecar has, and the one being sent. */
  private wantedDisplay: ViewportDisplayRequest | null = null;
  private sentDisplay: ViewportDisplayRequest | null = null;
  private displayTimer: NodeJS.Timeout | undefined;
  private sendingDisplay: Promise<void> | null = null;
  /** The host cannot resize: the display keeps its size and the box shows it scaled. */
  private fixedSize = false;
  private density = DEFAULT_DEVICE_DENSITY;
  /** Pointer input waits for a frame of this size, until the deadline. */
  private awaitingFrame: { from: { width: number; height: number }; width: number; height: number; until: number } | null = null;

  constructor(private readonly device: PrimaryDeviceViewportClient, private readonly number: string, private readonly host: EngineHost) {}

  get isOpen(): boolean {
    return !this.closed && this.session !== null && this.session.state !== 'failed';
  }

  url(): string | null {
    return null;
  }

  onWhatsAppWeb(): boolean {
    return false;
  }

  status(): PrimaryDeviceDisplayStatus {
    return {
      display: 'primary-device',
      deviceState: this.session?.state ?? 'opening',
      deviceDetail: this.session?.detail ?? null,
      deviceControl: this.session?.control ?? false
    };
  }

  /** The sidecar proved the account on the display, and nothing has run on the device since. */
  proved(): boolean {
    return this.session?.state === 'shown';
  }

  async open(viewport: ViewportPatch): Promise<void> {
    if (this.closed) throw new Error('The primary device display closed.');
    // A host without the resizable Weston backend keeps the display's size; the box shows it scaled.
    const status = await this.device.viewport(true).catch(() => this.device.viewport().catch(() => null));
    this.fixedSize = status?.resizable !== true;
    this.rawVideo = status?.video === true;
    this.androidFiles = status?.files === true;
    this.androidNavigation = status?.navigation === true;
    this.androidNavigationPanels = status?.navigationPanels === true;
    this.density = status?.density ?? DEFAULT_DEVICE_DENSITY;
    this.wantDisplay(viewport);
    const session = await this.device.openViewport(this.number);
    if (this.closed) {
      await this.device.closeViewport(session.id).catch(() => undefined);
      throw new Error('The primary device display closed.');
    }
    this.session = session;
    // The viewers' size goes first: the sidecar puts it on the device as the stream starts.
    await this.flushDisplay();
    this.stopStream = this.device.viewportStream(session.id, (type, payload) => this.receive(session.id, type, payload), (error) => {
      if (this.closed || this.session?.id !== session.id) return;
      this.closed = true;
      this.clearFileScope();
      this.session = null;
      this.host.failed(error ? `The primary device display stopped: ${error.message}` : 'The primary device display closed.');
    });
    if (this.wantControl) await this.syncControl();
    this.host.changed();
  }

  private receive(id: string, type: number, payload: Buffer): void {
    if (this.closed || this.session?.id !== id) return;
    if (type === VIEWPORT_MESSAGE.frame && payload.length > 8) {
      if (this.session.state === 'failed') return;
      this.width = payload.readUInt16LE(4) || this.width;
      this.height = payload.readUInt16LE(6) || this.height;
      const waiting = this.awaitingFrame;
      if (waiting && ((waiting.width === this.width && waiting.height === this.height)
        || waiting.from.width !== this.width || waiting.from.height !== this.height)) this.awaitingFrame = null;
      this.host.frame({ data: payload.subarray(8).toString('base64'), width: this.width, height: this.height });
    } else if (type === VIEWPORT_MESSAGE.clipboard) {
      this.host.clipboard(payload.toString('utf8'));
    } else if (type === VIEWPORT_MESSAGE.link) {
      if (this.session.control && this.session.state === 'shown' && payload.length <= 2048) this.host.link(payload.toString('utf8'));
    } else if (type === VIEWPORT_MESSAGE.session) {
      let parsed: ViewportSession;
      try {
        parsed = viewportSessionSchema.parse(JSON.parse(payload.toString('utf8')));
      } catch {
        return;
      }
      const before = this.session;
      this.session = parsed;
      if (this.pendingControl && parsed.state === 'shown') {
        this.pendingControl = false;
        if (this.wantControl && !parsed.control) void this.syncControl();
      }
      if (before?.control && !parsed.control) this.clearFileScope();
      if (before?.state === 'shown' && parsed.state !== 'shown') this.host.surfaceChanged();
      if (parsed.state === 'failed') this.host.error(parsed.detail ?? 'The primary device display stopped.');
      if (before?.state !== parsed.state || before?.control !== parsed.control) this.host.changed();
    }
  }

  /** Proves the account again: a new session on the device. */
  async reload(): Promise<void> {
    const old = this.session;
    this.stopStream?.();
    this.stopStream = null;
    this.pendingControl = false;
    this.session = null;
    if (old) await this.device.closeViewport(old.id).catch(() => undefined);
    this.sentDisplay = null;
    await this.open({});
  }

  /** The viewers' box changed size: the device follows once it settles. */
  async setViewport(viewport: ViewportPatch): Promise<void> {
    if (!this.wantDisplay(viewport) || !this.session) return;
    clearTimeout(this.displayTimer);
    this.displayTimer = setTimeout(() => { void this.flushDisplay(); }, DISPLAY_SETTLE_MS);
    this.displayTimer.unref?.();
  }

  /** True when the box asks for another display than the one wanted so far. */
  private wantDisplay(viewport: ViewportPatch): boolean {
    if (this.fixedSize || !viewport.width || !viewport.height) return false;
    const next = deviceDisplayFor({ width: viewport.width, height: viewport.height, ...(viewport.layout ? { layout: viewport.layout } : {}) }, this.density);
    if (sameDisplay(next, this.wantedDisplay)) return false;
    this.wantedDisplay = next;
    return true;
  }

  /** Sends the wanted display, one request at a time; sizes wanted meanwhile follow. */
  private async flushDisplay(): Promise<void> {
    clearTimeout(this.displayTimer);
    if (this.sendingDisplay) return this.sendingDisplay;
    this.sendingDisplay = (async () => {
      while (!this.closed && !this.fixedSize && this.session && this.wantedDisplay && !sameDisplay(this.wantedDisplay, this.sentDisplay)) {
        const display = this.wantedDisplay;
        const session = this.session;
        try {
          await this.device.viewportDisplay(session.id, display);
          this.sentDisplay = display;
          if (display.width !== this.width || display.height !== this.height) {
            this.awaitingFrame = {
              from: { width: this.width, height: this.height },
              width: display.width,
              height: display.height,
              until: Date.now() + DISPLAY_FRAME_WAIT_MS
            };
          }
        } catch (error) {
          if (error instanceof PrimaryDeviceRequestError && error.code === 'fixed-size') this.fixedSize = true;
          else this.host.error(`The primary device display could not change its size: ${(error as Error).message}`);
          return;
        }
      }
    })().finally(() => { this.sendingDisplay = null; });
    return this.sendingDisplay;
  }

  /** A new size is on its way: the frame on screen no longer maps to the device. */
  private pointerHeld(): boolean {
    if (!this.awaitingFrame) return false;
    if (Date.now() < this.awaitingFrame.until) return true;
    this.awaitingFrame = null;
    return false;
  }

  layout(_running: boolean): EngineLayout {
    return { compactLayout: 'desktop', chatOpen: false, backAvailable: false, navAvailable: false };
  }

  /**
   * A new control epoch. The console sets its controller before it calls this: with one, the
   * sidecar holds the device for it; without, the device is let go.
   */
  async control(epoch: number): Promise<void> {
    const changed = this.epoch !== epoch;
    this.epoch = epoch;
    this.pendingControl = false;
    if (changed) {
      this.clearFileScope();
      if (this.androidFiles && this.session?.control) await this.device.viewportFilesEnd?.(this.session.id).catch(() => undefined);
    }
    if (this.epoch !== epoch) return;
    this.pointerDown = false;
    this.wheel = 0;
    this.wantControl = this.host.controllerViewerId() !== null;
    await this.syncControl();
  }

  private syncControl(retryLateReply = true): Promise<void> {
    const run = this.chain.then(async () => {
      const session = this.session;
      if (!session || this.closed) return;
      const epoch = this.epoch;
      this.pendingControl = false;
      try {
        if (this.wantControl) {
          if (session.state !== 'shown') {
            this.pendingControl = session.state === 'showing' || session.state === 'busy';
            return;
          }
          // Another viewer may take over: lift whatever the previous one held.
          if (session.control) await this.device.viewportInput(session.id, [{ kind: 'release' }]);
          else this.session = await this.device.viewportControl(session.id, true);
        } else if (session.control) {
          this.session = await this.device.viewportControl(session.id, false);
        }
      } catch (error) {
        if (this.closed || this.session?.id !== session.id || epoch !== this.epoch) return;
        // The control response and session notifications travel on separate connections.
        if (this.wantControl && error instanceof PrimaryDeviceRequestError && error.code === 'not-shown') {
          if (retryLateReply && this.session !== session && this.session.state === 'shown') {
            if (!this.session.control) void this.syncControl(false);
          } else {
            this.pendingControl = true;
          }
        } else {
          this.host.error((error as Error).message);
        }
      }
      this.host.changed();
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  async input(epoch: number, input: EngineInput): Promise<{ accepted: boolean; text?: string }> {
    if (epoch !== this.epoch || this.session?.state !== 'shown') return { accepted: false };
    if (!this.session.control) {
      // The sidecar lets go of the device after a few idle minutes; the console's controller takes it again on its next input.
      if (!this.wantControl) return { accepted: false };
      await this.syncControl();
      if (epoch !== this.epoch || !this.session?.control || this.session.state !== 'shown') return { accepted: false };
    }
    if ((input.kind === 'touch' || input.kind === 'mouse' || input.kind === 'wheel') && this.pointerHeld()) {
      // The host lifted every touch as it resized; until the new frame shows, points map onto the old one.
      this.pointerDown = false;
      return { accepted: true };
    }
    const events = this.translate(input);
    if (events === null) return { accepted: false };
    if (events.length === 0) return { accepted: true };
    return this.send(epoch, events);
  }

  private send(epoch: number, events: ViewportInput[]): Promise<{ accepted: boolean }> {
    const run = this.chain.then(async () => {
      const session = this.session;
      if (epoch !== this.epoch || !session?.control) return { accepted: false };
      return this.device.viewportInput(session.id, events);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private fraction(x: number | undefined, y: number | undefined): { x: number; y: number } | null {
    if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
      x: Math.min(1, Math.max(0, x / this.width)),
      y: Math.min(1, Math.max(0, y / this.height))
    };
  }

  /** Console input → device events; null refuses it, [] accepts it without effect. */
  private translate(input: EngineInput): ViewportInput[] | null {
    switch (input.kind) {
      case 'touch': {
        if (input.type === 'cancel') {
          this.pointerDown = false;
          return [{ kind: 'release' }];
        }
        if (input.type === 'end') {
          if (!this.pointerDown) return [];
          this.pointerDown = false;
          const moves = (input.samples ?? []).map((sample) => this.fraction(sample.x, sample.y)).filter((p): p is { x: number; y: number } => p !== null);
          const last = moves.at(-1) ?? this.lastPoint ?? { x: 0.5, y: 0.5 };
          return [...moves.map((p) => ({ kind: 'touch' as const, action: 'move' as const, ...p })), { kind: 'touch', action: 'up', ...last }];
        }
        const point = this.fraction(input.x, input.y);
        if (!point) return null;
        this.lastPoint = point;
        if (input.type === 'start') {
          this.pointerDown = true;
          return [{ kind: 'touch', action: 'down', ...point }];
        }
        if (input.type === 'move') return this.pointerDown ? [{ kind: 'touch', action: 'move', ...point }] : [];
        if (input.type === 'context') {
          // The browser recognised a long press; WhatsApp's menu comes from holding the touch.
          this.pointerDown = false;
          void this.longPress(point);
          return [];
        }
        return null;
      }
      case 'mouse': {
        const point = this.fraction(input.x, input.y);
        if (!point) return null;
        if (input.button === 'right') {
          if (input.type === 'down') void this.longPress(point);
          return [];
        }
        if (input.button === 'middle') return [];
        this.lastPoint = point;
        if (input.type === 'down') {
          this.pointerDown = true;
          return [{ kind: 'touch', action: 'down', ...point }];
        }
        if (input.type === 'move') return this.pointerDown && (input.buttons ?? 0) & 1 ? [{ kind: 'touch', action: 'move', ...point }] : [];
        if (input.type === 'up') {
          if (!this.pointerDown) return [];
          this.pointerDown = false;
          return [{ kind: 'touch', action: 'up', ...point }];
        }
        return [];
      }
      case 'wheel': {
        const point = this.fraction(input.x, input.y);
        if (!point) return null;
        this.wheel += input.deltaY ?? 0;
        this.wheelPoint = point;
        void this.flushWheel();
        return [];
      }
      case 'key':
        return deviceKeyChord(input);
      case 'insertText':
        return input.text ? [{ kind: 'text', text: input.text.slice(0, 20_000) }] : [];
      case 'copySelection':
        // Android copies the selection; the text comes back as a clipboard event.
        return [
          { kind: 'key', code: KEY_LEFTCTRL, pressed: true }, { kind: 'key', code: KEY_C, pressed: true },
          { kind: 'key', code: KEY_C, pressed: false }, { kind: 'key', code: KEY_LEFTCTRL, pressed: false }
        ];
      case 'compactBack':
        return [{ kind: 'key', code: KEY_BACK, pressed: true }, { kind: 'key', code: KEY_BACK, pressed: false }];
      case 'compactNav':
        return [];
      default:
        return null;
    }
  }

  private async longPress(point: { x: number; y: number }): Promise<void> {
    const epoch = this.epoch;
    await this.send(epoch, [{ kind: 'touch', action: 'down', ...point }]).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, LONG_PRESS_MS));
    await this.send(epoch, [{ kind: 'touch', action: 'up', ...point }]).catch(() => undefined);
  }

  /** Wheel turns become swipes of whole notches; turns made while one runs join the next. */
  private async flushWheel(): Promise<void> {
    if (this.scrolling) return;
    while (Math.abs(this.wheel) >= WHEEL_NOTCH / 2) {
      const steps = Math.max(-10, Math.min(10, Math.round(this.wheel / WHEEL_NOTCH) || Math.sign(this.wheel)));
      this.wheel = 0;
      this.scrolling = this.send(this.epoch, [{ kind: 'scroll', ...this.wheelPoint, steps }]).catch(() => undefined);
      await this.scrolling;
      this.scrolling = null;
    }
  }

  async action(epoch: number | null, key: string, action: EngineAction): Promise<unknown> {
    if (action.action === 'open-chat-panel') {
      const session = this.session;
      if (!this.canOpenChat || !session?.control || this.host.controllerViewerId() !== key ||
          epoch !== this.epoch || action.expectedWid !== this.number) {
        throw new PrimaryDeviceViewportUnavailableError('Chat navigation');
      }
      let result: { reached: string };
      if (this.canOpenPanels && this.device.viewportOpenChatPanel) {
        const target = viewportChatTargetSchema.parse({ chatId: action.chatId, panel: action.panel, title: action.primaryTitle });
        result = await this.device.viewportOpenChatPanel(session.id, target);
      } else {
        const number = /^([1-9]\d{6,14})@(s\.whatsapp\.net|c\.us)$/.exec(action.chatId)?.[1];
        if (!number || action.panel !== 'chat' || !this.device.viewportOpenChat) {
          throw new PrimaryDeviceViewportUnavailableError('This chat panel');
        }
        result = await this.device.viewportOpenChat(session.id, number);
      }
      if (epoch !== this.epoch || this.session?.id !== session.id || !this.proved()) throw new PrimaryDeviceViewportUnavailableError('Chat navigation');
      return { accepted: true, reached: result.reached };
    }
    const sessionId = this.requireFiles(key);
    if (action.action !== 'drop' || !this.device.viewportFilesBegin || epoch !== this.epoch) {
      throw new PrimaryDeviceViewportUnavailableError('This viewer action');
    }
    const result = await this.device.viewportFilesBegin(sessionId);
    if (this.requireFiles(key) !== sessionId || epoch !== this.epoch) throw new PrimaryDeviceViewportUnavailableError('File transfer');
    return result;
  }

  forgetViewer(_key: string): void {}

  filesStatus(): WhatsAppWebFilesStatus | undefined {
    return this.canTransferFiles ? { chooser: null, downloads: this.downloads, error: null } : undefined;
  }

  filesControlChanged(): void {}

  async refreshFiles(viewerId: string): Promise<WhatsAppWebFilesStatus> {
    const id = this.requireFiles(viewerId);
    const scope = this.fileScope;
    const items = await this.device.viewportFiles?.(id);
    if (scope.signal.aborted || this.requireFiles(viewerId) !== id || !items) {
      throw new PrimaryDeviceViewportUnavailableError('File transfer');
    }
    this.downloads = items.map(item => ({ ...item, viewerId, ready: true, bytes: 0 }));
    return { chooser: null, downloads: this.downloads, error: null };
  }

  async uploadFile(viewerId: string, requestId: string, filename: string, body: Readable): Promise<void> {
    if (!this.device.viewportFileUpload) throw new PrimaryDeviceViewportUnavailableError('File transfer');
    const id = this.requireFiles(viewerId);
    await this.device.viewportFileUpload(id, requestId, filename, body, this.fileScope.signal);
  }

  async finishFiles(viewerId: string, requestId: string, cancel: boolean): Promise<void> {
    if (!this.device.viewportFilesFinish) throw new PrimaryDeviceViewportUnavailableError('File transfer');
    await this.device.viewportFilesFinish(this.requireFiles(viewerId), requestId, cancel);
  }

  async downloadFile(viewerId: string, id: string): Promise<{ name: string; body: Readable }> {
    if (!this.device.viewportFileDownload) throw new PrimaryDeviceViewportUnavailableError('File transfer');
    const session = this.requireFiles(viewerId);
    const file = this.downloads.find(item => item.viewerId === viewerId && item.id === id);
    if (!file) throw new PrimaryDeviceViewportUnavailableError('Download');
    const body = await this.device.viewportFileDownload(session, id, this.fileScope.signal);
    return { name: file.name, body };
  }

  private requireFiles(viewerId: string): string {
    if (!this.canTransferFiles || !this.session?.control || this.host.controllerViewerId() !== viewerId) {
      throw new PrimaryDeviceViewportUnavailableError('File transfer');
    }
    return this.session.id;
  }

  private clearFileScope(): void {
    this.fileScope.abort();
    this.fileScope = new AbortController();
    this.downloads = [];
  }

  async setPermissions(_granted: readonly unknown[]): Promise<void> {}

  async region(): Promise<{ x: number; y: number; width: number; height: number }> {
    return { x: 0, y: 0, width: this.width, height: this.height };
  }

  /** WhatsApp Web's account id; the device proves its account another way (see proved()). */
  async account(): Promise<string | null> {
    return null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearFileScope();
    clearTimeout(this.displayTimer);
    const session = this.session;
    this.session = null;
    this.stopStream?.();
    this.stopStream = null;
    if (session) await this.device.closeViewport(session.id).catch(() => undefined);
  }
}
