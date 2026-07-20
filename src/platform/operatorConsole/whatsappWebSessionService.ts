import { mkdirSync, readlinkSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma, type PrismaClient } from '@prisma/client';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer';
import { z } from 'zod';
import { prisma } from '../db/prisma';
import { PrismaAuditLogger } from '../audit/auditLog';
import { BotSettingsService } from '../settings';
import type { OperatorConsoleConfig } from './types';

export type WhatsAppWebControlMode = 'view_only' | 'interactive' | 'locked';
export type WhatsAppWebStartMode = 'manual' | 'on_page_open' | 'on_overlay_open';
export type WhatsAppWebSurface = 'page' | 'overlay';

export interface WhatsAppWebSettings {
  overlayEnabled: boolean;
  defaultMode: WhatsAppWebControlMode;
  startMode: WhatsAppWebStartMode;
  idleTimeoutMs: number;
  keepRunningWhileHidden: boolean;
}

export interface WhatsAppWebStatus {
  state: 'stopped' | 'starting' | 'running' | 'failed';
  running: boolean;
  starting: boolean;
  viewerCount: number;
  controllerViewerId: string | null;
  interactiveSurface: WhatsAppWebSurface | null;
  lastFrameAt: string | null;
  lastError: string | null;
  url: string | null;
  title: string | null;
  profilePath: string;
  settings: WhatsAppWebSettings;
}

type StreamSend = (event: string, data: unknown) => void;

interface Viewer {
  viewerId: string;
  surface: WhatsAppWebSurface;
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
  overlayEnabled: false,
  defaultMode: 'view_only',
  startMode: 'manual',
  idleTimeoutMs: 300000,
  keepRunningWhileHidden: false
};

const DEFAULT_VIEWPORT = {
  width: 1280,
  height: 900
};

const streamQuerySchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  surface: z.enum(['page', 'overlay']).default('page'),
  autostart: z.preprocess(booleanQueryValue, z.boolean().default(false)),
  width: z.preprocess(numberQueryValue, z.number().int().min(320).max(3840).optional()),
  height: z.preprocess(numberQueryValue, z.number().int().min(240).max(2160).optional())
});

const settingsPatchSchema = z.object({
  overlayEnabled: z.boolean().optional(),
  defaultMode: z.enum(['view_only', 'interactive', 'locked']).optional(),
  startMode: z.enum(['manual', 'on_page_open', 'on_overlay_open']).optional(),
  idleTimeoutMs: z.number().int().min(0).max(86400000).optional(),
  keepRunningWhileHidden: z.boolean().optional()
}).strict();

const controlBodySchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  surface: z.enum(['page', 'overlay']).default('page'),
  mode: z.enum(['view_only', 'interactive', 'locked'])
});

const inputBodySchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  kind: z.enum(['mouse', 'wheel', 'key', 'insertText', 'resize']),
  type: z.string().trim().optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  button: z.enum(['left', 'middle', 'right', 'none']).optional(),
  clickCount: z.number().int().min(0).max(3).optional(),
  deltaX: z.number().finite().optional(),
  deltaY: z.number().finite().optional(),
  key: z.string().optional(),
  code: z.string().optional(),
  text: z.string().max(2000).optional(),
  modifiers: z.number().int().min(0).max(15).optional(),
  width: z.number().int().min(320).max(3840).optional(),
  height: z.number().int().min(240).max(2160).optional()
}).strict();

export class OperatorConsoleWhatsAppWebSessionService {
  private readonly settings: BotSettingsService;
  private readonly audit: PrismaAuditLogger;
  private readonly viewers = new Map<string, Viewer>();
  private browser: Browser | null = null;
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  private starting: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private controllerViewerId: string | null = null;
  private interactiveSurface: WhatsAppWebSurface | null = null;
  private lastFrame: LastFrame | null = null;
  private frameSeq = 0;
  private lastError: string | null = null;

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma
  ) {
    this.settings = new BotSettingsService(db);
    this.audit = new PrismaAuditLogger(db);
  }

  async status(): Promise<WhatsAppWebStatus> {
    return this.statusWithSettings(await this.getSettings());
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
    this.scheduleIdleStop(next);
    return {
      settings: next,
      status: this.statusWithSettings(next)
    };
  }

  async start(source: WhatsAppWebSurface | 'manual' = 'manual', viewport: Partial<typeof DEFAULT_VIEWPORT> = {}): Promise<WhatsAppWebStatus> {
    if (this.browser && this.page) {
      await this.applyViewport(viewport);
      await this.scheduleIdleStopFromCurrentSettings();
      return this.status();
    }
    if (this.starting) {
      await this.starting;
      await this.scheduleIdleStopFromCurrentSettings();
      return this.status();
    }

    this.lastError = null;
    this.clearIdleTimer();
    this.starting = this.launchBrowser(source, viewport)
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
    await this.scheduleIdleStopFromCurrentSettings();
    return this.status();
  }

  async stop(reason = 'manual'): Promise<WhatsAppWebStatus> {
    this.clearIdleTimer();
    this.controllerViewerId = null;
    this.interactiveSurface = null;
    await this.auditEvent('operator_console.whatsapp_web.stopped', { reason });
    await this.closeBrowser();
    this.broadcastStatus();
    return this.status();
  }

  async reload(): Promise<WhatsAppWebStatus> {
    await this.start('manual');
    await this.page?.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => {
      this.lastError = errorMessage(error);
    });
    await this.auditEvent('operator_console.whatsapp_web.reloaded');
    this.broadcastStatus();
    return this.status();
  }

  async clearProfile(rawInput: unknown): Promise<{ cleared: true; status: WhatsAppWebStatus }> {
    const input = z.object({ confirm: z.literal(true) }).parse(rawInput ?? {});
    void input;
    await this.stop('profile-clear');
    rmSync(this.profilePath(), { recursive: true, force: true });
    mkdirSync(this.profilePath(), { recursive: true });
    this.lastFrame = null;
    this.lastError = null;
    await this.auditEvent('operator_console.whatsapp_web.profile.cleared');
    this.broadcastStatus();
    return { cleared: true, status: await this.status() };
  }

  async setControl(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const input = controlBodySchema.parse(rawInput ?? {});
    if (input.mode === 'interactive') {
      this.controllerViewerId = input.viewerId;
      this.interactiveSurface = input.surface;
      await this.auditEvent('operator_console.whatsapp_web.control.acquired', {
        viewerId: input.viewerId,
        surface: input.surface
      });
    } else if (this.controllerViewerId === input.viewerId) {
      await this.auditEvent('operator_console.whatsapp_web.control.released', {
        viewerId: input.viewerId,
        surface: input.surface,
        mode: input.mode
      });
      this.controllerViewerId = null;
      this.interactiveSurface = null;
    }
    this.broadcastStatus();
    return this.status();
  }

  async dispatchInput(rawInput: unknown): Promise<{ accepted: boolean }> {
    const input = inputBodySchema.parse(rawInput ?? {});
    if (this.controllerViewerId !== input.viewerId || !this.cdp) {
      return { accepted: false };
    }
    if (input.kind === 'resize') {
      await this.applyViewport(viewportPatch(input.width, input.height));
      return { accepted: true };
    }
    if (!this.page) {
      return { accepted: false };
    }
    await this.dispatchCdpInput(input);
    return { accepted: true };
  }

  async stream(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = streamQuerySchema.parse(request.query ?? {});
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });

    const send: StreamSend = (event, data) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        return;
      }
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const viewer: Viewer = {
      viewerId: query.viewerId,
      surface: query.surface,
      send
    };
    this.viewers.set(query.viewerId, viewer);
    this.clearIdleTimer();
    send('status', this.statusWithSettings(await this.getSettings()));
    if (this.lastFrame) {
      send('frame', this.lastFrame);
    }

    const heartbeat = setInterval(() => send('heartbeat', { at: new Date().toISOString() }), 15000);
    heartbeat.unref();
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      this.detachViewer(query.viewerId);
    });

    if (query.autostart) {
      void this.start(query.surface, viewportPatch(query.width, query.height)).catch((error) => {
        send('error', { message: errorMessage(error) });
      });
    }
  }

  async shutdown(): Promise<void> {
    this.clearIdleTimer();
    await this.closeBrowser();
  }

  private async launchBrowser(source: WhatsAppWebSurface | 'manual', viewport: Partial<typeof DEFAULT_VIEWPORT>): Promise<void> {
    const profilePath = this.profilePath();
    mkdirSync(profilePath, { recursive: true });
    removeStaleChromiumProfileLocks(profilePath);
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || undefined;
    const browser = await puppeteer.launch({
      headless: true,
      userDataDir: profilePath,
      ...(executablePath ? { executablePath } : {}),
      args: puppeteerArgs()
    });
    const [existingPage] = await browser.pages();
    const page = existingPage ?? await browser.newPage();
    this.browser = browser;
    this.page = page;
    browser.on('disconnected', () => {
      this.browser = null;
      this.page = null;
      this.cdp = null;
      this.controllerViewerId = null;
      this.interactiveSurface = null;
      this.broadcastStatus();
    });
    page.on('close', () => {
      this.page = null;
      this.cdp = null;
      this.broadcastStatus();
    });
    await configureWhatsAppWebUserAgent(page, browser);
    await this.applyViewport(viewport);
    await page.goto('https://web.whatsapp.com', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((error) => {
      this.lastError = errorMessage(error);
    });
    await this.startScreencast(page);
    await this.auditEvent('operator_console.whatsapp_web.started', { source });
  }

  private async startScreencast(page: Page): Promise<void> {
    const cdp = await page.createCDPSession();
    this.cdp = cdp;
    await cdp.send('Page.enable');
    cdp.on('Page.screencastFrame', (event) => {
      void this.handleScreencastFrame(event as ScreencastFrameEvent);
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 72,
      everyNthFrame: 1
    });
  }

  private async handleScreencastFrame(event: ScreencastFrameEvent): Promise<void> {
    this.cdp?.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    const frame: LastFrame = {
      seq: ++this.frameSeq,
      dataUrl: `data:image/jpeg;base64,${event.data}`,
      width: event.metadata?.deviceWidth ?? DEFAULT_VIEWPORT.width,
      height: event.metadata?.deviceHeight ?? DEFAULT_VIEWPORT.height,
      receivedAt: new Date().toISOString()
    };
    this.lastFrame = frame;
    for (const viewer of this.viewers.values()) {
      viewer.send('frame', frame);
    }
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
      const type = input.type === 'down'
        ? 'mousePressed'
        : input.type === 'up'
          ? 'mouseReleased'
          : 'mouseMoved';
      await cdp.send('Input.dispatchMouseEvent', {
        type,
        x: input.x ?? 0,
        y: input.y ?? 0,
        button: input.button ?? 'left',
        clickCount: input.clickCount ?? (type === 'mouseMoved' ? 0 : 1)
      });
      return;
    }
    if (input.kind === 'key') {
      const keyType = input.type === 'up' ? 'keyUp' : 'keyDown';
      const payload: {
        type: 'keyDown' | 'keyUp';
        key?: string;
        code?: string;
        text?: string;
        modifiers: number;
      } = {
        type: keyType,
        modifiers: input.modifiers ?? 0
      };
      if (input.key !== undefined) {
        payload.key = input.key;
      }
      if (input.code !== undefined) {
        payload.code = input.code;
      }
      if (keyType === 'keyDown' && input.text) {
        payload.text = input.text;
      }
      await cdp.send('Input.dispatchKeyEvent', payload);
    }
  }

  private async applyViewport(viewport: Partial<typeof DEFAULT_VIEWPORT>): Promise<void> {
    const page = this.page;
    if (!page) {
      return;
    }
    await page.setViewport({
      width: viewport.width ?? DEFAULT_VIEWPORT.width,
      height: viewport.height ?? DEFAULT_VIEWPORT.height,
      deviceScaleFactor: 1
    });
  }

  private detachViewer(viewerId: string): void {
    this.viewers.delete(viewerId);
    if (this.controllerViewerId === viewerId) {
      this.controllerViewerId = null;
      this.interactiveSurface = null;
      void this.auditEvent('operator_console.whatsapp_web.control.released', { viewerId, reason: 'viewer-disconnected' });
    }
    this.broadcastStatus();
    void this.getSettings().then((settings) => this.scheduleIdleStop(settings)).catch(() => undefined);
  }

  private scheduleIdleStop(settings: WhatsAppWebSettings): void {
    this.clearIdleTimer();
    if (this.viewers.size > 0 || settings.keepRunningWhileHidden || settings.idleTimeoutMs <= 0 || !this.browser) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      void this.stop('idle-timeout').catch(() => undefined);
    }, settings.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private async scheduleIdleStopFromCurrentSettings(): Promise<void> {
    this.scheduleIdleStop(await this.getSettings());
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) {
      return;
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async closeBrowser(): Promise<void> {
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    this.cdp = null;
    if (browser) {
      await browser.close().catch((error) => {
        this.lastError = errorMessage(error);
      });
    }
  }

  private broadcastStatus(): void {
    void this.getSettings().then((settings) => {
      const status = this.statusWithSettings(settings);
      for (const viewer of this.viewers.values()) {
        viewer.send('status', status);
      }
    }).catch(() => undefined);
  }

  private statusWithSettings(settings: WhatsAppWebSettings): WhatsAppWebStatus {
    const running = Boolean(this.browser && this.page);
    const starting = Boolean(this.starting);
    return {
      state: starting ? 'starting' : running ? 'running' : this.lastError ? 'failed' : 'stopped',
      running,
      starting,
      viewerCount: this.viewers.size,
      controllerViewerId: this.controllerViewerId,
      interactiveSurface: this.interactiveSurface,
      lastFrameAt: this.lastFrame?.receivedAt ?? null,
      lastError: this.lastError,
      url: this.page?.url() ?? null,
      title: null,
      profilePath: this.profilePath(),
      settings
    };
  }

  private profilePath(): string {
    return path.join('/app/data/operator-console-whatsapp-web', 'default');
  }

  private async auditEvent(action: string, metadataJson: Record<string, unknown> = {}): Promise<void> {
    await this.audit.record({
      action,
      targetJson: { feature: 'operator-console-whatsapp-web' },
      metadataJson
    }).catch(() => undefined);
  }
}

function normalizeSettings(value: unknown): WhatsAppWebSettings {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return {
    overlayEnabled: typeof record.overlayEnabled === 'boolean' ? record.overlayEnabled : DEFAULT_SETTINGS.overlayEnabled,
    defaultMode: isControlMode(record.defaultMode) ? record.defaultMode : DEFAULT_SETTINGS.defaultMode,
    startMode: isStartMode(record.startMode) ? record.startMode : DEFAULT_SETTINGS.startMode,
    idleTimeoutMs: normalizeIdleTimeout(record.idleTimeoutMs),
    keepRunningWhileHidden: typeof record.keepRunningWhileHidden === 'boolean'
      ? record.keepRunningWhileHidden
      : DEFAULT_SETTINGS.keepRunningWhileHidden
  };
}

function isControlMode(value: unknown): value is WhatsAppWebControlMode {
  return value === 'view_only' || value === 'interactive' || value === 'locked';
}

function isStartMode(value: unknown): value is WhatsAppWebStartMode {
  return value === 'manual' || value === 'on_page_open' || value === 'on_overlay_open';
}

function normalizeIdleTimeout(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return DEFAULT_SETTINGS.idleTimeoutMs;
  }
  return Math.min(86400000, Math.trunc(numeric));
}

function puppeteerArgs(): string[] {
  const fromEnv = (process.env.PUPPETEER_ARGS ?? '')
    .split(',')
    .map((arg) => arg.trim())
    .filter(Boolean);
  const required = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];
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

function booleanQueryValue(value: unknown): unknown {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === 'true' || raw === '1' || raw === true) {
    return true;
  }
  if (raw === 'false' || raw === '0' || raw === false || raw === undefined) {
    return false;
  }
  return raw;
}

function numberQueryValue(value: unknown): unknown {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  return Number(raw);
}

function viewportPatch(width: number | undefined, height: number | undefined): Partial<typeof DEFAULT_VIEWPORT> {
  const patch: Partial<typeof DEFAULT_VIEWPORT> = {};
  if (width !== undefined) {
    patch.width = width;
  }
  if (height !== undefined) {
    patch.height = height;
  }
  return patch;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
