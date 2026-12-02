import { checkLinkedViewport, viewportProtocolTimeoutMs, type ViewportResult } from '../webCompatibility/viewport';
import { randomBytes } from 'node:crypto';
import { attachViewerEvents } from './whatsappWebBrowserEvents';
import { copyClipboardImage, copyFormatted, pasteFormatted, WhatsAppWebSemantics } from './whatsappWebPageTools';
import { WhatsAppWebPeers } from './whatsappWebPeers';
import { TARGET_KEY, targetSchema } from '../webCompatibility/report';
import { launchRuntimeBrowser, runtimeBrowsers, runtimeRequest, watchRuntimeNotifications } from './whatsappWebRuntime';
import { existsSync } from 'node:fs';
import { whatsAppWebKeyPayload } from './whatsappWebKeyboard';
import { planRemoteMouse, type RemoteMouseState } from './whatsappWebMouse';
import { mkdirSync, readlinkSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma, WhatsAppProviderLinkStatus, WhatsAppSessionState, type PrismaClient } from '@prisma/client';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer';
import { z } from 'zod';
import { prisma } from '../db/prisma';
import { PrismaAuditLogger } from '../audit/auditLog';
import { BotSettingsService } from '../settings';
import type { OperatorConsoleConfig } from './types';
import { whatsappSessionLocalAuthPath } from './envFile';
import { IdentityAddressService } from '../identity/identityAddressService';
import { WhatsAppWebCompactAdapter, type CompactLayoutHealth } from './whatsappWebCompact';
import { createWhatsAppWebStream, type WhatsAppWebStreamEvent } from './whatsappWebStream';
import { browserViewportForDisplay, type WhatsAppWebViewport } from './whatsappWebViewport';
import { WhatsAppWebFiles, type WhatsAppWebFilesStatus } from './whatsappWebFiles';
import { Readable } from 'node:stream';
import { attachWhatsAppWebClipboard } from './whatsappWebClipboard';

export type WhatsAppWebControlMode = 'view_only' | 'interactive' | 'locked';
export type WhatsAppWebSurface = 'page' | 'overlay';

export interface WhatsAppWebSettings {
  overlayEnabled: boolean;
  defaultMode: WhatsAppWebControlMode;
}

export interface WhatsAppWebStatus {
  state: 'stopped' | 'starting' | 'running' | 'failed';
  running: boolean;
  starting: boolean;
  whatsAppSessionId: string | null;
  activeWhatsAppSessionId: string | null;
  viewerCount: number;
  controllerViewerId: string | null;
  interactiveSurface: WhatsAppWebSurface | null;
  lastFrameAt: string | null;
  lastError: string | null;
  url: string | null;
  title: string | null;
  profilePath: string | null;
  expectedAccountWid?: string | null | undefined;
  expectedAccountPhoneNumber?: string | null | undefined;
  observedWid?: string | null | undefined;
  identityStatus?: 'unknown' | 'matched' | 'mismatched' | undefined;
  settings: WhatsAppWebSettings;
  compactLayout: 'desktop' | 'loading' | 'active' | 'unavailable';
  chatOpen: boolean;
  backAvailable?: boolean;
  navAvailable: boolean;
  mediaAvailable?: boolean;
  files?: WhatsAppWebFilesStatus;
}

export interface WhatsAppWebInputResult {
  accepted: boolean;
  text?: string;
}

type StreamSend = (event: WhatsAppWebStreamEvent, data: unknown) => void;

interface Viewer {
  owner: string;
  sessionKey: string;
  credential: string;
  end: () => void;
  viewerId: string;
  surface: WhatsAppWebSurface;
  whatsAppSessionId: string;
  viewport: ViewportPatch;
  visible?: boolean;
  send: StreamSend;
}

interface LastFrame {
  seq: number;
  dataUrl: string;
  width: number;
  height: number;
  receivedAt: string;
}

type ScreencastFrameEvent = {
  data: string;
  sessionId: number;
  metadata?: {
    deviceWidth?: number | undefined;
    deviceHeight?: number | undefined;
  } | undefined;
};

const SETTINGS_KEY = 'operatorConsole.whatsappWeb';
const DEFAULT_SETTINGS: WhatsAppWebSettings = {
  overlayEnabled: true,
  defaultMode: 'view_only'
};

const SCREENCAST_OPTIONS = { format: 'jpeg' as const, quality: 72, everyNthFrame: 1 };
const DEFAULT_VIEWPORT = {
  width: 1280,
  height: 900
};
type BrowserViewport = WhatsAppWebViewport;
type ViewportPatch = Partial<BrowserViewport>;

const streamQuerySchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  whatsAppSessionId: z.preprocess(stringQueryValue, z.string().trim().min(1).max(128)),
  surface: z.enum(['page', 'overlay']).default('page'),
  layout: z.enum(['auto', 'phone', 'desktop']).default('auto'),
  visible: z.preprocess(value => value !== 'false', z.boolean()),
  width: z.preprocess(numberQueryValue, z.number().int().min(240).max(3840).optional()),
  height: z.preprocess(numberQueryValue, z.number().int().min(160).max(2160).optional())
});

const settingsPatchSchema = z.object({
  overlayEnabled: z.boolean().optional(),
  defaultMode: z.enum(['view_only', 'interactive', 'locked']).optional()
}).strict();

const controlBodySchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  whatsAppSessionId: z.string().trim().min(1).max(128),
  surface: z.enum(['page', 'overlay']).default('page'),
  mode: z.enum(['view_only', 'interactive', 'locked'])
});

const optionalSessionSchema = z.object({
  whatsAppSessionId: z.preprocess(stringQueryValue, z.string().trim().min(1).max(128).optional())
}).passthrough();

const requiredSessionSchema = z.object({
  whatsAppSessionId: z.preprocess(stringQueryValue, z.string().trim().min(1).max(128))
}).passthrough();

const inputBodySchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  kind: z.enum(['touch', 'mouse', 'wheel', 'key', 'insertText', 'resize', 'copySelection', 'compactNav', 'compactBack']),
  type: z.string().trim().optional(),
  elapsed: z.number().finite().min(0).max(3600000).optional(),
  samples: z.array(z.object({ x: z.number().finite(), y: z.number().finite(), elapsed: z.number().finite().min(0).max(3600000) }).strict()).max(2).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  button: z.enum(['left', 'middle', 'right', 'none']).optional(),
  buttons: z.number().int().min(0).max(31).optional(),
  clickCount: z.number().int().min(0).max(3).optional(),
  deltaX: z.number().finite().optional(),
  deltaY: z.number().finite().optional(),
  key: z.string().optional(),
  code: z.string().optional(),
  text: z.string().max(2000).optional(),
  modifiers: z.number().int().min(0).max(15).optional(),
  layout: z.enum(['auto', 'phone', 'desktop']).optional(),
  visible: z.boolean().optional(),
  width: z.number().int().min(240).max(3840).optional(),
  height: z.number().int().min(160).max(2160).optional()
}).strict();

export class OperatorConsoleWhatsAppWebSessionService {
  private readonly settings: BotSettingsService;
  private readonly audit: PrismaAuditLogger;
  private readonly identityAddresses: IdentityAddressService;
  private readonly viewers = new Map<string, Viewer>();
  private browser: Browser | null = null;
  private page: Page | null = null;
  private surfaceChange: Promise<void> = Promise.resolve();
  private cdp: CDPSession | null = null;
  private touch: { viewerId: string; elapsed: number } | null = null;
  private mouse: RemoteMouseState = { buttons: 0, pressedAt: 0, ignorePressUntil: 0 };
  private mousePoint = { x: 0, y: 0 };
  private mouseQueue: Promise<void> = Promise.resolve();
  /** Press kept until its release. A split raw press highlights a chat row without opening it. */
  private pendingPress: { x: number; y: number; button: 'left' | 'middle' | 'right'; clickCount: number } | null = null;
  private starting: Promise<void> | null = null;
  private controllerViewerId: string | null = null;
  private interactiveSurface: WhatsAppWebSurface | null = null;
  private lastFrame: LastFrame | null = null;
  private frameSeq = 0;
  private lastError: string | null = null;
  private activeWhatsAppSessionId: string | null = null;
  private browserWhatsAppSessionId: string | null = null;
  private observedWidBySession = new Map<string, string>();
  private identityPersistence = new Map<string, Promise<void>>();
  private currentDisplayViewport: BrowserViewport | null = null;
  private currentViewport: ReturnType<typeof browserViewportForDisplay> | null = null;
  private viewportUpdate: Promise<void> | null = null;
  private pendingViewport: { page: Page; display: BrowserViewport } | null = null;
  private compatibilityCheck?: { sessionId: string; controller: AbortController; done: Promise<ViewportResult> } | undefined;
  private compactAdapter: WhatsAppWebCompactAdapter | null = null;
  private compactHealth: CompactLayoutHealth = { state: 'loading', chatOpen: false, navAvailable: false };
  private compactUnavailable = false;
  private files: WhatsAppWebFiles | null = null;
  private filesCleanup: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma,
    private readonly chromium: Pick<typeof puppeteer, 'launch'> & { preparePage?: (page: Page) => Promise<void> } = puppeteer
  ) {
    this.settings = new BotSettingsService(db);
    this.audit = new PrismaAuditLogger(db);
    this.identityAddresses = new IdentityAddressService(db, 'web');
  }

  async status(rawInput: unknown = {}): Promise<WhatsAppWebStatus> {
    const input = optionalSessionSchema.parse(rawInput ?? {});
    return this.statusWithSettings(await this.getSettings(), input.whatsAppSessionId ?? this.currentWhatsAppSessionId());
  }

  checkTestViewport(sessionId: string, signal: AbortSignal, checkIdleProbes = false, groupName?: string): Promise<ViewportResult> {
    if (this.compatibilityCheck || ((this.browser || this.starting) && this.currentWhatsAppSessionId() === sessionId)) {
      return Promise.resolve({ status: 'busy', build: null, detail: 'The test viewer is in use.' });
    }
    const controller = new AbortController();
    const bounded = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(groupName ? 9 * 60_000 : 210_000)]);
    const done = this.inspectTestViewport(sessionId, bounded, checkIdleProbes, groupName).finally(() => { this.compatibilityCheck = undefined; });
    this.compatibilityCheck = { sessionId, controller, done };
    return done;
  }

  private async releaseTestViewport(sessionId?: string): Promise<void> {
    const check = this.compatibilityCheck;
    if (check && (!sessionId || check.sessionId === sessionId)) {
      check.controller.abort();
      await check.done.catch(() => undefined);
    }
  }

  private async inspectTestViewport(sessionId: string, signal: AbortSignal, checkIdleProbes: boolean, groupName?: string): Promise<ViewportResult> {
    const session = await this.db.whatsAppSession.findUnique({ where: { id: sessionId },
      select: { account: { select: { identityId: true, phoneNumber: true } } } });
    const account = session?.account;
    const phone = account?.phoneNumber?.replace(/^\+/, '') ?? '';
    const profile = await this.profilePath(sessionId);
    if (!account?.identityId || !/^\d{6,15}$/.test(phone) || !existsSync(path.join(profile, 'Default'))) {
      return { status: 'unavailable', build: null, detail: 'Link the test account in its WhatsApp Web workspace first.' };
    }
    signal.throwIfAborted();
    let browser: Browser;
    try {
      browser = process.env.WABP_WEB_RUNTIME_SOCKET ? await launchRuntimeBrowser(profile, false, viewportProtocolTimeoutMs) : await this.chromium.launch({
        headless: true, userDataDir: profile, args: puppeteerArgs(),
        ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {})
      });
    } catch {
      signal.throwIfAborted();
      return { status: 'unavailable', build: null,
        detail: 'Chromium could not open the linked profile. Check the viewer runtime and the owner of the browser profile lock.' };
    }
    const close = () => { void browser.close().catch(() => undefined); };
    signal.addEventListener('abort', close, { once: true });
    let observed: string | null = null;
    let identityMatches = false;
    try {
      signal.throwIfAborted();
      return await checkLinkedViewport({ browser, phone, signal, checkIdleProbes, groupName, matchesAccount: async page => {
        const wid = await this.readCurrentWhatsAppWebWid(page);
        if (!wid) return false;
        if (wid !== observed) {
          identityMatches = (await this.identityAddresses.findByWid(wid))?.id === account.identityId;
          observed = wid;
        }
        return identityMatches;
      } });
    } finally {
      signal.removeEventListener('abort', close);
      await browser.close().catch(() => undefined);
    }
  }

  async getSettings(): Promise<WhatsAppWebSettings> {
    const setting = await this.settings.get(SETTINGS_KEY);
    return normalizeSettings(setting?.value);
  }

  async updateSettings(rawInput: unknown): Promise<{ settings: WhatsAppWebSettings; status: WhatsAppWebStatus }> {
    const patch = settingsPatchSchema.parse(rawInput ?? {});
    const current = await this.getSettings();
    const next = normalizeSettings({ ...current, ...patch });
    await this.settings.setJson(
      SETTINGS_KEY,
      next as unknown as Prisma.InputJsonValue,
      'Operator-console plain WhatsApp Web page and floating overlay settings.'
    );
    await this.auditEvent('operator_console.whatsapp_web.settings.updated', { updatedKeys: Object.keys(patch) });
    return {
      settings: next,
      status: await this.statusWithSettings(next, this.currentWhatsAppSessionId())
    };
  }

  async start(rawInput: unknown, source: WhatsAppWebSurface | 'manual' = 'manual', viewport: ViewportPatch = {}): Promise<WhatsAppWebStatus> {
    const { whatsAppSessionId } = requiredSessionSchema.parse(rawInput ?? {});
    await this.releaseTestViewport(whatsAppSessionId);
    await this.switchActiveSession(whatsAppSessionId);
    const requestedViewport = this.preferredViewportForSession(whatsAppSessionId, viewport);

    if (this.starting) {
      await this.starting;
    }

    if (this.browser && this.page) {
      if (this.browserSessionMatches(whatsAppSessionId)) {
        this.activeWhatsAppSessionId = whatsAppSessionId;
        await this.applyViewport(requestedViewport);
        this.broadcastStatus();
        return this.status({ whatsAppSessionId });
      }
      await this.closeBrowser();
      this.activeWhatsAppSessionId = null;
    } else if (this.browser || this.page || this.cdp) {
      await this.closeBrowser();
      this.activeWhatsAppSessionId = null;
    }

    this.lastError = null;
    this.activeWhatsAppSessionId = whatsAppSessionId;
    this.starting = this.launchBrowser(whatsAppSessionId, source, viewport)
      .catch((error) => {
        this.lastError = errorMessage(error);
        this.broadcastStatus();
        throw error;
      })
      .finally(() => {
        this.starting = null;
        this.broadcastStatus();
      });
    this.broadcastStatus();
    await this.starting;
    if (source !== 'manual' && !this.hasViewersForSession(whatsAppSessionId) && this.currentWhatsAppSessionId() === whatsAppSessionId) {
      await this.stop({ whatsAppSessionId }, 'viewer-left-during-start');
    }
    return this.status({ whatsAppSessionId });
  }

  async stop(rawInput: unknown = {}, reason = 'manual'): Promise<WhatsAppWebStatus> {
    const input = optionalSessionSchema.parse(rawInput ?? {});
    const currentWhatsAppSessionId = this.currentWhatsAppSessionId();
    const requestedWhatsAppSessionId = input.whatsAppSessionId ?? currentWhatsAppSessionId;
    if (input.whatsAppSessionId && input.whatsAppSessionId !== currentWhatsAppSessionId) {
      return this.status(input);
    }
    this.controllerViewerId = null;
    this.interactiveSurface = null;
    await this.media.revoke();
    await this.auditEvent('operator_console.whatsapp_web.stopped', { reason, whatsAppSessionId: currentWhatsAppSessionId });
    await this.closeBrowser();
    this.activeWhatsAppSessionId = null;
    this.lastFrame = null;
    this.broadcastStatus();
    return this.statusWithSettings(await this.getSettings(), requestedWhatsAppSessionId);
  }

  async reload(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const { whatsAppSessionId } = requiredSessionSchema.parse(rawInput ?? {});
    await this.start({ whatsAppSessionId }, 'manual');
    await this.page?.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => {
      this.lastError = errorMessage(error);
    });
    await this.auditEvent('operator_console.whatsapp_web.reloaded', { whatsAppSessionId });
    this.broadcastStatus();
    return this.status();
  }

  async clearProfile(rawInput: unknown): Promise<{ cleared: true; status: WhatsAppWebStatus }> {
    const input = requiredSessionSchema.extend({ confirm: z.literal(true) }).parse(rawInput ?? {});
    await this.releaseTestViewport(input.whatsAppSessionId);
    await this.stop({ whatsAppSessionId: input.whatsAppSessionId }, 'profile-clear');
    const profilePath = await this.profilePath(input.whatsAppSessionId);
    rmSync(profilePath, { recursive: true, force: true });
    mkdirSync(profilePath, { recursive: true });
    this.lastFrame = null;
    this.lastError = null;
    await this.auditEvent('operator_console.whatsapp_web.profile.cleared', { whatsAppSessionId: input.whatsAppSessionId });
    this.broadcastStatus();
    return { cleared: true, status: await this.status({ whatsAppSessionId: input.whatsAppSessionId }) };
  }

  async setControl(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const input = controlBodySchema.parse(rawInput ?? {});
    const currentWhatsAppSessionId = this.currentWhatsAppSessionId();
    if (currentWhatsAppSessionId && input.whatsAppSessionId !== currentWhatsAppSessionId) {
      return this.status(input);
    }
    const next = input.mode === 'interactive' ? input.viewerId : this.controllerViewerId === input.viewerId ? null : this.controllerViewerId;
    const viewer = this.viewers.get(input.viewerId);
    if (next === input.viewerId && viewer && (viewer.visible === false || viewer.whatsAppSessionId !== input.whatsAppSessionId)) return this.status(input);
    if (this.controllerViewerId !== next) {
      const previous = this.controllerViewerId;
      this.locationRequest = null;
      this.controllerViewerId = next;
      this.interactiveSurface = next ? input.surface : null;
      const revoked = previous ? this.media.revoke(previous) : Promise.resolve();
      this.files?.controlChanged();
      await Promise.all([revoked, this.releaseHeldMouse(), this.cancelTouch()]);
      await this.auditEvent(next ? 'operator_console.whatsapp_web.control.acquired' : 'operator_console.whatsapp_web.control.released',
        { viewerId: input.viewerId, surface: input.surface, mode: input.mode });
    }
    this.files?.controlChanged();
    await this.applyViewport(this.preferredViewportForSession(input.whatsAppSessionId));
    this.broadcastStatus();
    return this.status(input);
  }

  async dispatchInput(rawInput: unknown): Promise<WhatsAppWebInputResult> {
    const input = inputBodySchema.parse(rawInput ?? {});
    if (input.kind === 'resize') {
      return { accepted: await this.resizeViewer(input.viewerId, { ...viewportPatch(input.width, input.height), ...(input.layout ? { layout: input.layout } : {}) }, input.visible) };
    }
    if (this.controllerViewerId !== input.viewerId) {
      return { accepted: false };
    }
    if (input.kind === 'compactBack') {
      if (await this.compactAdapter?.closeNavigation()) return { accepted: true };
      await this.restoreCoveringDrawers();
      const cdp = this.cdp;
      if (!cdp || this.controllerViewerId !== input.viewerId) return { accepted: false };
      const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
      try { await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key }); }
      finally { await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }); }
      return { accepted: true };
    }
    if (input.kind === 'compactNav') {
      return { accepted: await this.compactAdapter?.toggleNavigation() ?? false };
    }
    if (input.kind === 'copySelection') {
      const text = await this.readSelectionText();
      return text ? { accepted: true, text } : { accepted: true };
    }
    if (!this.cdp) {
      return { accepted: false };
    }
    if (!this.page) {
      return { accepted: false };
    }
    if (input.kind === 'touch') return { accepted: await this.dispatchTouch(input) };
    await this.dispatchCdpInput(input);
    return { accepted: true };
  }

  async uploadFile(query: unknown, body: unknown): Promise<{ accepted: true }> {
    const input = z.object({ viewerId: z.string().min(1).max(128), requestId: z.string().uuid(), filename: z.string().min(1).max(512) }).parse(query);
    if (!this.files || !(body instanceof Readable)) throw new Error('File selection is unavailable.');
    await this.files.upload(input.viewerId, input.requestId, input.filename, body);
    return { accepted: true };
  }

  async finishFiles(body: unknown): Promise<{ accepted: true }> {
    const input = z.object({ viewerId: z.string().min(1).max(128), requestId: z.string().uuid(), cancel: z.boolean().default(false) }).parse(body);
    if (!this.files) throw new Error('File selection is unavailable.');
    await this.files.finish(input.viewerId, input.requestId, input.cancel);
    return { accepted: true };
  }

  downloadFile(query: unknown, reply: FastifyReply): unknown {
    const input = z.object({ viewerId: z.string().min(1).max(128), id: z.string().uuid() }).parse(query);
    if (!this.files) throw new Error('Download is unavailable.');
    const file = this.files.download(input.viewerId, input.id);
    return reply.header('content-type', 'application/octet-stream').header('cache-control', 'no-store')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`).send(file.body);
  }

  requireViewer(raw: unknown, owner: string, sessionKey: string, credential: unknown): string {
    const { viewerId } = z.object({ viewerId: z.string().min(1).max(128) }).parse(raw);
    const viewer = this.viewers.get(viewerId);
    if (!viewer || viewer.owner !== owner || viewer.sessionKey !== sessionKey || viewer.credential !== credential) {
      throw Object.assign(new Error('Reconnect this WhatsApp viewer.'), { statusCode: 403 });
    }
    return viewerId;
  }

  disconnectSession(sessionKey: string) {
    for (const viewer of this.viewers.values()) if (viewer.sessionKey === sessionKey) viewer.end();
  }

  private semantics = new WhatsAppWebSemantics();
  private locationRequest: { viewer: Viewer; id: string } | null = null;
  private alerts = new Map<Viewer, () => Promise<void>>();
  private notificationFeed: AbortController | null = null;

  private stopAlerts(viewer: Viewer) {
    const release = this.alerts.get(viewer);
    this.alerts.delete(viewer);
    void release?.().catch(() => undefined);
  }

  private async attachIntegrations(page: Page, events: CDPSession) {
    const browser = this.browser;
    const runtime = browser && runtimeBrowsers.get(browser);
    if (!runtime?.media) return;
    await attachViewerEvents(events, raw => {
      const viewer = this.controllerViewerId && this.viewers.get(this.controllerViewerId);
      if (!viewer || viewer.visible === false || this.page !== page || viewer.whatsAppSessionId !== this.browserWhatsAppSessionId) return;
      const location = z.object({ kind: z.literal('location'), id: z.string().uuid() }).safeParse(raw);
      if (location.success) {
        this.locationRequest = { id: location.data.id, viewer };
        viewer.send('integration', location.data);
        return;
      }
      const link = z.object({ kind: z.literal('external'), url: z.string().url().max(2048) }).safeParse(raw);
      if (link.success && /^https?:\/\//i.test(link.data.url)) viewer.send('integration', link.data);
    });
    if (this.notificationFeed) return;
    this.notificationFeed = new AbortController();
    watchRuntimeNotifications(runtime.id, this.notificationFeed.signal, (action, id) => {
      if (this.browser !== browser) return;
      for (const viewer of this.alerts.keys()) if (viewer.whatsAppSessionId === this.browserWhatsAppSessionId) {
        viewer.send('integration', { kind: 'notification', action, id });
      }
    });
  }

  async integration(viewerId: string, raw: unknown) {
    const { action } = z.object({ action: z.enum(['tree', 'focus', 'activate', 'copy', 'paste', 'screenshot', 'image', 'drop', 'location', 'notifications']) }).parse(raw);
    const viewer = this.viewers.get(viewerId);
    const page = this.page;
    const cdp = this.cdp;
    const authorize = () => {
      if (!viewer || !page || !cdp || page !== this.page || cdp !== this.cdp || viewer !== this.viewers.get(viewerId) ||
          viewer.visible === false || viewer.whatsAppSessionId !== this.browserWhatsAppSessionId || !this.browser ||
          !runtimeBrowsers.get(this.browser)?.media || new URL(page.url()).origin !== 'https://web.whatsapp.com' ||
          (action !== 'tree' && action !== 'notifications' && this.controllerViewerId !== viewerId)) {
        throw Object.assign(new Error('This WhatsApp viewer action is unavailable.'), { statusCode: 403 });
      }
    };
    authorize();
    if (!page || !cdp || !viewer) throw new Error('Viewer unavailable.');
    if (action === 'notifications') {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(raw);
      this.stopAlerts(viewer);
      if (enabled) {
        const release = await this.media.grant(viewerId, 'notifications');
        try { authorize(); } catch (error) { await release(); throw error; }
        this.alerts.set(viewer, release);
      }
      return { enabled };
    }
    if (action === 'location') {
      const position = z.object({ id: z.string().uuid(), point: z.object({
        latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().nonnegative()
      }).nullable() }).parse(raw);
      if (this.locationRequest?.id !== position.id || this.locationRequest.viewer !== viewer) throw new Error('Location request expired.');
      this.locationRequest = null;
      await page.evaluate(input => {
        if (location.origin === 'https://web.whatsapp.com') (window as unknown as {
          __wabpOneLocation: (id: string, point: typeof input.point) => void
        }).__wabpOneLocation(input.id, input.point);
      }, position);
      return { accepted: true };
    }
    if (action === 'tree') return this.semantics.tree(viewer, cdp, authorize);
    if (action === 'focus' || action === 'activate') return this.semantics.act(viewer, page, cdp, raw, authorize);
    if (action === 'copy') return copyFormatted(page, authorize);
    if (action === 'paste') {
      const release = await this.media.grant(viewerId, 'clipboard-sanitized-write');
      try { authorize(); await pasteFormatted(page, raw, authorize); } finally { await release(); }
      return { accepted: true };
    }
    if (action === 'image') {
      const release = await this.media.grant(viewerId, 'clipboard-read');
      try { authorize(); return await copyClipboardImage(page, authorize); } finally { await release(); }
    }
    if (action === 'screenshot') {
      const png = await page.screenshot({ type: 'png' });
      authorize();
      return Buffer.from(png);
    }
    const { x, y } = z.object({ x: z.number().min(0).max(3840), y: z.number().min(0).max(2160) }).parse(raw);
    if (!this.files) throw new Error('File transfer unavailable.');
    return { id: await this.files.beginDrop(viewerId, { x, y }) };
  }

  readonly media = new WhatsAppWebPeers(viewerId => {
    const viewer = this.viewers.get(viewerId);
    const runtime = this.browser && runtimeBrowsers.get(this.browser);
    if (!viewer || viewer.visible === false || !this.browser || !runtime?.media || viewer.whatsAppSessionId !== this.browserWhatsAppSessionId ||
        !this.page || new URL(this.page.url()).origin !== 'https://web.whatsapp.com') return undefined;
    return { connection: viewer, browser: this.browser, instance: runtime.id, controller: viewerId === this.controllerViewerId };
  }, async () => {
    if (!this.page) throw new Error('Viewer is unavailable.');
    return this.page.evaluate(() => ({
      x: Math.max(0, window.screenX), y: Math.max(0, window.screenY + outerHeight - innerHeight),
      width: innerWidth, height: innerHeight
    }));
  }, viewerId => {
    const viewer = this.viewers.get(viewerId);
    if (this.lastFrame && viewer?.whatsAppSessionId === this.currentWhatsAppSessionId()) viewer.send('frame', this.lastFrame);
  });

  private refreshDisplay() {
    return this.media.resetDisplay((viewerId, id) => this.viewers.get(viewerId)?.send('display', { id }));
  }

  async stream(request: FastifyRequest, reply: FastifyReply, owner = '', sessionKey = '',
    reauthenticate?: () => Promise<boolean>): Promise<void> {
    const query = streamQuerySchema.parse(request.query ?? {});
    if (this.viewers.has(query.viewerId)) throw Object.assign(new Error('Viewer connection already open.'), { statusCode: 409 });
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });

    const stream = createWhatsAppWebStream(reply.raw);
    const send = stream.send;

    const viewer: Viewer = {
      owner, sessionKey, credential: randomBytes(32).toString('base64url'), end: () => { close(); reply.raw.end(); },
      viewerId: query.viewerId,
      surface: query.surface,
      whatsAppSessionId: query.whatsAppSessionId,
      viewport: { ...viewportPatch(query.width, query.height), layout: query.layout },
      visible: query.visible,
      send
    };
    this.viewers.set(query.viewerId, viewer);
    let checking = false;
    const heartbeat = setInterval(() => {
      send('heartbeat', { at: new Date().toISOString() });
      if (!reauthenticate || checking) return;
      checking = true;
      void reauthenticate().then(valid => { if (!valid && !closed) viewer.end(); }, () => { if (!closed) viewer.end(); })
        .finally(() => { checking = false; });
    }, 15000);
    heartbeat.unref();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      stream.close();
      request.raw.off('close', close);
      reply.raw.off('close', close);
      reply.raw.off('error', close);
      if (this.viewers.get(query.viewerId) === viewer) this.detachViewer(query.viewerId);
    };
    request.raw.on('close', close);
    reply.raw.on('close', close);
    reply.raw.on('error', close);
    try {
      send('connection', { credential: viewer.credential });
      send('status', await this.statusWithSettings(await this.getSettings(), query.whatsAppSessionId));
    } catch (error) {
      close();
      reply.raw.end();
      throw error;
    }
    if (closed) return;
    if (this.lastFrame && query.whatsAppSessionId === this.currentWhatsAppSessionId()) {
      send('frame', this.lastFrame);
    }

    void this.start(
      { whatsAppSessionId: query.whatsAppSessionId },
      query.surface,
      this.preferredViewportForSession(query.whatsAppSessionId, viewer.viewport)
    ).catch((error) => {
      send('error', { message: errorMessage(error) });
    });
  }

  async shutdown(): Promise<void> {
    await this.releaseTestViewport();
    await this.closeBrowser();
    this.activeWhatsAppSessionId = null;
  }

  private async launchBrowser(whatsAppSessionId: string, source: WhatsAppWebSurface | 'manual', viewport: ViewportPatch): Promise<void> {
    const profilePath = await this.profilePath(whatsAppSessionId);
    mkdirSync(profilePath, { recursive: true });
    if (!process.env.WABP_WEB_RUNTIME_SOCKET) removeStaleChromiumProfileLocks(profilePath);
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || undefined;
    const browser = process.env.WABP_WEB_RUNTIME_SOCKET
      ? await launchRuntimeBrowser(profilePath, await this.mediaAllowed(whatsAppSessionId))
      : await this.chromium.launch({
      headless: true,
      userDataDir: profilePath,
      ...(executablePath ? { executablePath } : {}),
      args: puppeteerArgs()
    });
    const [existingPage] = await browser.pages();
    const page = existingPage ?? await browser.newPage();
    try { await this.chromium.preparePage?.(page); } catch (error) { await browser.close(); throw error; }
    this.browser = browser;
    this.page = page;
    this.browserWhatsAppSessionId = whatsAppSessionId;
    this.activeWhatsAppSessionId = whatsAppSessionId;
    browser.on('disconnected', () => {
      this.failBrowser(browser, 'WhatsApp Web disconnected unexpectedly. Close and reopen the window to restart it.');
    });
    page.on('error', () => {
      this.failBrowser(browser, 'WhatsApp Web crashed. Close and reopen the window to restart it.');
    });
    page.on('close', () => {
      this.failBrowser(browser, 'WhatsApp Web closed unexpectedly. Close and reopen the window to restart it.');
    });
    if (runtimeBrowsers.get(browser)?.media) {
      await browser.defaultBrowserContext().overridePermissions('https://web.whatsapp.com', []);
      page.on('popup', popup => { if (popup) this.watchPopup(browser, page, popup); });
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
      if (layoutChanged) void this.applyViewport(this.currentDisplayViewport ?? DEFAULT_VIEWPORT).then(() => this.broadcastStatus()).catch(() => undefined);
      else this.broadcastStatus();
    }).catch(() => {
      this.compactUnavailable = true;
      this.compactHealth = { state: 'unavailable', chatOpen: false, navAvailable: false };
      return null;
    });
    await this.applyViewport(this.preferredViewportForSession(whatsAppSessionId, viewport));
    await page.goto('https://web.whatsapp.com', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => {
      if (this.page === page) {
        this.lastError = errorMessage(error);
      }
    });
    if (this.page !== page) {
      throw new Error(this.lastError ?? 'WhatsApp Web stopped during startup.');
    }
    await this.startScreencast(page);
    if (this.page !== page) {
      throw new Error(this.lastError ?? 'WhatsApp Web stopped during startup.');
    }
    await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId });
  }

  private watchPopup(browser: Browser, main: Page, popup: Page) {
    const select = (target: Page) => {
      this.surfaceChange = this.surfaceChange.then(async () => {
        if (this.browser !== browser || target.isClosed() || this.page === target || new URL(target.url()).origin !== 'https://web.whatsapp.com') return;
        const old = this.cdp;
        const files = this.files;
        await Promise.all([this.cancelTouch(), this.releaseHeldMouse()]);
        if (this.browser !== browser || target.isClosed()) return;
        this.page = target;
        this.cdp = null;
        this.files = null;
        this.lastFrame = null;
        this.locationRequest = null;
        if (files) await files.close();
        if (old) await old.detach().catch(() => undefined);
        if (this.browser !== browser || this.page !== target || target.isClosed()) return;
        this.currentViewport = null;
        await target.bringToFront();
        await this.applyViewport(this.currentDisplayViewport ?? DEFAULT_VIEWPORT);
        await this.startScreencast(target);
        await this.refreshDisplay();
        this.broadcastStatus();
      }).catch(() => {
        if (this.browser === browser && this.page === popup) void popup.close().catch(() => undefined);
      });
    };
    const navigation = () => {
      if (this.browser !== browser || popup.isClosed() || popup.url() === 'about:blank') return;
      const url = new URL(popup.url());
      if (url.origin === 'https://web.whatsapp.com') select(popup);
      else {
        const viewer = this.controllerViewerId && this.viewers.get(this.controllerViewerId);
        if (viewer && viewer.visible !== false && /^https?:$/.test(url.protocol)) viewer.send('integration', { kind: 'external', url: url.href.slice(0, 2048) });
        void popup.close().catch(() => undefined);
      }
    };
    popup.on('framenavigated', frame => { if (frame === popup.mainFrame()) navigation(); });
    popup.once('close', () => { if (this.page === popup) select(main); });
    navigation();
  }

  private async mediaAllowed(sessionId: string): Promise<boolean> {
    if (process.env.WABP_WEB_MEDIA_ROLLOUT === 'public') return true;
    if (process.env.WABP_WEB_MEDIA_ROLLOUT !== 'fixtures') return false;
    const pair = new Set((process.env.WABP_WEB_MEDIA_FIXTURES || '').split(',').map(id => id.trim()).filter(Boolean));
    if (pair.size !== 2 || !pair.has(sessionId)) return false;
    const targets = await this.db.botSetting.findUnique({ where: { key: TARGET_KEY } });
    return targetSchema.array().safeParse(targets?.valueJson).data?.some(target =>
      target.sessionId === sessionId && target.designated === true && Boolean(target.groupName)) ?? false;
  }

  private async startScreencast(page: Page): Promise<void> {
    const cdp = await page.createCDPSession();
    if (this.page !== page) {
      await cdp.detach().catch(() => undefined);
      return;
    }
    this.cdp = cdp;
    await cdp.send('Page.enable');
    this.files = await WhatsAppWebFiles.attach(cdp, () => this.controllerViewerId, () => this.broadcastStatus(),
      this.browser ? runtimeBrowsers.get(this.browser)?.files : undefined);
    await this.attachIntegrations(page, cdp);
    await attachWhatsAppWebClipboard(cdp, text => {
      const viewer = this.controllerViewerId ? this.viewers.get(this.controllerViewerId) : undefined;
      if (this.cdp === cdp && viewer && viewer.visible !== false && viewer.whatsAppSessionId === this.currentWhatsAppSessionId()) viewer.send('clipboard', { text, at: Date.now() });
    });
    cdp.on('Page.screencastFrame', (event) => {
      if (this.cdp === cdp) {
        void this.handleScreencastFrame(event as ScreencastFrameEvent);
      }
    });
    await cdp.send('Page.startScreencast', SCREENCAST_OPTIONS);
  }

  private async handleScreencastFrame(event: ScreencastFrameEvent): Promise<void> {
    this.cdp?.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    const frame: LastFrame = {
      seq: ++this.frameSeq,
      dataUrl: `data:image/jpeg;base64,${event.data}`,
      width: this.currentViewport?.width ?? event.metadata?.deviceWidth ?? DEFAULT_VIEWPORT.width,
      height: this.currentViewport?.height ?? event.metadata?.deviceHeight ?? DEFAULT_VIEWPORT.height,
      receivedAt: new Date().toISOString()
    };
    this.lastFrame = frame;
    const currentWhatsAppSessionId = this.currentWhatsAppSessionId();
    for (const viewer of this.viewers.values()) {
      if (viewer.whatsAppSessionId !== currentWhatsAppSessionId) {
        continue;
      }
      if (!this.media.hasDecodedDisplay(viewer.viewerId)) viewer.send('frame', frame);
    }
  }

  private async cancelTouch(): Promise<void> {
    if (!this.touch) return;
    this.touch = null;
    await this.cdp?.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => undefined);
  }

  private async dispatchTouch(input: z.infer<typeof inputBodySchema>): Promise<boolean> {
    const cdp = this.cdp;
    if (!cdp || !['start', 'move', 'end', 'cancel', 'context'].includes(input.type ?? '')) return false;
    if (input.type === 'cancel') { await this.cancelTouch(); return true; }
    const elapsed = input.elapsed ?? 0;
    if (['start', 'move', 'context'].includes(input.type ?? '') && (input.x === undefined || input.y === undefined)) return false;
    if (input.type === 'start') {
      await this.cancelTouch();
      if (this.cdp !== cdp || this.controllerViewerId !== input.viewerId) return false;
      this.touch = { viewerId: input.viewerId, elapsed: 0 };
    }
    const touch = this.touch;
    if (!touch || touch.viewerId !== input.viewerId || elapsed < touch.elapsed) return false;
    if (input.type === 'context') {
      // Desktop WhatsApp does not consistently expose its menu for touch holds.
      // Release the native gesture before forwarding the existing right-click.
      await this.cancelTouch();
      if (this.cdp !== cdp || this.controllerViewerId !== input.viewerId) return false;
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
      if (this.touch !== touch || this.cdp !== cdp || this.controllerViewerId !== input.viewerId) return false;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: sample.x, y: sample.y, id: 0 }],
        timestamp: timestamp - (elapsed - sample.elapsed) / 1000
      });
    }
    if (this.touch !== touch || this.cdp !== cdp || this.controllerViewerId !== input.viewerId) return false;
    touch.elapsed = elapsed;
    if (ended) this.touch = null;
    await cdp.send('Input.dispatchTouchEvent', {
      type: input.type === 'start' ? 'touchStart' : ended ? 'touchEnd' : 'touchMove',
      touchPoints: ended ? [] : [{ x: input.x!, y: input.y!, id: 0 }],
      timestamp
    });
    return true;
  }

  private async dispatchCdpInput(input: z.infer<typeof inputBodySchema>): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) {
      return;
    }
    if (input.kind === 'insertText') {
      if (input.text) {
        await cdp.send('Input.insertText', { text: input.text });
      }
      return;
    }
    if (input.kind === 'wheel') {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: input.x ?? 0,
        y: input.y ?? 0,
        deltaX: input.deltaX ?? 0,
        deltaY: input.deltaY ?? 0
      });
      return;
    }
    if (input.kind === 'mouse') {
      await this.dispatchMouse(cdp, input);
      return;
    }
    if (input.kind === 'key') {
      await cdp.send('Input.dispatchKeyEvent', whatsAppWebKeyPayload(input));
    }
  }

  private async readSelectionText(): Promise<string> {
    const page = this.page;
    if (!page) {
      return '';
    }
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

  private async resizeViewer(viewerId: string, viewport: ViewportPatch, visible?: boolean): Promise<boolean> {
    const viewer = this.viewers.get(viewerId);
    if (!viewer || viewer.whatsAppSessionId !== this.currentWhatsAppSessionId()) {
      return false;
    }
    viewer.viewport = { ...viewer.viewport, ...viewport };
    if (visible !== undefined) viewer.visible = visible;
    if (visible === false) {
      await this.media.revoke(viewerId);
      if (this.controllerViewerId === viewerId) await this.setControl({ viewerId, whatsAppSessionId: viewer.whatsAppSessionId, surface: viewer.surface, mode: 'view_only' });
    }
    if (!this.page) {
      return true;
    }
    await this.applyViewport(this.preferredViewportForSession(viewer.whatsAppSessionId));
    return true;
  }

  private async applyViewport(viewport: ViewportPatch): Promise<void> {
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
            if (this.browser && runtimeBrowsers.get(this.browser)?.media) {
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
                await this.refreshDisplay();
              }
            }
            // Width-only drag frames need no database/status work.
            if (layoutChanged) this.broadcastStatus();
          }
        }
      } finally { this.viewportUpdate = null; }
    });
    await this.viewportUpdate;
  }

  private dispatchMouse(cdp: CDPSession, input: z.infer<typeof inputBodySchema>): Promise<void> {
    const run = this.mouseQueue.then(async () => {
      if (this.cdp !== cdp) return;
      const planned = planRemoteMouse(this.mouse, input, Date.now());
      for (const event of planned.events) {
        if (event.waitBefore > 0) await new Promise(resolve => setTimeout(resolve, event.waitBefore));
        if (this.cdp !== cdp) return;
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
          type: event.type,
          x,
          y,
          button: event.button,
          buttons: event.buttons,
          modifiers: 0,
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
        type: 'mouseReleased',
        x: this.mousePoint.x,
        y: this.mousePoint.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        modifiers: 0
      });
    });
    this.mouseQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private detachViewer(viewerId: string): void {
    const viewer = this.viewers.get(viewerId);
    this.viewers.delete(viewerId);
    if (viewer) this.stopAlerts(viewer);
    if (this.locationRequest?.viewer === viewer) this.locationRequest = null;
    void this.media.revoke(viewerId);
    if (this.controllerViewerId === viewerId) {
      void this.cancelTouch();
      void this.releaseHeldMouse();
      this.controllerViewerId = null;
      this.interactiveSurface = null;
      void this.auditEvent('operator_console.whatsapp_web.control.released', { viewerId, reason: 'viewer-disconnected' });
      this.files?.controlChanged();
    }
    this.broadcastStatus();
    if (!viewer || viewer.whatsAppSessionId !== this.currentWhatsAppSessionId()) {
      return;
    }
    const activeViewers = [...this.viewers.values()].filter((candidate) => candidate.whatsAppSessionId === viewer.whatsAppSessionId);
    if (activeViewers.length === 0) {
      void this.stop({ whatsAppSessionId: viewer.whatsAppSessionId }, 'last-viewer-left').catch(() => undefined);
    } else {
      void this.applyViewport(this.preferredViewportForSession(viewer.whatsAppSessionId)).catch(() => undefined);
    }
  }

  private failBrowser(browser: Browser, message: string): void {
    if (this.browser !== browser) {
      return;
    }
    this.detachBrowser();
    this.controllerViewerId = null;
    this.interactiveSurface = null;
    this.lastFrame = null;
    this.lastError = message;
    // Preserve the selected session so status exposes the failure and a retry
    // reuses its saved profile. Closing intentionally detaches before emitting events.
    void browser.close().catch(() => undefined);
    this.broadcastStatus();
    void this.auditEvent('operator_console.whatsapp_web.failed', {
      whatsAppSessionId: this.activeWhatsAppSessionId,
      error: message
    }).catch(() => undefined);
  }

  private detachBrowser(): Browser | null {
    this.notificationFeed?.abort();
    this.notificationFeed = null;
    this.locationRequest = null;
    for (const viewer of this.alerts.keys()) this.stopAlerts(viewer);
    void this.media.revoke();
    this.identityPersistence.clear();
    if (this.files) this.filesCleanup = this.files.close();
    this.files = null;
    const browser = this.browser;
    this.browser = null;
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
    this.browserWhatsAppSessionId = null;
    return browser;
  }

  private async closeBrowser(): Promise<void> {
    const browser = this.detachBrowser();
    const runtime = browser && runtimeBrowsers.get(browser);
    if (browser) {
      await browser.close().catch((error) => {
        this.lastError = errorMessage(error);
      });
    }
    if (runtime) await runtimeRequest('DELETE', '/browsers/' + runtime.id).catch(() => undefined);
    await this.filesCleanup;
  }

  private broadcastStatus(): void {
    void this.getSettings().then((settings) => {
      return Promise.all([...this.viewers.values()].map(async (viewer) => {
        const status = await this.statusWithSettings(settings, viewer.whatsAppSessionId);
        viewer.send('status', status);
      }));
    }).catch(() => undefined);
  }

  private async statusWithSettings(settings: WhatsAppWebSettings, whatsAppSessionId: string | null | undefined): Promise<WhatsAppWebStatus> {
    const selectedWhatsAppSessionId = whatsAppSessionId ?? null;
    const currentWhatsAppSessionId = this.currentWhatsAppSessionId();
    const selectedSessionIsActive = Boolean(selectedWhatsAppSessionId && selectedWhatsAppSessionId === currentWhatsAppSessionId);
    const running = selectedSessionIsActive && Boolean(this.browser && this.page);
    const starting = Boolean(this.starting);
    const identity = selectedWhatsAppSessionId
      ? await this.identityStatusForSession(selectedWhatsAppSessionId, running)
      : {};
    if (identity.identityStatus === 'mismatched' && selectedWhatsAppSessionId) {
      await this.rejectMismatchedBrowserIdentity(selectedWhatsAppSessionId, identity.observedWid ?? null);
    }
    return {
      state: selectedSessionIsActive && this.lastError && !running ? 'failed' : selectedSessionIsActive && starting ? 'starting' : running ? 'running' : 'stopped',
      running,
      starting: selectedSessionIsActive && starting,
      whatsAppSessionId: selectedWhatsAppSessionId,
      activeWhatsAppSessionId: currentWhatsAppSessionId,
      viewerCount: selectedWhatsAppSessionId
        ? [...this.viewers.values()].filter((viewer) => viewer.whatsAppSessionId === selectedWhatsAppSessionId).length
        : this.viewers.size,
      controllerViewerId: selectedSessionIsActive ? this.controllerViewerId : null,
      interactiveSurface: selectedSessionIsActive ? this.interactiveSurface : null,
      lastFrameAt: selectedSessionIsActive ? this.lastFrame?.receivedAt ?? null : null,
      lastError: selectedSessionIsActive ? this.lastError : null,
      url: selectedSessionIsActive ? this.page?.url() ?? null : null,
      title: null,
      profilePath: selectedWhatsAppSessionId ? await this.profilePath(selectedWhatsAppSessionId) : null,
      ...identity,
      mediaAvailable: Boolean(running && this.browser && runtimeBrowsers.get(this.browser)?.media),
      compactLayout: !running ? 'desktop' : this.compactUnavailable ? 'unavailable' : this.currentViewport?.deviceScaleFactor !== 2 ? 'desktop' : this.compactHealth.state === 'ready' ? 'active' : 'loading',
      chatOpen: running && this.compactHealth.chatOpen,
      backAvailable: running && (this.compactHealth.backAvailable ?? this.compactHealth.chatOpen),
      navAvailable: running && this.compactHealth.navAvailable,
      ...(selectedSessionIsActive && this.files ? { files: this.files.status() } : {}),
      settings
    };
  }

  private async switchActiveSession(whatsAppSessionId: string): Promise<void> {
    const currentWhatsAppSessionId = this.currentWhatsAppSessionId();
    if (!currentWhatsAppSessionId || currentWhatsAppSessionId === whatsAppSessionId) {
      return;
    }
    if (this.starting) {
      await this.starting.catch(() => undefined);
    }
    if (this.currentWhatsAppSessionId() !== whatsAppSessionId) {
      await this.stop({ whatsAppSessionId: currentWhatsAppSessionId }, 'session-switch');
    }
  }

  private currentWhatsAppSessionId(): string | null {
    if (this.browser && this.page && this.browserWhatsAppSessionId) {
      return this.browserWhatsAppSessionId;
    }
    return this.activeWhatsAppSessionId;
  }

  private browserSessionMatches(whatsAppSessionId: string): boolean {
    const browserWhatsAppSessionId = this.browserWhatsAppSessionId ?? this.activeWhatsAppSessionId;
    return browserWhatsAppSessionId === whatsAppSessionId;
  }

  private hasViewersForSession(whatsAppSessionId: string): boolean {
    return [...this.viewers.values()].some((viewer) => viewer.whatsAppSessionId === whatsAppSessionId);
  }

  private preferredViewportForSession(whatsAppSessionId: string, fallback: ViewportPatch = {}): ViewportPatch {
    const controller = this.controllerViewerId ? this.viewers.get(this.controllerViewerId) : undefined;
    if (controller?.whatsAppSessionId === whatsAppSessionId && controller.visible !== false && completeViewport(controller.viewport)) return controller.viewport;
    const candidates = [...this.viewers.values()]
      .filter((viewer) => viewer.whatsAppSessionId === whatsAppSessionId && viewer.visible !== false)
      .map((viewer) => viewer.viewport)
      .filter(completeViewport);
    if (candidates.length === 0) {
      return fallback;
    }
    return candidates.reduce((largest, candidate) =>
      candidate.width * candidate.height > largest.width * largest.height ? candidate : largest
    );
  }

  private async profilePath(whatsAppSessionId: string): Promise<string> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { localAuthPath: true }
    }).catch(() => null);
    return path.join(session?.localAuthPath || whatsappSessionLocalAuthPath(whatsAppSessionId), 'operator-console-browser');
  }

  private async identityStatusForSession(
    whatsAppSessionId: string,
    running: boolean
  ): Promise<Pick<WhatsAppWebStatus, 'expectedAccountWid' | 'expectedAccountPhoneNumber' | 'observedWid' | 'identityStatus'>> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: {
        account: {
          select: {
            id: true,
            identityId: true,
            wid: true,
            phoneNumber: true
          }
        }
      }
    }).catch(() => null);
    const account = session?.account ?? null;
    const observedWid = running
      ? await this.readCurrentWhatsAppWebWid().then((wid) => {
        if (wid) {
          this.observedWidBySession.set(whatsAppSessionId, wid);
        }
        return wid ?? this.observedWidBySession.get(whatsAppSessionId) ?? null;
      })
      : this.observedWidBySession.get(whatsAppSessionId) ?? null;
    if (!account) {
      return {
        observedWid,
        identityStatus: 'unknown'
      };
    }
    if (!observedWid) {
      return {
        expectedAccountWid: account.wid,
        expectedAccountPhoneNumber: account.phoneNumber,
        observedWid: null,
        identityStatus: 'unknown'
      };
    }
    if (!account.identityId) {
      return {
        expectedAccountWid: account.wid,
        expectedAccountPhoneNumber: account.phoneNumber,
        observedWid,
        identityStatus: 'unknown'
      };
    }
    const [expectedIdentity, observedIdentity] = await Promise.all([
      this.identityAddresses.resolveStableIdentityById(account.identityId, 'web'),
      this.identityAddresses.findByWid(observedWid)
    ]);
    if (!observedIdentity) {
      return {
        expectedAccountWid: expectedIdentity.addressBookWid,
        expectedAccountPhoneNumber: account.phoneNumber,
        observedWid,
        identityStatus: 'unknown'
      };
    }
    if (observedIdentity.id !== account.identityId) {
      return {
        expectedAccountWid: expectedIdentity.addressBookWid,
        expectedAccountPhoneNumber: account.phoneNumber,
        observedWid,
        identityStatus: 'mismatched'
      };
    }
    // Status is read frequently by every viewer. Persist a verified connection
    // once, and share in-flight writes between concurrent status requests.
    const identityKey = `${whatsAppSessionId}:${account.id}:${expectedIdentity.addressBookWid}`;
    let persisted = this.identityPersistence.get(identityKey);
    if (!persisted) {
      persisted = (async () => {
        const now = new Date();
        await this.db.whatsAppAccount.update({
          where: { id: account.id },
          data: {
            lastReadyAt: now
          }
        });
        await this.db.whatsAppProviderLink.upsert({
          where: {
            whatsAppAccountId_providerId: {
              whatsAppAccountId: account.id,
              providerId: 'web'
            }
          },
          create: {
            whatsAppAccountId: account.id,
            whatsAppSessionId,
            providerId: 'web',
            role: 'operator-console-browser',
            status: WhatsAppProviderLinkStatus.LINKED,
            linkedWid: expectedIdentity.addressBookWid,
            lastReadyAt: now
          },
          update: {
            whatsAppSessionId,
            role: 'operator-console-browser',
            status: WhatsAppProviderLinkStatus.LINKED,
            linkedWid: expectedIdentity.addressBookWid,
            lastReadyAt: now,
            lastError: null
          }
        });
      })().catch((error) => {
        this.identityPersistence.delete(identityKey);
        throw error;
      });
      this.identityPersistence.set(identityKey, persisted);
    }
    await persisted;
    return {
      expectedAccountWid: expectedIdentity.addressBookWid,
      expectedAccountPhoneNumber: expectedIdentity.phoneNumber ?? account.phoneNumber,
      observedWid,
      identityStatus: 'matched'
    };
  }

  private async rejectMismatchedBrowserIdentity(whatsAppSessionId: string, observedWid: string | null): Promise<void> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: {
        whatsAppAccountId: true,
        account: { select: { id: true } }
      }
    }).catch(() => null);
    const account = session?.account ?? null;
    const message = observedWid
      ? `WhatsApp Web browser is logged in as ${observedWid}, which does not match the selected account. The browser profile was cleared.`
      : 'WhatsApp Web browser identity did not match the selected account. The browser profile was cleared.';
    await this.closeBrowser();
    const profilePath = await this.profilePath(whatsAppSessionId);
    rmSync(profilePath, { recursive: true, force: true });
    mkdirSync(profilePath, { recursive: true });
    this.observedWidBySession.delete(whatsAppSessionId);
    this.lastError = message;
    await Promise.all([
      this.db.whatsAppSession.update({
        where: { id: whatsAppSessionId },
        data: {
          state: WhatsAppSessionState.FAILED,
          lastError: message,
          disconnectedAt: new Date()
        }
      }).catch(() => undefined),
      account ? this.db.whatsAppProviderLink.upsert({
        where: {
          whatsAppAccountId_providerId: {
            whatsAppAccountId: account.id,
            providerId: 'web'
          }
        },
        create: {
          whatsAppAccountId: account.id,
          whatsAppSessionId,
          providerId: 'web',
          role: 'operator-console-browser',
          status: WhatsAppProviderLinkStatus.MISMATCHED,
          linkedWid: observedWid,
          lastError: message
        },
        update: {
          whatsAppSessionId,
          role: 'operator-console-browser',
          status: WhatsAppProviderLinkStatus.MISMATCHED,
          linkedWid: observedWid,
          lastError: message
        }
      }).catch(() => undefined) : Promise.resolve()
    ]);
    await this.auditEvent('operator_console.whatsapp_web.identity.mismatched', {
      whatsAppSessionId,
      whatsAppAccountId: session?.whatsAppAccountId ?? account?.id,
      observedWid
    });
    this.broadcastStatus();
  }

  private async readCurrentWhatsAppWebWid(page = this.page): Promise<string | null> {
    if (!page || typeof page.evaluate !== 'function') {
      return null;
    }
    return page.evaluate(() => {
      const source = window as unknown as Record<string, unknown>;
      const store = source.Store as Record<string, unknown> | undefined;
      const conn = store?.Conn as Record<string, unknown> | undefined;
      const candidates: unknown[] = [
        conn?.wid,
        conn?.me,
        store?.me,
        store?.MaybeMeUser
      ];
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
        if (wid) {
          return wid;
        }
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
          const server = typeof record.server === 'string' && record.server.trim()
            ? record.server.trim()
            : 'c.us';
          return `${user}@${server}`;
        }
        if (typeof record.id === 'string') return record.id;
        return null;
      }
    }).catch(() => null);
  }

  private async auditEvent(action: string, metadataJson: Record<string, unknown> = {}): Promise<void> {
    await this.audit.record({
      action,
      targetJson: {
        feature: 'operator-console-whatsapp-web',
        ...(metadataJson.whatsAppSessionId ? { whatsAppSessionId: metadataJson.whatsAppSessionId } : {})
      },
      metadataJson
    }).catch(() => undefined);
  }
}

function normalizeSettings(value: unknown): WhatsAppWebSettings {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    overlayEnabled: typeof record.overlayEnabled === 'boolean' ? record.overlayEnabled : DEFAULT_SETTINGS.overlayEnabled,
    defaultMode: isControlMode(record.defaultMode) ? record.defaultMode : DEFAULT_SETTINGS.defaultMode
  };
}

function isControlMode(value: unknown): value is WhatsAppWebControlMode {
  return value === 'view_only' || value === 'interactive' || value === 'locked';
}

function puppeteerArgs(): string[] {
  const fromEnv = (process.env.PUPPETEER_ARGS ?? '')
    .split(',')
    .map((arg) => arg.trim())
    .filter(Boolean);
  const required = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--force-dark-mode'];
  return [...new Set([...fromEnv, ...required])];
}

function removeStaleChromiumProfileLocks(profilePath: string): void {
  if (chromiumProfileLockIsActive(path.join(profilePath, 'SingletonLock'))) {
    return;
  }
  for (const entry of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    rmSync(path.join(profilePath, entry), { force: true });
  }
}

function chromiumProfileLockIsActive(lockPath: string): boolean {
  let target = '';
  try {
    target = readlinkSync(lockPath);
  } catch {
    return false;
  }
  const separator = target.lastIndexOf('-');
  if (separator <= 0) {
    return false;
  }
  const pid = Number(target.slice(separator + 1));
  if (target.slice(0, separator) !== hostname() || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function configureWhatsAppWebUserAgent(page: Page, browser: Browser): Promise<void> {
  const defaultUserAgent = await browser.userAgent();
  const browserVersion = await browser.version();
  const userAgent = defaultUserAgent.replace(/HeadlessChrome\/\S+/, browserVersion);
  if (userAgent !== defaultUserAgent) {
    await page.setUserAgent(userAgent);
  }
}

function numberQueryValue(value: unknown): unknown {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  return Number(raw);
}

function stringQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function viewportPatch(width: number | undefined, height: number | undefined): ViewportPatch {
  const patch: ViewportPatch = {};
  if (width !== undefined) {
    patch.width = width;
  }
  if (height !== undefined) {
    patch.height = height;
  }
  return patch;
}

function completeViewport(viewport: ViewportPatch): viewport is BrowserViewport {
  return viewport.width !== undefined && viewport.height !== undefined;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
