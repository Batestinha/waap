import type { ViewportResult } from '../webCompatibility/viewport';
import { randomBytes } from 'node:crypto';
import { pasteSchema } from './whatsappWebPageTools';
import { WhatsAppWebPeers } from './whatsappWebPeers';
import { TARGET_KEY, targetSchema } from '../webCompatibility/report';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma, WhatsAppProviderLinkStatus, WhatsAppSessionState, type PrismaClient } from '@prisma/client';
import puppeteer, { type Page } from 'puppeteer';
import { z } from 'zod';
import { prisma } from '../db/prisma';
import { PrismaAuditLogger } from '../audit/auditLog';
import { BotSettingsService } from '../settings';
import type { OperatorConsoleConfig } from './types';
import { whatsappSessionLocalAuthPath } from './envFile';
import { IdentityAddressService } from '../identity/identityAddressService';
import { createWhatsAppWebStream, type WhatsAppWebStreamEvent } from './whatsappWebStream';
import type { WhatsAppWebViewport } from './whatsappWebViewport';
import type { WhatsAppWebFilesStatus } from './whatsappWebFiles';
import { Readable } from 'node:stream';
import type { EngineAction, EngineHost, WhatsAppWebEngine } from './whatsappWebEngine';
import { checkLinkedProfile, launchWhatsAppWebEngine, linkProfileWithCode, type ProfileLinkResult } from './whatsappWebEngineLaunch';
import { withCompatibilityLease } from '../webCompatibility/runtime';
import { slotHolding } from '../../../packages/primary-device-protocol/src';
import { PrimaryDeviceClient, primaryDeviceNumber } from '../primaryDevice/client';
import { normalizePhoneNumber } from '../whatsapp/accountService';
import { PrimaryDeviceViewportEngine, type PrimaryDeviceDisplayStatus, type PrimaryDeviceViewportClient } from './primaryDeviceViewportEngine';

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
  /** Present while the viewer shows the primary device's display instead of WhatsApp Web. */
  display?: PrimaryDeviceDisplayStatus['display'];
  deviceState?: PrimaryDeviceDisplayStatus['deviceState'];
  deviceDetail?: string | null;
  deviceControl?: boolean;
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

const SETTINGS_KEY = 'operatorConsole.whatsappWeb';
const DEFAULT_SETTINGS: WhatsAppWebSettings = {
  overlayEnabled: true,
  defaultMode: 'view_only'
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
  type: z.string().trim().max(32).optional(),
  elapsed: z.number().finite().min(0).max(3600000).optional(),
  samples: z.array(z.object({ x: z.number().finite(), y: z.number().finite(), elapsed: z.number().finite().min(0).max(3600000) }).strict()).max(2).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  button: z.enum(['left', 'middle', 'right', 'none']).optional(),
  buttons: z.number().int().min(0).max(31).optional(),
  clickCount: z.number().int().min(0).max(3).optional(),
  deltaX: z.number().finite().optional(),
  deltaY: z.number().finite().optional(),
  key: z.string().max(256).optional(),
  code: z.string().max(256).optional(),
  text: z.string().max(2000).optional(),
  modifiers: z.number().int().min(0).max(15).optional(),
  layout: z.enum(['auto', 'phone', 'desktop']).optional(),
  visible: z.boolean().optional(),
  width: z.number().int().min(240).max(3840).optional(),
  height: z.number().int().min(160).max(2160).optional()
}).strict();

/** What linking a workspace with the primary device found; `busy`: the workspace or a check has the profile open. */
export type WorkspaceLinkResult = ProfileLinkResult | { status: 'busy'; detail: string };

export class OperatorConsoleWhatsAppWebSessionService {
  private readonly settings: BotSettingsService;
  private readonly audit: PrismaAuditLogger;
  private readonly identityAddresses: IdentityAddressService;
  private readonly viewers = new Map<string, Viewer>();
  /** Everything that touches the browser. The service decides who may act; the engine acts. */
  private engine: WhatsAppWebEngine | null = null;
  /** Bumped whenever control changes, so an effect issued under earlier control never reaches the page. */
  private epoch = 0;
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
  private compatibilityCheck?: { sessionId: string; controller: AbortController; done: Promise<ViewportResult> } | undefined;

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma,
    private readonly chromium: Pick<typeof puppeteer, 'launch'> & { preparePage?: (page: Page) => Promise<void> } = puppeteer,
    /** The primary device, whose display the viewer shows for the accounts it holds. */
    private readonly primaryDevice: PrimaryDeviceViewportClient | null = PrimaryDeviceClient.fromEnv()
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
    if (this.compatibilityCheck || ((this.engine || this.starting) && this.currentWhatsAppSessionId() === sessionId)) {
      return Promise.resolve({ status: 'busy', build: null, detail: 'The test viewer is in use.' });
    }
    const controller = new AbortController();
    const bounded = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(groupName ? 9 * 60_000 : 210_000)]);
    const done = this.inspectTestViewport(sessionId, bounded, checkIdleProbes, groupName).finally(() => { this.compatibilityCheck = undefined; });
    this.compatibilityCheck = { sessionId, controller, done };
    return done;
  }

  /**
   * Links the account's workspace profile with a link code that the account's primary device
   * enters, in a browser of its own: operators have no device to scan the workspace's QR with.
   * A profile already logged in is only checked. Refused while a compatibility check has the
   * profile open, and while the workspace has it open unless `closeOpenWorkspace` (an operator
   * asked): then an open workspace signed in to the account is left alone, any other is closed
   * for the link and opened again after. A verified link is recorded like one an operator made.
   */
  async linkWorkspace(sessionId: string, enterCode: (code: string) => Promise<void>, signal: AbortSignal,
    options: { closeOpenWorkspace?: boolean; freshProfile?: boolean } = {}): Promise<WorkspaceLinkResult> {
    if (this.compatibilityCheck?.sessionId === sessionId) {
      return { status: 'busy', detail: 'A compatibility check is using the workspace. Try again when it finishes.' };
    }
    const open = Boolean(this.engine || this.starting) && this.currentWhatsAppSessionId() === sessionId;
    if (open && !options.closeOpenWorkspace) {
      return { status: 'busy', detail: 'The WhatsApp Web workspace is open. Close it, then link it again.' };
    }
    if (open) {
      if (!options.freshProfile && (await this.status({ whatsAppSessionId: sessionId })).identityStatus === 'matched') {
        return { status: 'already-linked', detail: 'The open workspace is signed in to this account.' };
      }
      await this.stop({ whatsAppSessionId: sessionId }, 'primary-device-link');
    }
    if (options.freshProfile) {
      // A login of the number's previous registration: WhatsApp Web may still draw its chats before it notices.
      const profilePath = await this.profilePath(sessionId);
      rmSync(profilePath, { recursive: true, force: true });
      mkdirSync(profilePath, { recursive: true });
      await this.auditEvent('operator_console.whatsapp_web.profile.cleared', { whatsAppSessionId: sessionId, reason: 'number-registered-anew' });
    }
    try {
      // The compatibility monitor must not start a journey on a profile sitting on its QR or mid-link.
      const leased = await withCompatibilityLease(this.db, `workspace-link:${randomBytes(8).toString('hex')}`,
        () => this.linkClosedWorkspace(sessionId, enterCode, signal));
      return leased.held ? leased.value : { status: 'busy', detail: 'A compatibility check is running. Try again in a few minutes.' };
    } finally {
      if (open) await this.start({ whatsAppSessionId: sessionId }, 'manual').catch(() => undefined);
    }
  }

  private async linkClosedWorkspace(sessionId: string, enterCode: (code: string) => Promise<void>, signal: AbortSignal): Promise<WorkspaceLinkResult> {
    const session = await this.db.whatsAppSession.findUnique({ where: { id: sessionId },
      select: { account: { select: { id: true, identityId: true, phoneNumber: true } } } });
    const account = session?.account;
    const phone = account?.phoneNumber?.replace(/\D/g, '') ?? '';
    if (!account?.identityId || !/^\d{6,15}$/.test(phone)) {
      return { status: 'unavailable', detail: 'The account has no number or identity to link a workspace to.' };
    }
    const profile = await this.profilePath(sessionId);
    mkdirSync(profile, { recursive: true });
    /** The account the page last showed, and whether it is this account's identity. */
    const seen: { wid: string | null; matches: boolean } = { wid: null, matches: false };
    const result = await linkProfileWithCode({ profile, phone, signal, enterCode, matchesAccount: async wid => {
      if (wid !== seen.wid) {
        seen.matches = (await this.identityAddresses.findByWid(wid))?.id === account.identityId;
        seen.wid = wid;
      }
      return seen.matches;
    } });
    const observed = seen.wid;
    // Recorded only when the core matched the account the page logged in to, never on the engine's word alone.
    if ((result.status === 'linked' || result.status === 'already-linked') && observed && seen.matches) {
      const now = new Date();
      // The same address the status check records for a verified workspace.
      const expected = await this.identityAddresses.resolveStableIdentityById(account.identityId, 'web').catch(() => null);
      const link = { whatsAppSessionId: sessionId, role: 'operator-console-browser', status: WhatsAppProviderLinkStatus.LINKED,
        linkedWid: expected?.addressBookWid ?? observed, lastReadyAt: now };
      await this.db.whatsAppProviderLink.upsert({
        where: { whatsAppAccountId_providerId: { whatsAppAccountId: account.id, providerId: 'web' } },
        create: { whatsAppAccountId: account.id, providerId: 'web', ...link },
        update: { ...link, lastError: null }
      });
    }
    await this.auditEvent('operator_console.whatsapp_web.workspace_linked', { whatsAppSessionId: sessionId, status: result.status, via: 'primary-device' });
    return result;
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
    let observed: string | null = null;
    let identityMatches = false;
    // The engine reports the account it sees; the core decides whether it belongs to this profile.
    return checkLinkedProfile({ profile, phone, signal, checkIdleProbes, groupName, launcher: this.chromium, matchesAccount: async wid => {
      if (wid !== observed) {
        identityMatches = (await this.identityAddresses.findByWid(wid))?.id === account.identityId;
        observed = wid;
      }
      return identityMatches;
    } });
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

    if (this.engine?.isOpen) {
      if (this.browserSessionMatches(whatsAppSessionId)) {
        this.activeWhatsAppSessionId = whatsAppSessionId;
        await this.applyViewport(requestedViewport);
        this.broadcastStatus();
        return this.status({ whatsAppSessionId });
      }
      await this.closeBrowser();
      this.activeWhatsAppSessionId = null;
    } else if (this.engine) {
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
    await Promise.all([this.media.revoke(), this.nextEpoch()]);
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
    await this.engine?.reload().catch((error) => {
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
      await Promise.all([revoked, this.nextEpoch()]);
      await this.auditEvent(next ? 'operator_console.whatsapp_web.control.acquired' : 'operator_console.whatsapp_web.control.released',
        { viewerId: input.viewerId, surface: input.surface, mode: input.mode });
    }
    this.engine?.filesControlChanged();
    await this.applyViewport(this.preferredViewportForSession(input.whatsAppSessionId));
    this.broadcastStatus();
    return this.status(input);
  }

  /** A new control epoch: the engine releases held input and refuses anything issued before it. */
  private async nextEpoch(): Promise<void> {
    this.epoch += 1;
    await this.engine?.control(this.epoch);
  }

  async dispatchInput(rawInput: unknown): Promise<WhatsAppWebInputResult> {
    const input = inputBodySchema.parse(rawInput ?? {});
    if (input.kind === 'resize') {
      return { accepted: await this.resizeViewer(input.viewerId, { ...viewportPatch(input.width, input.height), ...(input.layout ? { layout: input.layout } : {}) }, input.visible) };
    }
    if (this.controllerViewerId !== input.viewerId || !this.engine) {
      return { accepted: false };
    }
    const { viewerId: _viewer, layout: _layout, visible: _visible, width: _width, height: _height, ...effect } = input;
    return this.engine.input(this.epoch, { ...effect, kind: input.kind });
  }

  async uploadFile(query: unknown, body: unknown): Promise<{ accepted: true }> {
    const input = z.object({ viewerId: z.string().min(1).max(128), requestId: z.string().uuid(), filename: z.string().min(1).max(512) }).parse(query);
    if (!this.engine || !(body instanceof Readable)) throw new Error('File selection is unavailable.');
    await this.engine.uploadFile(input.viewerId, input.requestId, input.filename, body);
    return { accepted: true };
  }

  async finishFiles(body: unknown): Promise<{ accepted: true }> {
    const input = z.object({ viewerId: z.string().min(1).max(128), requestId: z.string().uuid(), cancel: z.boolean().default(false) }).parse(body);
    if (!this.engine) throw new Error('File selection is unavailable.');
    await this.engine.finishFiles(input.viewerId, input.requestId, input.cancel);
    return { accepted: true };
  }

  async downloadFile(query: unknown, reply: FastifyReply): Promise<unknown> {
    const input = z.object({ viewerId: z.string().min(1).max(128), id: z.string().uuid() }).parse(query);
    if (!this.engine) throw new Error('Download is unavailable.');
    const file = await this.engine.downloadFile(input.viewerId, input.id);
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

  private locationRequest: { viewer: Viewer; id: string } | null = null;
  private alerts = new Map<Viewer, () => Promise<void>>();

  private stopAlerts(viewer: Viewer) {
    const release = this.alerts.get(viewer);
    this.alerts.delete(viewer);
    void release?.().catch(() => undefined);
  }

  async integration(viewerId: string, raw: unknown) {
    const { action } = z.object({ action: z.enum(['tree', 'focus', 'activate', 'copy', 'paste', 'screenshot', 'image', 'drop', 'location', 'notifications', 'open-chat-panel']) }).parse(raw);
    const viewer = this.viewers.get(viewerId);
    const engine = this.engine;
    const authorize = () => {
      if (!viewer || !engine || engine !== this.engine || viewer !== this.viewers.get(viewerId) ||
          viewer.visible === false || viewer.whatsAppSessionId !== this.browserWhatsAppSessionId ||
          !engine.media || !engine.onWhatsAppWeb() ||
          (action !== 'tree' && action !== 'notifications' && this.controllerViewerId !== viewerId)) {
        throw Object.assign(new Error('This WhatsApp viewer action is unavailable.'), { statusCode: 403 });
      }
    };
    authorize();
    if (!engine || !viewer) throw new Error('Viewer unavailable.');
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
    // Control-bound actions carry the epoch they were issued under; the engine refuses them once it changes.
    const epoch = action === 'tree' ? null : this.epoch;
    const run = async (effect: EngineAction) => {
      const result = await engine.action(epoch, viewerId, effect);
      authorize();
      return result;
    };
    if (action === 'location') {
      const position = z.object({ id: z.string().uuid(), point: z.object({
        latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().nonnegative()
      }).nullable() }).parse(raw);
      if (this.locationRequest?.id !== position.id || this.locationRequest.viewer !== viewer) throw new Error('Location request expired.');
      this.locationRequest = null;
      return run({ action: 'location', id: position.id, point: position.point });
    }
    if (action === 'open-chat-panel') {
      const input = z.object({
        chatId: z.string().regex(/^[A-Za-z0-9_-]+@(g\.us|s\.whatsapp\.net|c\.us|lid)$/).max(128),
        panel: z.enum(['chat', 'info', 'search', 'media', 'starred', 'privacy', 'security', 'report', 'lock', 'call'])
      }).parse(raw);
      const identity = await this.identityStatusForSession(viewer.whatsAppSessionId, true);
      authorize();
      if (identity.identityStatus !== 'matched' || !identity.observedWid) {
        throw Object.assign(new Error('The linked WhatsApp account could not be verified.'), { statusCode: 409 });
      }
      return run({ action, ...input, expectedWid: identity.observedWid });
    }
    if (action === 'tree') return run({ action: 'tree' });
    if (action === 'focus' || action === 'activate') {
      const { id } = z.object({ id: z.string().uuid() }).parse(raw);
      return run({ action, id });
    }
    if (action === 'copy') return run({ action: 'copy' });
    if (action === 'paste') {
      const { text, html } = pasteSchema.parse(raw);
      const release = await this.media.grant(viewerId, 'clipboard-sanitized-write');
      try { authorize(); await run({ action: 'paste', text, html }); } finally { await release(); }
      return { accepted: true };
    }
    if (action === 'image') {
      const release = await this.media.grant(viewerId, 'clipboard-read');
      try { authorize(); return await run({ action: 'image' }); } finally { await release(); }
    }
    if (action === 'screenshot') return run({ action: 'screenshot' });
    const { x, y } = z.object({ x: z.number().min(0).max(3840), y: z.number().min(0).max(2160) }).parse(raw);
    return run({ action: 'drop', x, y });
  }

  readonly media = new WhatsAppWebPeers(viewerId => {
    const viewer = this.viewers.get(viewerId);
    const engine = this.engine;
    if (!viewer || viewer.visible === false || !engine?.media || !engine.instance || viewer.whatsAppSessionId !== this.browserWhatsAppSessionId ||
        !engine.onWhatsAppWeb()) return undefined;
    return { connection: viewer, browser: engine, instance: engine.instance, controller: viewerId === this.controllerViewerId };
  }, async () => {
    if (!this.engine) throw new Error('Viewer is unavailable.');
    return this.engine.region();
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
    const deviceNumber = await this.primaryDeviceDisplayFor(whatsAppSessionId);
    if (deviceNumber && this.primaryDevice) {
      let device: PrimaryDeviceViewportEngine | null = null;
      device = new PrimaryDeviceViewportEngine(this.primaryDevice, deviceNumber,
        this.engineHost(() => device !== null && this.engine === device));
      this.engine = device;
      this.browserWhatsAppSessionId = whatsAppSessionId;
      this.activeWhatsAppSessionId = whatsAppSessionId;
      await device.control(this.epoch);
      try {
        // The device's display takes the viewers' size, as WhatsApp Web's window does.
        await device.open(this.preferredViewportForSession(whatsAppSessionId, viewport));
      } catch (error) {
        if (this.engine === device) this.detachBrowser();
        await device.close();
        throw error;
      }
      if (this.engine !== device) throw new Error(this.lastError ?? 'The primary device display stopped during startup.');
      await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId, display: 'primary-device' });
      return;
    }
    const profilePath = await this.profilePath(whatsAppSessionId);
    expireQuarantinedProfiles(profilePath);
    const media = process.env.WABP_WEB_RUNTIME_SOCKET ? await this.mediaAllowed(whatsAppSessionId) : false;
    let engine: WhatsAppWebEngine | null = null;
    engine = await launchWhatsAppWebEngine({ profile: profilePath, media, launcher: this.chromium,
      host: this.engineHost(() => engine !== null && this.engine === engine) });
    this.engine = engine;
    this.browserWhatsAppSessionId = whatsAppSessionId;
    this.activeWhatsAppSessionId = whatsAppSessionId;
    await engine.control(this.epoch);
    await engine.open(this.preferredViewportForSession(whatsAppSessionId, viewport));
    if (this.engine !== engine) throw new Error(this.lastError ?? 'WhatsApp Web stopped during startup.');
    await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId });
  }

  /**
   * The number to show on the primary device's display, when the device holds this session's
   * account and its sidecar offers the display with input; otherwise null and the viewer opens WhatsApp Web.
   */
  private async primaryDeviceDisplayFor(whatsAppSessionId: string): Promise<string | null> {
    if (!this.primaryDevice) return null;
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { account: { select: { phoneNumber: true } } }
    }).catch(() => null);
    const number = primaryDeviceNumber(normalizePhoneNumber(session?.account?.phoneNumber ?? ''));
    if (!number) return null;
    try {
      const [display, inventory] = await Promise.all([this.primaryDevice.viewport(), this.primaryDevice.inventory()]);
      // Without input (the compositor runs without the Weston module) nobody could act on the device.
      if (!display?.available || !display.input) return null;
      return slotHolding(inventory.slots, number)?.state === 'registered' ? number : null;
    } catch {
      return null;
    }
  }

  /** What the engine reports, applied only while it is still this service's engine. */
  private engineHost(current: () => boolean): EngineHost {
    const controller = () => {
      const viewer = this.controllerViewerId ? this.viewers.get(this.controllerViewerId) : undefined;
      return viewer && viewer.visible !== false && viewer.whatsAppSessionId === this.browserWhatsAppSessionId ? viewer : undefined;
    };
    return {
      frame: ({ data, width, height }) => {
        if (!current()) return;
        const frame: LastFrame = { seq: ++this.frameSeq, dataUrl: `data:image/jpeg;base64,${data}`, width, height, receivedAt: new Date().toISOString() };
        this.lastFrame = frame;
        const currentWhatsAppSessionId = this.currentWhatsAppSessionId();
        for (const viewer of this.viewers.values()) {
          if (viewer.whatsAppSessionId !== currentWhatsAppSessionId) continue;
          if (!this.media.hasDecodedDisplay(viewer.viewerId)) viewer.send('frame', frame);
        }
      },
      failed: message => { if (current()) this.failBrowser(message); },
      error: message => { if (current()) this.lastError = message; },
      changed: () => { if (current()) this.broadcastStatus(); },
      surfaceChanged: () => {
        if (!current()) return;
        this.lastFrame = null;
        this.locationRequest = null;
      },
      clipboard: text => {
        const viewer = current() ? controller() : undefined;
        if (viewer) viewer.send('clipboard', { text, at: Date.now() });
      },
      link: url => {
        const viewer = current() ? controller() : undefined;
        if (viewer) viewer.send('integration', { kind: 'external', url });
      },
      location: id => {
        const viewer = current() ? controller() : undefined;
        if (!viewer) return;
        this.locationRequest = { id, viewer };
        viewer.send('integration', { kind: 'location', id });
      },
      notification: (action, id) => {
        if (!current()) return;
        for (const viewer of this.alerts.keys()) if (viewer.whatsAppSessionId === this.browserWhatsAppSessionId) {
          viewer.send('integration', { kind: 'notification', action, id });
        }
      },
      displayReset: async () => { if (current()) await this.refreshDisplay(); },
      controllerViewerId: () => this.controllerViewerId
    };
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
    if (!this.engine) {
      return true;
    }
    await this.applyViewport(this.preferredViewportForSession(viewer.whatsAppSessionId));
    return true;
  }

  private async applyViewport(viewport: ViewportPatch): Promise<void> {
    await this.engine?.setViewport(viewport);
  }

  private detachViewer(viewerId: string): void {
    const viewer = this.viewers.get(viewerId);
    this.viewers.delete(viewerId);
    if (viewer) this.stopAlerts(viewer);
    if (this.locationRequest?.viewer === viewer) this.locationRequest = null;
    this.engine?.forgetViewer(viewerId);
    void this.media.revoke(viewerId);
    if (this.controllerViewerId === viewerId) {
      this.controllerViewerId = null;
      this.interactiveSurface = null;
      void this.nextEpoch().catch(() => undefined);
      void this.auditEvent('operator_console.whatsapp_web.control.released', { viewerId, reason: 'viewer-disconnected' });
      this.engine?.filesControlChanged();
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

  private failBrowser(message: string): void {
    this.detachBrowser();
    this.controllerViewerId = null;
    this.interactiveSurface = null;
    this.epoch += 1;
    this.lastFrame = null;
    this.lastError = message;
    // Preserve the selected session so status exposes the failure and a retry
    // reuses its saved profile. Closing intentionally detaches before emitting events.
    this.broadcastStatus();
    void this.auditEvent('operator_console.whatsapp_web.failed', {
      whatsAppSessionId: this.activeWhatsAppSessionId,
      error: message
    }).catch(() => undefined);
  }

  private detachBrowser(): WhatsAppWebEngine | null {
    this.locationRequest = null;
    for (const viewer of this.alerts.keys()) this.stopAlerts(viewer);
    void this.media.revoke();
    this.identityPersistence.clear();
    const engine = this.engine;
    this.engine = null;
    this.browserWhatsAppSessionId = null;
    return engine;
  }

  private async closeBrowser(): Promise<void> {
    const engine = this.detachBrowser();
    if (!engine) return;
    await engine.close().catch((error) => {
      this.lastError = errorMessage(error);
    });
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
    const running = selectedSessionIsActive && Boolean(this.engine?.isOpen);
    const starting = Boolean(this.starting);
    const identity = selectedWhatsAppSessionId
      ? await this.identityStatusForSession(selectedWhatsAppSessionId, running)
      : {};
    if (identity.identityStatus === 'mismatched' && selectedWhatsAppSessionId) {
      await this.rejectMismatchedBrowserIdentity(selectedWhatsAppSessionId, identity.observedWid ?? null);
    }
    const files = this.engine?.filesStatus();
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
      url: selectedSessionIsActive ? this.engine?.url() ?? null : null,
      title: null,
      profilePath: selectedWhatsAppSessionId ? await this.profilePath(selectedWhatsAppSessionId) : null,
      ...identity,
      mediaAvailable: Boolean(running && this.engine?.media),
      ...(this.engine?.layout(running) ?? { compactLayout: 'desktop' as const, chatOpen: false, backAvailable: false, navAvailable: false }),
      ...(selectedSessionIsActive && this.engine instanceof PrimaryDeviceViewportEngine ? this.engine.status() : {}),
      ...(selectedSessionIsActive && files ? { files } : {}),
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
    if (this.engine?.isOpen && this.browserWhatsAppSessionId) {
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
    if (this.engine instanceof PrimaryDeviceViewportEngine && this.browserWhatsAppSessionId === whatsAppSessionId) {
      // The device sidecar proved the account on the display itself. This is not a WhatsApp Web
      // connection, so nothing is recorded for the Web provider.
      return {
        expectedAccountWid: account?.wid ?? null,
        expectedAccountPhoneNumber: account?.phoneNumber ?? null,
        observedWid: null,
        identityStatus: running && this.engine.proved() ? 'matched' : 'unknown'
      };
    }
    const observedWid = running
      ? await (this.engine?.account() ?? Promise.resolve(null)).then((wid) => {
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
      ? `WhatsApp Web browser is logged in as ${observedWid}, which does not match the selected account. The browser profile was set aside and is deleted after 7 days.`
      : 'WhatsApp Web browser identity did not match the selected account. The browser profile was set aside and is deleted after 7 days.';
    await this.closeBrowser();
    const profilePath = await this.profilePath(whatsAppSessionId);
    quarantineProfile(profilePath);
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

const QUARANTINE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A profile logged in to the wrong account is moved aside, not deleted, in case the mismatch
 * was a misreading. Only the newest one is kept, and it is deleted after 7 days.
 */
export function quarantineProfile(profilePath: string, now = Date.now()): void {
  const parent = path.dirname(profilePath);
  const prefix = path.basename(profilePath) + '.quarantine-';
  for (const entry of readdirSync(parent)) {
    if (entry.startsWith(prefix)) rmSync(path.join(parent, entry), { recursive: true, force: true });
  }
  if (existsSync(profilePath)) renameSync(profilePath, path.join(parent, prefix + now));
}

/** Deletes a set-aside profile once its 7 days are over. */
export function expireQuarantinedProfiles(profilePath: string, now = Date.now()): void {
  const parent = path.dirname(profilePath);
  const prefix = path.basename(profilePath) + '.quarantine-';
  let entries: string[];
  try { entries = readdirSync(parent); } catch { return; }
  for (const entry of entries) {
    const at = Number(entry.slice(prefix.length));
    if (entry.startsWith(prefix) && Number.isFinite(at) && now - at > QUARANTINE_MS) rmSync(path.join(parent, entry), { recursive: true, force: true });
  }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
