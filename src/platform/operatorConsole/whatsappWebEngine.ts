import type { Readable } from 'node:stream';
import type { Browser, CDPSession, Page, Permission } from 'puppeteer';
import { z } from 'zod';
import { attachViewerEvents } from './whatsappWebBrowserEvents';
import { attachWhatsAppWebClipboard } from './whatsappWebClipboard';
import { WhatsAppWebCompactAdapter, type CompactLayoutHealth } from './whatsappWebCompact';
import { WhatsAppWebFiles, type WhatsAppWebFilesStatus } from './whatsappWebFiles';
import { whatsAppWebKeyPayload } from './whatsappWebKeyboard';
import { planRemoteMouse, type RemoteMouseState } from './whatsappWebMouse';
import { copyClipboardImage, copyFormatted, pasteFormatted, WhatsAppWebSemantics } from './whatsappWebPageTools';
import { browserViewportForDisplay, type WhatsAppWebViewport } from './whatsappWebViewport';
import { openWhatsAppWebChat } from '../transport/whatsappWebNavigation';
import type { ViewerAction } from '../../../packages/web-viewer-protocol/src';

/**
 * The WhatsApp Web engine: everything that touches the browser. The session service (core)
 * decides who may act; the engine performs page effects and reports what the page does.
 *
 * Every effect that comes from a viewer carries the control epoch it was issued under. The core
 * starts a new epoch whenever control changes, and the engine refuses an effect from an older
 * epoch immediately before each page call, so input or an action that was in flight when control
 * changed never reaches the page.
 *
 * This module imports nothing from the console, so the viewer sidecar can host the same engine.
 */
export const WHATSAPP_WEB_ORIGIN = 'https://web.whatsapp.com';
const SCREENCAST_OPTIONS = { format: 'jpeg' as const, quality: 72, everyNthFrame: 1 };
export const DEFAULT_VIEWPORT = { width: 1280, height: 900 };

export type ViewportPatch = Partial<WhatsAppWebViewport>;
export type EngineInput = {
  kind: 'touch' | 'mouse' | 'wheel' | 'key' | 'insertText' | 'copySelection' | 'compactNav' | 'compactBack';
  type?: string | undefined; elapsed?: number | undefined;
  samples?: { x: number; y: number; elapsed: number }[] | undefined;
  x?: number | undefined; y?: number | undefined; button?: 'left' | 'middle' | 'right' | 'none' | undefined;
  buttons?: number | undefined; clickCount?: number | undefined; deltaX?: number | undefined; deltaY?: number | undefined;
  key?: string | undefined; code?: string | undefined; text?: string | undefined; modifiers?: number | undefined;
};
export type EngineAction =
  | Extract<ViewerAction, { action: 'open-chat-panel' }>
  | { action: 'tree' } | { action: 'focus' | 'activate'; id: string } | { action: 'copy' } | { action: 'image' }
  | { action: 'paste'; text: string; html: string } | { action: 'screenshot' }
  | { action: 'location'; id: string; point: { latitude: number; longitude: number; accuracy: number } | null }
  | { action: 'drop'; x: number; y: number };

/** What the engine tells the core. Nothing here names a viewer or a person. */
export interface EngineHost {
  frame(frame: { data: string; width: number; height: number }): void;
  /** The browser is gone; the engine is closed. */
  failed(message: string): void;
  /** Something went wrong that the viewer should show, but the browser runs on. */
  error(message: string): void;
  changed(): void;
  /** A popup replaced the page: earlier frames and location requests no longer apply. */
  surfaceChanged(): void;
  clipboard(text: string): void;
  link(url: string): void;
  location(id: string): void;
  notification(action: 'show' | 'close', id: string): void;
  /** The screencast restarted: media viewers must reopen their display. */
  displayReset(): Promise<void>;
  /** Only while files still live in the engine's process (protocol 1): the viewer that controls. */
  controllerViewerId(): string | null;
}

export interface EngineLayout {
  compactLayout: 'desktop' | 'loading' | 'active' | 'unavailable';
  chatOpen: boolean;
  backAvailable: boolean;
  navAvailable: boolean;
}

/** What the core may ask of an engine, in this process or in the viewer sidecar. */
export interface WhatsAppWebEngine {
  /** Media devices, display shares and notifications are available. */
  readonly media: boolean;
  /** The viewer sidecar's browser instance, for media peers; null for a local Chromium. */
  readonly instance: string | null;
  readonly isOpen: boolean;
  url(): string | null;
  onWhatsAppWeb(): boolean;
  open(viewport: ViewportPatch): Promise<void>;
  reload(): Promise<void>;
  setViewport(viewport: ViewportPatch): Promise<void>;
  layout(running: boolean): EngineLayout;
  control(epoch: number): Promise<void>;
  input(epoch: number, input: EngineInput): Promise<{ accepted: boolean; text?: string }>;
  action(epoch: number | null, key: string, action: EngineAction): Promise<unknown>;
  forgetViewer(key: string): void;
  filesStatus(): WhatsAppWebFilesStatus | undefined;
  filesControlChanged(): void;
  uploadFile(viewerId: string, requestId: string, filename: string, body: Readable): Promise<void>;
  finishFiles(viewerId: string, requestId: string, cancel: boolean): Promise<void>;
  downloadFile(viewerId: string, id: string): Promise<{ name: string; body: Readable }>;
  setPermissions(granted: Permission[]): Promise<void>;
  region(): Promise<{ x: number; y: number; width: number; height: number }>;
  account(): Promise<string | null>;
  close(): Promise<void>;
}

export interface AttachOptions {
  browser: Browser;
  page: Page;
  host: EngineHost;
  media: boolean;
  instance?: string | null | undefined;
  /** Shared directory for file transfers; the system temporary directory when absent. */
  files?: string | undefined;
  /** The engine let go of the browser: it failed or is closing. */
  detached?: (() => void) | undefined;
  /** The browser closed on request. */
  closed?: (() => Promise<void>) | undefined;
}

export class StaleControlError extends Error {
  readonly statusCode = 403;
  constructor() { super('This WhatsApp viewer action is unavailable.'); }
}

export class LocalWhatsAppWebEngine implements WhatsAppWebEngine {
  private page: Page | null;
  private cdp: CDPSession | null = null;
  private closed = false;
  private failedWith: string | null = null;
  private epoch = 0;
  private surfaceChange: Promise<void> = Promise.resolve();
  private touch: { epoch: number; elapsed: number } | null = null;
  private mouse: RemoteMouseState = { buttons: 0, pressedAt: 0, ignorePressUntil: 0 };
  private mousePoint = { x: 0, y: 0 };
  private mouseQueue: Promise<void> = Promise.resolve();
  /** Press kept until its release. A split raw press highlights a chat row without opening it. */
  private pendingPress: { x: number; y: number; button: 'left' | 'middle' | 'right'; clickCount: number } | null = null;
  private currentDisplayViewport: WhatsAppWebViewport | null = null;
  private currentViewport: ReturnType<typeof browserViewportForDisplay> | null = null;
  private viewportUpdate: Promise<void> | null = null;
  private pendingViewport: { page: Page; display: WhatsAppWebViewport } | null = null;
  private compactAdapter: WhatsAppWebCompactAdapter | null = null;
  private compactHealth: CompactLayoutHealth = { state: 'loading', chatOpen: false, navAvailable: false };
  private compactUnavailable = false;
  private files: WhatsAppWebFiles | null = null;
  private filesCleanup: Promise<void> = Promise.resolve();
  private semantics = new WhatsAppWebSemantics();
  private semanticKeys = new Map<string, object>();
  private permissionRun: Promise<void> = Promise.resolve();
  private readonly browser: Browser;
  private readonly host: EngineHost;
  readonly media: boolean;
  readonly instance: string | null;

  private constructor(private readonly options: AttachOptions) {
    this.browser = options.browser;
    this.page = options.page;
    this.host = options.host;
    this.media = options.media;
    this.instance = options.instance ?? null;
  }

  /** An engine for a browser that is already open on this page. Call open() next. */
  static attach(options: AttachOptions): LocalWhatsAppWebEngine {
    return new LocalWhatsAppWebEngine(options);
  }

  get isOpen(): boolean { return !this.closed && this.page !== null; }
  url(): string | null { return this.page?.url() ?? null; }
  onWhatsAppWeb(): boolean {
    const url = this.page?.url();
    try { return Boolean(url) && new URL(url!).origin === WHATSAPP_WEB_ORIGIN; } catch { return false; }
  }

  /** Opens WhatsApp Web at this display size and starts the screencast. */
  async open(viewport: ViewportPatch): Promise<void> {
    const { browser } = this;
    const page = this.page!;
    browser.on('disconnected', () => this.fail('WhatsApp Web disconnected unexpectedly. Close and reopen the window to restart it.'));
    page.on('error', () => this.fail('WhatsApp Web crashed. Close and reopen the window to restart it.'));
    page.on('close', () => this.fail('WhatsApp Web closed unexpectedly. Close and reopen the window to restart it.'));
    if (this.media) {
      await browser.defaultBrowserContext().overridePermissions(WHATSAPP_WEB_ORIGIN, []);
      page.on('popup', popup => { if (popup) this.watchPopup(page, popup); });
    }
    await configureWhatsAppWebUserAgent(page, browser);
    this.compactHealth = { state: 'loading', chatOpen: false, navAvailable: false };
    this.compactUnavailable = false;
    this.compactAdapter = await WhatsAppWebCompactAdapter.install(page, (health) => {
      if (this.page !== page) return;
      const unavailable = health.state === 'unavailable';
      const layoutChanged = unavailable !== this.compactUnavailable && health.state !== 'loading';
      this.compactHealth = health;
      if (health.state !== 'loading') this.compactUnavailable = unavailable;
      if (layoutChanged) void this.setViewport(this.currentDisplayViewport ?? DEFAULT_VIEWPORT).then(() => this.host.changed()).catch(() => undefined);
      else this.host.changed();
    }).catch(() => {
      this.compactUnavailable = true;
      this.compactHealth = { state: 'unavailable', chatOpen: false, navAvailable: false };
      return null;
    });
    await this.setViewport(viewport);
    let failure: unknown = null;
    await page.goto(WHATSAPP_WEB_ORIGIN, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => { failure = error; });
    if (this.page !== page) throw new Error(this.failedWith ?? (failure ? errorMessage(failure) : 'WhatsApp Web stopped during startup.'));
    if (failure) this.host.error(errorMessage(failure));
    await this.startScreencast(page);
    if (this.page !== page) throw new Error(this.failedWith ?? 'WhatsApp Web stopped during startup.');
  }

  async reload(): Promise<void> {
    await this.page?.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  }

  layout(running: boolean): EngineLayout {
    return {
      compactLayout: !running ? 'desktop' : this.compactUnavailable ? 'unavailable' : this.currentViewport?.deviceScaleFactor !== 2 ? 'desktop'
        : this.compactHealth.state === 'ready' ? 'active' : 'loading',
      chatOpen: running && this.compactHealth.chatOpen,
      backAvailable: running && (this.compactHealth.backAvailable ?? this.compactHealth.chatOpen),
      navAvailable: running && this.compactHealth.navAvailable
    };
  }

  filesStatus(): WhatsAppWebFilesStatus | undefined { return this.files?.status(); }
  /** Only while files still live in the engine's process: the controlling viewer changed. */
  filesControlChanged(): void { this.files?.controlChanged(); }

  /** A new control epoch. Held buttons and touches are released before this returns. */
  async control(epoch: number): Promise<void> {
    if (epoch < this.epoch) return;
    this.epoch = epoch;
    this.files?.controlChanged();
    await Promise.all([this.releaseHeldMouse(), this.cancelTouch()]);
    this.files?.controlChanged();
  }

  private current(epoch: number): boolean { return epoch === this.epoch && !this.closed; }
  private require(epoch: number): void { if (!this.current(epoch)) throw new StaleControlError(); }

  async input(epoch: number, input: EngineInput): Promise<{ accepted: boolean; text?: string }> {
    if (!this.current(epoch)) return { accepted: false };
    if (input.kind === 'compactBack') {
      if (await this.compactAdapter?.closeNavigation()) return { accepted: true };
      await this.restoreCoveringDrawers();
      const cdp = this.cdp;
      if (!cdp || !this.current(epoch)) return { accepted: false };
      const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
      try { await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }); }
      finally { await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }); }
      return { accepted: true };
    }
    if (input.kind === 'compactNav') return { accepted: await this.compactAdapter?.toggleNavigation() ?? false };
    if (input.kind === 'copySelection') {
      const text = await this.readSelectionText();
      return text ? { accepted: true, text } : { accepted: true };
    }
    if (!this.cdp || !this.page) return { accepted: false };
    if (input.kind === 'touch') return { accepted: await this.dispatchTouch(epoch, input) };
    await this.dispatchCdpInput(epoch, input);
    return { accepted: true };
  }

  /**
   * One viewer action from the viewer `key`; it also keeps that viewer's semantic snapshot apart from another's.
   * `epoch` is null only for reading the semantic tree, which any viewer may do.
   */
  async action(epoch: number | null, key: string, action: EngineAction): Promise<unknown> {
    const page = this.page;
    const cdp = this.cdp;
    const check = () => {
      if (!page || !cdp || page !== this.page || cdp !== this.cdp || this.closed || !this.media || !this.onWhatsAppWeb() ||
          (epoch !== null && epoch !== this.epoch)) throw new StaleControlError();
    };
    check();
    if (!page || !cdp) throw new Error('Viewer unavailable.');
    if (action.action === 'open-chat-panel') {
      if (epoch === null || await readWhatsAppWebWid(page) !== action.expectedWid) {
        throw new Error('The active WhatsApp account could not be verified.');
      }
      check();
      const panel = action.panel === 'search' ? 'search' : action.panel === 'chat' ? 'chat' : 'info';
      await openWhatsAppWebChat(page, action.chatId, panel, check);
      const targets: Partial<Record<typeof action.panel, string>> = {
        media: '[data-testid="media-gallery"]',
        starred: '[data-testid="block-starred-messages"]',
        privacy: '[data-testid="block-advanced-chat-privacy"]',
        security: '[data-testid="block-encryption"]',
        report: '[data-testid="block-report"]',
        lock: '[data-testid="block-chat-lock"]'
      };
      const target = targets[action.panel];
      if (!target) return { accepted: true, reached: panel };
      const control = await page.waitForSelector('[data-testid="chat-info-drawer"] ' + target, {
        visible: true, timeout: 1_500
      }).catch(() => null);
      check();
      if (!control) return { accepted: true, reached: 'info' };
      await control.evaluate(element => element.scrollIntoView({ block: 'center' }));
      check();
      // Leave consent, permissions and every native mutation to the operator.
      return { accepted: true, reached: action.panel };
    }
    if (action.action === 'location') {
      await page.evaluate(input => {
        if (location.origin === 'https://web.whatsapp.com') (window as unknown as {
          __wabpOneLocation: (id: string, point: typeof input.point) => void
        }).__wabpOneLocation(input.id, input.point);
      }, { id: action.id, point: action.point });
      return { accepted: true };
    }
    if (action.action === 'tree') return this.semantics.tree(this.semanticKey(key), cdp, check);
    if (action.action === 'focus' || action.action === 'activate') {
      return this.semantics.act(this.semanticKey(key), page, cdp, { id: action.id, action: action.action }, check);
    }
    if (action.action === 'copy') return copyFormatted(page, check);
    if (action.action === 'paste') { await pasteFormatted(page, { text: action.text, html: action.html }, check); return { accepted: true }; }
    if (action.action === 'image') return copyClipboardImage(page, check);
    if (action.action === 'screenshot') {
      const png = await page.screenshot({ type: 'png' });
      check();
      return Buffer.from(png);
    }
    if (action.action !== 'drop' || !this.files) throw new Error('File transfer unavailable.');
    return { id: await this.files.beginDrop(key, { x: action.x, y: action.y }) };
  }

  private semanticKey(key: string): object {
    let value = this.semanticKeys.get(key);
    if (!value) { value = {}; this.semanticKeys.set(key, value); }
    return value;
  }

  forgetViewer(key: string): void { this.semanticKeys.delete(key); }

  async uploadFile(viewerId: string, requestId: string, filename: string, body: Readable): Promise<void> {
    if (!this.files) throw new Error('File selection is unavailable.');
    await this.files.upload(viewerId, requestId, filename, body);
  }

  async finishFiles(viewerId: string, requestId: string, cancel: boolean): Promise<void> {
    if (!this.files) throw new Error('File selection is unavailable.');
    await this.files.finish(viewerId, requestId, cancel);
  }

  async downloadFile(viewerId: string, id: string): Promise<{ name: string; body: Readable }> {
    if (!this.files) throw new Error('Download is unavailable.');
    return this.files.download(viewerId, id);
  }

  /** Where a finished download lies, for a reader in another process. */
  downloadPath(viewerId: string, id: string): { name: string; path: string } {
    if (!this.files) throw new Error('Download is unavailable.');
    return this.files.downloadPath(viewerId, id);
  }

  /** Browser permissions for WhatsApp Web, as the core's media leases require them. */
  setPermissions(granted: Permission[]): Promise<void> {
    const run = this.permissionRun.catch(() => undefined)
      .then(() => this.browser.defaultBrowserContext().overridePermissions(WHATSAPP_WEB_ORIGIN, granted));
    this.permissionRun = run;
    return run;
  }

  /** The window region a display share captures. */
  async region(): Promise<{ x: number; y: number; width: number; height: number }> {
    if (!this.page) throw new Error('Viewer is unavailable.');
    return this.page.evaluate(() => ({
      x: Math.max(0, window.screenX), y: Math.max(0, window.screenY + outerHeight - innerHeight),
      width: innerWidth, height: innerHeight
    }));
  }

  /** The account the open page is logged in as. */
  account(): Promise<string | null> { return readWhatsAppWebWid(this.page); }

  async setViewport(viewport: ViewportPatch): Promise<void> {
    const page = this.page;
    if (!page) return;
    const current = this.pendingViewport?.page === page ? this.pendingViewport.display : this.currentDisplayViewport ?? DEFAULT_VIEWPORT;
    this.pendingViewport = { page, display: {
      width: viewport.width ?? current.width,
      height: viewport.height ?? current.height,
      layout: viewport.layout ?? 'auto'
    } };
    // One Chromium operation plus one latest desired size, regardless of the
    // number of drag frames/viewers. Replaced requests share this drain.
    if (!this.viewportUpdate) this.viewportUpdate = Promise.resolve().then(async () => {
      try {
        while (this.pendingViewport) {
          const { page: target, display } = this.pendingViewport;
          this.pendingViewport = null;
          if (this.page !== target) continue;
          const next = browserViewportForDisplay(display, this.compactUnavailable);
          this.currentDisplayViewport = display;
          if (this.currentViewport && next.width === this.currentViewport.width && next.height === this.currentViewport.height && next.deviceScaleFactor === this.currentViewport.deviceScaleFactor) continue;
          const layoutChanged = this.currentViewport?.deviceScaleFactor !== next.deviceScaleFactor;
          try {
            if (this.media) {
              const session = this.cdp ?? await target.createCDPSession();
              try {
                const { windowId } = await session.send('Browser.getWindowForTarget');
                await session.send('Browser.setWindowBounds', { windowId, bounds: { left: 0, top: 0 } });
                await session.send('Browser.setContentsSize', { windowId, width: next.width, height: next.height });
              } finally { if (session !== this.cdp) await session.detach().catch(() => undefined); }
            }
            await target.setViewport(next);
          }
          catch (error) { if (!this.pendingViewport) throw error; else continue; }
          if (this.page === target) {
            this.currentViewport = next;
            // Chromium can leave an idle screencast frozen at its old size
            // after setViewport. Restart the stream once the latest size lands,
            // keeping the CDP session (and input, clipboard and files) intact.
            const cdp = this.cdp;
            if (!this.pendingViewport && cdp) {
              await cdp.send('Page.stopScreencast');
              if (this.cdp === cdp && this.page === target) {
                await cdp.send('Page.startScreencast', SCREENCAST_OPTIONS);
                await this.host.displayReset();
              }
            }
            // Width-only drag frames need no database/status work.
            if (layoutChanged) this.host.changed();
          }
        }
      } finally { this.viewportUpdate = null; }
    });
    await this.viewportUpdate;
  }

  /** Stops the screencast and input and closes the browser. Safe to call twice. */
  async close(): Promise<void> {
    const browser = this.detach();
    if (!browser) { await this.filesCleanup; return; }
    let failure: unknown = null;
    await browser.close().catch((error) => { failure = error; });
    await this.options.closed?.();
    await this.filesCleanup;
    if (failure) throw failure;
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.failedWith = message;
    this.detach();
    void this.browser.close().catch(() => undefined);
    this.host.failed(message);
  }

  private detach(): Browser | null {
    if (this.closed) return null;
    this.closed = true;
    this.options.detached?.();
    if (this.files) this.filesCleanup = this.files.close();
    this.files = null;
    this.page = null;
    const cdp = this.cdp;
    const held = this.mouse.buttons !== 0 && this.pendingPress === null;
    this.pendingPress = null;
    const point = this.mousePoint;
    this.mouse = { buttons: 0, pressedAt: 0, ignorePressUntil: 0 };
    if (cdp && held) {
      void cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0,
        clickCount: 1, modifiers: 0
      }).catch(() => undefined);
    }
    this.cdp = null;
    this.touch = null;
    this.compactAdapter?.close();
    this.compactAdapter = null;
    this.compactHealth = { state: 'loading', chatOpen: false, navAvailable: false };
    this.compactUnavailable = false;
    this.currentDisplayViewport = null;
    this.pendingViewport = null;
    this.currentViewport = null;
    this.semanticKeys.clear();
    return this.browser;
  }

  private watchPopup(main: Page, popup: Page) {
    const browser = this.browser;
    const select = (target: Page) => {
      this.surfaceChange = this.surfaceChange.then(async () => {
        if (this.closed || target.isClosed() || this.page === target || new URL(target.url()).origin !== WHATSAPP_WEB_ORIGIN) return;
        const old = this.cdp;
        const files = this.files;
        await Promise.all([this.cancelTouch(), this.releaseHeldMouse()]);
        if (this.closed || target.isClosed()) return;
        this.page = target;
        this.cdp = null;
        this.files = null;
        this.host.surfaceChanged();
        if (files) await files.close();
        if (old) await old.detach().catch(() => undefined);
        if (this.closed || this.page !== target || target.isClosed()) return;
        this.currentViewport = null;
        await target.bringToFront();
        await this.setViewport(this.currentDisplayViewport ?? DEFAULT_VIEWPORT);
        await this.startScreencast(target);
        await this.host.displayReset();
        this.host.changed();
      }).catch(() => {
        if (!this.closed && this.page === popup) void popup.close().catch(() => undefined);
      });
    };
    const navigation = () => {
      if (this.closed || popup.isClosed() || popup.url() === 'about:blank') return;
      const url = new URL(popup.url());
      if (url.origin === WHATSAPP_WEB_ORIGIN) select(popup);
      else {
        if (/^https?:$/.test(url.protocol)) this.host.link(url.href.slice(0, 2048));
        void popup.close().catch(() => undefined);
      }
    };
    popup.on('framenavigated', frame => { if (frame === popup.mainFrame()) navigation(); });
    popup.once('close', () => { if (this.page === popup && browser === this.browser) select(main); });
    navigation();
  }

  private async startScreencast(page: Page): Promise<void> {
    const cdp = await page.createCDPSession();
    if (this.page !== page) {
      await cdp.detach().catch(() => undefined);
      return;
    }
    this.cdp = cdp;
    await cdp.send('Page.enable');
    this.files = await WhatsAppWebFiles.attach(cdp, () => this.host.controllerViewerId(), () => this.host.changed(), this.options.files);
    if (this.media) {
      await attachViewerEvents(cdp, raw => {
        if (this.page !== page) return;
        const location = z.object({ kind: z.literal('location'), id: z.string().uuid() }).safeParse(raw);
        if (location.success) { this.host.location(location.data.id); return; }
        const link = z.object({ kind: z.literal('external'), url: z.string().url().max(2048) }).safeParse(raw);
        if (link.success && /^https?:\/\//i.test(link.data.url)) this.host.link(link.data.url);
      });
    }
    await attachWhatsAppWebClipboard(cdp, text => { if (this.cdp === cdp) this.host.clipboard(text); });
    cdp.on('Page.screencastFrame', (event) => {
      if (this.cdp === cdp) this.handleScreencastFrame(event as ScreencastFrameEvent);
    });
    await cdp.send('Page.startScreencast', SCREENCAST_OPTIONS);
  }

  private handleScreencastFrame(event: ScreencastFrameEvent): void {
    this.cdp?.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    this.host.frame({
      data: event.data,
      width: this.currentViewport?.width ?? event.metadata?.deviceWidth ?? DEFAULT_VIEWPORT.width,
      height: this.currentViewport?.height ?? event.metadata?.deviceHeight ?? DEFAULT_VIEWPORT.height
    });
  }

  private async cancelTouch(): Promise<void> {
    if (!this.touch) return;
    this.touch = null;
    await this.cdp?.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => undefined);
  }

  private async dispatchTouch(epoch: number, input: EngineInput): Promise<boolean> {
    const cdp = this.cdp;
    if (!cdp || !['start', 'move', 'end', 'cancel', 'context'].includes(input.type ?? '')) return false;
    if (input.type === 'cancel') { await this.cancelTouch(); return true; }
    const elapsed = input.elapsed ?? 0;
    if (['start', 'move', 'context'].includes(input.type ?? '') && (input.x === undefined || input.y === undefined)) return false;
    if (input.type === 'start') {
      await this.cancelTouch();
      if (this.cdp !== cdp || !this.current(epoch)) return false;
      this.touch = { epoch, elapsed: 0 };
    }
    const touch = this.touch;
    if (!touch || touch.epoch !== epoch || elapsed < touch.elapsed) return false;
    if (input.type === 'context') {
      // Desktop WhatsApp does not consistently expose its menu for touch holds.
      // Release the native gesture before forwarding the existing right-click.
      await this.cancelTouch();
      if (this.cdp !== cdp || !this.current(epoch)) return false;
      const point = { x: Math.round(input.x!), y: Math.round(input.y!), button: 'right' as const, clickCount: 1, modifiers: 0 };
      try {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, buttons: 2 });
        await new Promise(resolve => setTimeout(resolve, 40));
      } finally {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, buttons: 0 });
      }
      return true;
    }
    const ended = input.type === 'end';
    const samples = ended ? input.samples ?? [] : [];
    if (samples.some((sample, i) => sample.elapsed < (samples[i - 1]?.elapsed ?? touch.elapsed) || sample.elapsed > elapsed)) return false;
    // Stamp a packet on arrival, preserving the spacing inside its final motion
    // samples. Chromium drops fling for stale input even with client timestamps.
    const timestamp = Date.now() / 1000;
    for (const sample of samples) {
      if (this.touch !== touch || this.cdp !== cdp || !this.current(epoch)) return false;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: sample.x, y: sample.y, id: 0 }],
        timestamp: timestamp - (elapsed - sample.elapsed) / 1000
      });
    }
    if (this.touch !== touch || this.cdp !== cdp || !this.current(epoch)) return false;
    touch.elapsed = elapsed;
    if (ended) this.touch = null;
    await cdp.send('Input.dispatchTouchEvent', {
      type: input.type === 'start' ? 'touchStart' : ended ? 'touchEnd' : 'touchMove',
      touchPoints: ended ? [] : [{ x: input.x!, y: input.y!, id: 0 }],
      timestamp
    });
    return true;
  }

  private async dispatchCdpInput(epoch: number, input: EngineInput): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || !this.current(epoch)) return;
    if (input.kind === 'insertText') {
      if (input.text) await cdp.send('Input.insertText', { text: input.text });
      return;
    }
    if (input.kind === 'wheel') {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: input.x ?? 0, y: input.y ?? 0, deltaX: input.deltaX ?? 0, deltaY: input.deltaY ?? 0
      });
      return;
    }
    if (input.kind === 'mouse') {
      await this.dispatchMouse(epoch, cdp, input);
      return;
    }
    if (input.kind === 'key') await cdp.send('Input.dispatchKeyEvent', whatsAppWebKeyPayload(input));
  }

  private async readSelectionText(): Promise<string> {
    const page = this.page;
    if (!page) return '';
    return page.evaluate(() => {
      const activeElement = document.activeElement;
      if (activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement) {
        const start = activeElement.selectionStart ?? 0;
        const end = activeElement.selectionEnd ?? start;
        return activeElement.value.slice(Math.min(start, end), Math.max(start, end));
      }
      return window.getSelection()?.toString() ?? '';
    }).catch(() => '');
  }

  private dispatchMouse(epoch: number, cdp: CDPSession, input: EngineInput): Promise<void> {
    const run = this.mouseQueue.then(async () => {
      if (this.cdp !== cdp || !this.current(epoch)) return;
      const planned = planRemoteMouse(this.mouse, input, Date.now());
      for (const event of planned.events) {
        if (event.waitBefore > 0) await new Promise(resolve => setTimeout(resolve, event.waitBefore));
        if (this.cdp !== cdp || !this.current(epoch)) return;
        const x = Math.round(input.x ?? this.mousePoint.x);
        const y = Math.round(input.y ?? this.mousePoint.y);
        this.mousePoint = { x, y };
        if (event.type === 'mousePressed') {
          const button = event.button === 'right' ? 'right' : event.button === 'middle' ? 'middle' : 'left';
          this.pendingPress = { x, y, button, clickCount: event.clickCount || 1 };
          continue;
        }
        if (event.type === 'mouseMoved' && this.pendingPress && event.buttons !== 0) {
          const pending = this.pendingPress;
          this.pendingPress = null;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: pending.x, y: pending.y, button: pending.button,
            buttons: event.buttons, clickCount: pending.clickCount, modifiers: 0
          });
        }
        if (event.type === 'mouseReleased') {
          const pending = this.pendingPress;
          const button = event.button === 'right' ? 'right' : event.button === 'middle' ? 'middle' : 'left';
          const stationary = pending !== null && pending.button === button && Math.abs(pending.x - x) <= 3 && Math.abs(pending.y - y) <= 3;
          if (stationary && this.page) {
            this.pendingPress = null;
            await this.page.mouse.move(x, y);
            const rowClick = await this.noteChatRow(this.page, x, y);
            if (!this.current(epoch)) return;
            await this.page.mouse.click(x, y, { delay: 40, button, clickCount: event.clickCount || 1 });
            // A community drawer stays above the conversation it just opened.
            // Hide it only when that conversation's header matches the clicked row.
            if (rowClick === 'drawer') await this.revealChatRow(this.page);
            continue;
          }
          if (pending) {
            this.pendingPress = null;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mousePressed', x: pending.x, y: pending.y, button: pending.button,
              buttons: pending.button === 'right' ? 2 : pending.button === 'middle' ? 4 : 1,
              clickCount: pending.clickCount, modifiers: 0
            });
          }
        }
        await cdp.send('Input.dispatchMouseEvent', {
          type: event.type, x, y, button: event.button, buttons: event.buttons, modifiers: 0,
          ...(event.type === 'mouseMoved' ? {} : { clickCount: event.clickCount })
        });
      }
      this.mouse = planned.state;
    });
    this.mouseQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async restoreCoveringDrawers(): Promise<void> {
    const page = this.page;
    if (!page || typeof page.evaluate !== 'function') return;
    await page.evaluate(() => {
      const restore = (window as unknown as { __wabpRestoreDrawers?: () => void }).__wabpRestoreDrawers;
      restore?.();
    }).catch(() => undefined);
  }

  private async noteChatRow(page: Page, x: number, y: number): Promise<'' | 'drawer'> {
    if (typeof page.evaluate !== 'function') return '';
    const kind = await page.evaluate((px, py) => {
      const holder = window as unknown as { __wabpTitle?: string; __wabpReveal?: boolean };
      if (!holder.__wabpReveal) {
        holder.__wabpReveal = true;
        const restoreDrawers = () => {
          for (const node of Array.from(document.querySelectorAll('[data-wabp-part="drawer"], [data-wabp-part="drawer-frame"]'))) {
            if (!(node instanceof HTMLElement)) continue;
            node.style.removeProperty('display');
            node.style.removeProperty('pointer-events');
          }
        };
        (window as unknown as { __wabpRestoreDrawers?: () => void }).__wabpRestoreDrawers = restoreDrawers;
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') restoreDrawers();
        }, true);
      }
      const top = document.elementFromPoint(px, py);
      const cell = top?.closest('[role="gridcell"], [role="row"], [role="listitem"]');
      if (!(cell instanceof HTMLElement) || !top?.closest('[data-wabp-part="drawer"]')) {
        holder.__wabpTitle = '';
        return '';
      }
      const named = cell.querySelector('span[dir="auto"]');
      const title = (named?.textContent || '').replace(/\s+/g, ' ').trim();
      holder.__wabpTitle = title;
      return title ? 'drawer' : '';
    }, x, y).catch(() => '');
    return kind === 'drawer' ? 'drawer' : '';
  }

  private async revealChatRow(page: Page): Promise<void> {
    if (typeof page.evaluate !== 'function') return;
    await new Promise(resolve => setTimeout(resolve, 500));
    await page.evaluate(() => {
      const holder = window as unknown as { __wabpTitle?: string };
      const title = holder.__wabpTitle || '';
      holder.__wabpTitle = '';
      const header = document.getElementById('main')?.querySelector('header') ?? null;
      const named = header?.querySelector('span[dir="auto"]');
      const headerTitle = (named?.textContent || '').replace(/\s+/g, ' ').trim();
      const match = title !== '' && headerTitle === title;
      const main = document.getElementById('main');
      const box = main?.querySelector('footer [contenteditable="true"], footer [role="textbox"]');
      let composer = false;
      let covered = false;
      if (box instanceof HTMLElement) {
        const rect = box.getBoundingClientRect();
        composer = rect.height > 8 && rect.width > 20;
        if (composer) {
          const mid = document.elementFromPoint(Math.max(1, rect.left + 12), rect.top + rect.height / 2);
          covered = Boolean(mid && main && !main.contains(mid));
        }
      }
      // visibility:hidden still paints a visible child. Take the drawer out of layout.
      if (match && composer && covered) {
        for (const node of Array.from(document.querySelectorAll('[data-wabp-part="drawer"], [data-wabp-part="drawer-frame"]'))) {
          if (!(node instanceof HTMLElement)) continue;
          node.style.setProperty('display', 'none', 'important');
        }
      }
    }).catch(() => undefined);
  }

  private releaseHeldMouse(): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return Promise.resolve();
    const run = this.mouseQueue.then(async () => {
      if (this.cdp !== cdp || this.mouse.buttons === 0) return;
      const pending = this.pendingPress;
      this.pendingPress = null;
      this.mouse = { buttons: 0, pressedAt: 0, ignorePressUntil: this.mouse.ignorePressUntil };
      if (pending) return;
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: this.mousePoint.x, y: this.mousePoint.y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0
      });
    });
    this.mouseQueue = run.then(() => undefined, () => undefined);
    return run;
  }
}

type ScreencastFrameEvent = {
  data: string;
  sessionId: number;
  metadata?: { deviceWidth?: number | undefined; deviceHeight?: number | undefined } | undefined;
};

export async function readWhatsAppWebWid(page: Page | null): Promise<string | null> {
  if (!page || typeof page.evaluate !== 'function') return null;
  return page.evaluate(() => {
    const source = window as unknown as Record<string, unknown>;
    const store = source.Store as Record<string, unknown> | undefined;
    const conn = store?.Conn as Record<string, unknown> | undefined;
    const candidates: unknown[] = [conn?.wid, conn?.me, store?.me, store?.MaybeMeUser];
    // A plain WhatsApp Web browser does not inject whatsapp-web.js's Store.
    // Read the account identity from the app's own user-preferences module.
    try {
      const requireModule = source.require;
      if (typeof requireModule === 'function') {
        const me = requireModule('WAWebUserPrefsMeUser');
        candidates.unshift(me?.getMaybeMePnUser?.(), me?.getMaybeMeUser?.());
      }
    } catch { /* The app may still be loading or logged out. */ }
    for (const candidate of candidates) {
      const wid = widString(candidate);
      if (wid) return wid;
    }
    return null;

    function widString(value: unknown): string | null {
      if (!value) return null;
      if (typeof value === 'string') return value;
      if (typeof value !== 'object') return null;
      const record = value as Record<string, unknown>;
      if (typeof record._serialized === 'string') return record._serialized;
      if (typeof record.user === 'string') {
        const user = record.user.trim();
        if (!user) return null;
        if (user.includes('@')) return user;
        const server = typeof record.server === 'string' && record.server.trim() ? record.server.trim() : 'c.us';
        return `${user}@${server}`;
      }
      if (typeof record.id === 'string') return record.id;
      return null;
    }
  }).catch(() => null);
}

async function configureWhatsAppWebUserAgent(page: Page, browser: Browser): Promise<void> {
  const defaultUserAgent = await browser.userAgent();
  const browserVersion = await browser.version();
  const userAgent = defaultUserAgent.replace(/HeadlessChrome\/\S+/, browserVersion);
  if (userAgent !== defaultUserAgent) await page.setUserAgent(userAgent);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
