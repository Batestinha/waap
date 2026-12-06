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
import { placementRefusal, placeWindow, type DisplayPreference, type LaneDisplay, type OpenWindow } from './viewerPlacement';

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
  /** Where the account's window opened: the primary device's display or WhatsApp Web. Absent until placed. */
  display?: LaneDisplay;
  deviceState?: PrimaryDeviceDisplayStatus['deviceState'];
  deviceDetail?: string | null;
  deviceControl?: boolean;
  /** Why the account's window waits instead of opening; it opens when a window is free. */
  placementNotice?: string | null;
  /** Where else the open window could show the account now, for the operator's switch. */
  alternativeDisplay?: LaneDisplay | null;
  /** Every open window, of every account. */
  windows?: WhatsAppWebWindow[];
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

/**
 * How many WhatsApp Web windows may be open at once (WABP_WHATSAPP_WEB_WINDOWS, default 1). The
 * viewer service must allow one browser more (WEB_VIEWER_MAX_BROWSERS) for a compatibility check.
 */
export function webWindowCap(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.WABP_WHATSAPP_WEB_WINDOWS);
  return Number.isInteger(value) && value >= 1 && value <= 8 ? value : 1;
}

/** An open native window, as every status lists them. */
export interface WhatsAppWebWindow {
  whatsAppSessionId: string;
  display: LaneDisplay;
  viewerCount: number;
}

/**
 * One account's native window ("lane"): the primary device's display or a WhatsApp Web browser.
 * Every viewer of the account shares it, and one of them at a time controls it. Lanes of
 * different accounts run side by side; viewerPlacement.ts decides where each one opens.
 */
interface Lane {
  readonly whatsAppSessionId: string;
  readonly preference: DisplayPreference;
  /** Where it opened; meaningless until `placed`. */
  display: LaneDisplay;
  placed: boolean;
  /** Everything that touches the browser or the display. The service decides who may act; the engine acts. */
  engine: WhatsAppWebEngine | null;
  /** Bumped whenever control changes, so an effect issued under earlier control never reaches the page. */
  epoch: number;
  starting: Promise<void> | null;
  controllerViewerId: string | null;
  interactiveSurface: WhatsAppWebSurface | null;
  lastFrame: LastFrame | null;
  lastError: string | null;
  locationRequest: { viewer: Viewer; id: string } | null;
  /** Why no window could open; it opens when one is free. */
  waiting: string | null;
  /** Where else the account could have opened, for the operator's switch. */
  alternative: LaneDisplay | null;
}

const startSchema = requiredSessionSchema.extend({
  display: z.enum(['auto', 'primary-device', 'web']).default('auto')
});

const switchSchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  display: z.enum(['primary-device', 'web'])
});

/** The device client the viewer uses; `hello` tells whether a device step holds the device. */
export type ViewerPrimaryDevice = PrimaryDeviceViewportClient & Partial<Pick<PrimaryDeviceClient, 'hello'>>;

export class OperatorConsoleWhatsAppWebSessionService {
  private readonly settings: BotSettingsService;
  private readonly audit: PrismaAuditLogger;
  private readonly identityAddresses: IdentityAddressService;
  private readonly viewers = new Map<string, Viewer>();
  /** The open windows, by account session, oldest first. */
  private readonly lanes = new Map<string, Lane>();
  /** Placements run one at a time, so two windows never both take the same free place. */
  private placing: Promise<unknown> = Promise.resolve();
  private readonly webWindowCap = webWindowCap();
  private frameSeq = 0;
  private observedWidBySession = new Map<string, string>();
  private identityPersistence = new Map<string, Promise<void>>();
  private compatibilityCheck?: { sessionId: string; controller: AbortController; done: Promise<ViewportResult> } | undefined;

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly db: PrismaClient = prisma,
    private readonly chromium: Pick<typeof puppeteer, 'launch'> & { preparePage?: (page: Page) => Promise<void> } = puppeteer,
    /** The primary device, whose display the viewer shows for the accounts it holds. */
    private readonly primaryDevice: ViewerPrimaryDevice | null = PrimaryDeviceClient.fromEnv()
  ) {
    this.settings = new BotSettingsService(db);
    this.audit = new PrismaAuditLogger(db);
    this.identityAddresses = new IdentityAddressService(db, 'web');
  }

  async status(rawInput: unknown = {}): Promise<WhatsAppWebStatus> {
    const input = optionalSessionSchema.parse(rawInput ?? {});
    return this.statusWithSettings(await this.getSettings(), input.whatsAppSessionId ?? this.defaultSessionId());
  }

  checkTestViewport(sessionId: string, signal: AbortSignal, checkIdleProbes = false, groupName?: string): Promise<ViewportResult> {
    if (this.compatibilityCheck || this.webProfileOpen(sessionId)) {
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
   * for the link and opened again after. A window on the device's display leaves the profile free.
   * A verified link is recorded like one an operator made.
   */
  async linkWorkspace(sessionId: string, enterCode: (code: string) => Promise<void>, signal: AbortSignal,
    options: { closeOpenWorkspace?: boolean; freshProfile?: boolean } = {}): Promise<WorkspaceLinkResult> {
    if (this.compatibilityCheck?.sessionId === sessionId) {
      return { status: 'busy', detail: 'A compatibility check is using the workspace. Try again when it finishes.' };
    }
    const open = this.webProfileOpen(sessionId);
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
      if (open) await this.start({ whatsAppSessionId: sessionId, display: 'web' }, 'manual').catch(() => undefined);
    }
  }

  /** A WhatsApp Web window of this account has (or may be about to have) its browser profile open. */
  private webProfileOpen(sessionId: string): boolean {
    const lane = this.lanes.get(sessionId);
    return Boolean(lane && (lane.engine || lane.starting) && (lane.display === 'web' || !lane.placed));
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
      status: await this.statusWithSettings(next, this.defaultSessionId())
    };
  }

  /**
   * Opens the account's window, or joins it when it is open. `display` asks for a place (an
   * operator's switch); `auto` lets the placement choose. `requester` is the asking operator's
   * login: only their own windows give way to the new one.
   */
  async start(rawInput: unknown, source: WhatsAppWebSurface | 'manual' = 'manual', viewport: ViewportPatch = {},
    requester: string | null = null): Promise<WhatsAppWebStatus> {
    const { whatsAppSessionId, display: preference } = startSchema.parse(rawInput ?? {});
    await this.releaseTestViewport(whatsAppSessionId);
    const pending = this.lanes.get(whatsAppSessionId)?.starting;
    if (pending) await pending.catch(() => undefined);
    const requestedViewport = this.preferredViewportForSession(whatsAppSessionId, viewport);

    const current = this.lanes.get(whatsAppSessionId);
    if (current?.engine?.isOpen && (preference === 'auto' || preference === current.display)) {
      await this.applyViewport(current, requestedViewport);
      this.broadcastStatus();
      return this.status({ whatsAppSessionId });
    }
    // Whoever controlled the window keeps control where it opens next.
    const control = { controllerViewerId: current?.controllerViewerId ?? null, interactiveSurface: current?.interactiveSurface ?? null };
    if (current?.engine?.isOpen) {
      // A switch keeps the open window unless the other place can take it.
      const decision = await this.placementFor(whatsAppSessionId, preference, requester);
      if (decision.placement.display === 'none') {
        throw Object.assign(new Error(placementRefusal(decision.placement.reason, await this.holderLabel(decision.holder))), { statusCode: 409 });
      }
      await this.endLane(current, 'display-switch');
    } else if (current) {
      await this.closeEngine(current);
    }

    const lane: Lane = {
      whatsAppSessionId, preference, display: 'web', placed: false, engine: null, epoch: (current?.epoch ?? 0) + (current ? 1 : 0),
      starting: null, ...control, lastFrame: null, lastError: null, locationRequest: null, waiting: null, alternative: null
    };
    this.lanes.set(whatsAppSessionId, lane);
    lane.starting = this.launchLane(lane, source, viewport, requester)
      .catch((error) => {
        lane.lastError = errorMessage(error);
        this.broadcastStatus();
        throw error;
      })
      .finally(() => {
        lane.starting = null;
        this.broadcastStatus();
      });
    this.broadcastStatus();
    await lane.starting;
    if (source !== 'manual' && !this.hasViewersForSession(whatsAppSessionId) && this.lanes.get(whatsAppSessionId) === lane) {
      await this.stop({ whatsAppSessionId }, 'viewer-left-during-start');
    }
    return this.status({ whatsAppSessionId });
  }

  async stop(rawInput: unknown = {}, reason = 'manual'): Promise<WhatsAppWebStatus> {
    const input = optionalSessionSchema.parse(rawInput ?? {});
    const whatsAppSessionId = input.whatsAppSessionId ?? this.defaultSessionId();
    const lane = whatsAppSessionId ? this.lanes.get(whatsAppSessionId) : undefined;
    if (!lane || !whatsAppSessionId) {
      return this.statusWithSettings(await this.getSettings(), whatsAppSessionId);
    }
    await this.endLane(lane, reason);
    if (this.lanes.get(whatsAppSessionId) === lane) this.lanes.delete(whatsAppSessionId);
    this.broadcastStatus();
    this.retryWaiting();
    return this.statusWithSettings(await this.getSettings(), whatsAppSessionId);
  }

  /** Ends a window's engine and control; the lane itself stays until the caller removes it. */
  private async endLane(lane: Lane, reason: string): Promise<void> {
    lane.controllerViewerId = null;
    lane.interactiveSurface = null;
    await Promise.all([this.revokeLaneMedia(lane), this.nextEpoch(lane)]);
    await this.auditEvent('operator_console.whatsapp_web.stopped', {
      reason, whatsAppSessionId: lane.whatsAppSessionId, ...(lane.placed ? { display: lane.display } : {})
    });
    await this.closeEngine(lane);
    lane.lastFrame = null;
  }

  /** An operator's switch between the device's display and WhatsApp Web. Refused while another viewer controls the window. */
  async switchDisplay(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const input = switchSchema.parse(rawInput ?? {});
    const viewer = this.viewers.get(input.viewerId);
    if (!viewer) throw Object.assign(new Error('Reconnect this WhatsApp viewer.'), { statusCode: 403 });
    const lane = this.lanes.get(viewer.whatsAppSessionId);
    if (lane?.controllerViewerId && lane.controllerViewerId !== input.viewerId) {
      throw Object.assign(new Error('Another operator controls this window. Take control first.'), { statusCode: 409 });
    }
    await this.auditEvent('operator_console.whatsapp_web.display.switched', {
      whatsAppSessionId: viewer.whatsAppSessionId, viewerId: input.viewerId, display: input.display
    });
    return this.start({ whatsAppSessionId: viewer.whatsAppSessionId, display: input.display }, viewer.surface,
      this.preferredViewportForSession(viewer.whatsAppSessionId, viewer.viewport), viewer.sessionKey || null);
  }

  async reload(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const { whatsAppSessionId } = requiredSessionSchema.parse(rawInput ?? {});
    await this.start({ whatsAppSessionId }, 'manual');
    const lane = this.lanes.get(whatsAppSessionId);
    await lane?.engine?.reload().catch((error) => {
      lane.lastError = errorMessage(error);
    });
    await this.auditEvent('operator_console.whatsapp_web.reloaded', { whatsAppSessionId });
    this.broadcastStatus();
    return this.status({ whatsAppSessionId });
  }

  async clearProfile(rawInput: unknown): Promise<{ cleared: true; status: WhatsAppWebStatus }> {
    const input = requiredSessionSchema.extend({ confirm: z.literal(true) }).parse(rawInput ?? {});
    await this.releaseTestViewport(input.whatsAppSessionId);
    await this.stop({ whatsAppSessionId: input.whatsAppSessionId }, 'profile-clear');
    const profilePath = await this.profilePath(input.whatsAppSessionId);
    rmSync(profilePath, { recursive: true, force: true });
    mkdirSync(profilePath, { recursive: true });
    await this.auditEvent('operator_console.whatsapp_web.profile.cleared', { whatsAppSessionId: input.whatsAppSessionId });
    this.broadcastStatus();
    return { cleared: true, status: await this.status({ whatsAppSessionId: input.whatsAppSessionId }) };
  }

  async setControl(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const input = controlBodySchema.parse(rawInput ?? {});
    const lane = this.lanes.get(input.whatsAppSessionId);
    if (!lane) {
      return this.status(input);
    }
    const next = input.mode === 'interactive' ? input.viewerId : lane.controllerViewerId === input.viewerId ? null : lane.controllerViewerId;
    const viewer = this.viewers.get(input.viewerId);
    if (next === input.viewerId && viewer && (viewer.visible === false || viewer.whatsAppSessionId !== input.whatsAppSessionId)) return this.status(input);
    if (lane.controllerViewerId !== next) {
      const previous = lane.controllerViewerId;
      lane.locationRequest = null;
      lane.controllerViewerId = next;
      lane.interactiveSurface = next ? input.surface : null;
      const revoked = previous ? this.media.revoke(previous) : Promise.resolve();
      await Promise.all([revoked, this.nextEpoch(lane)]);
      await this.auditEvent(next ? 'operator_console.whatsapp_web.control.acquired' : 'operator_console.whatsapp_web.control.released',
        { viewerId: input.viewerId, surface: input.surface, mode: input.mode, whatsAppSessionId: input.whatsAppSessionId });
    }
    lane.engine?.filesControlChanged();
    await this.applyViewport(lane, this.preferredViewportForSession(input.whatsAppSessionId));
    this.broadcastStatus();
    return this.status(input);
  }

  /** A new control epoch: the engine releases held input and refuses anything issued before it. */
  private async nextEpoch(lane: Lane): Promise<void> {
    lane.epoch += 1;
    await lane.engine?.control(lane.epoch);
  }

  async dispatchInput(rawInput: unknown): Promise<WhatsAppWebInputResult> {
    const input = inputBodySchema.parse(rawInput ?? {});
    if (input.kind === 'resize') {
      return { accepted: await this.resizeViewer(input.viewerId, { ...viewportPatch(input.width, input.height), ...(input.layout ? { layout: input.layout } : {}) }, input.visible) };
    }
    const lane = this.laneControlledBy(input.viewerId);
    if (!lane?.engine) {
      return { accepted: false };
    }
    const { viewerId: _viewer, layout: _layout, visible: _visible, width: _width, height: _height, ...effect } = input;
    return lane.engine.input(lane.epoch, { ...effect, kind: input.kind });
  }

  async uploadFile(query: unknown, body: unknown): Promise<{ accepted: true }> {
    const input = z.object({ viewerId: z.string().min(1).max(128), requestId: z.string().uuid(), filename: z.string().min(1).max(512) }).parse(query);
    const engine = this.laneOfViewer(input.viewerId)?.engine;
    if (!engine || !(body instanceof Readable)) throw new Error('File selection is unavailable.');
    await engine.uploadFile(input.viewerId, input.requestId, input.filename, body);
    return { accepted: true };
  }

  async finishFiles(body: unknown): Promise<{ accepted: true }> {
    const input = z.object({ viewerId: z.string().min(1).max(128), requestId: z.string().uuid(), cancel: z.boolean().default(false) }).parse(body);
    const engine = this.laneOfViewer(input.viewerId)?.engine;
    if (!engine) throw new Error('File selection is unavailable.');
    await engine.finishFiles(input.viewerId, input.requestId, input.cancel);
    return { accepted: true };
  }

  async downloadFile(query: unknown, reply: FastifyReply): Promise<unknown> {
    const input = z.object({ viewerId: z.string().min(1).max(128), id: z.string().uuid() }).parse(query);
    const engine = this.laneOfViewer(input.viewerId)?.engine;
    if (!engine) throw new Error('Download is unavailable.');
    const file = await engine.downloadFile(input.viewerId, input.id);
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

  private alerts = new Map<Viewer, () => Promise<void>>();

  private stopAlerts(viewer: Viewer) {
    const release = this.alerts.get(viewer);
    this.alerts.delete(viewer);
    void release?.().catch(() => undefined);
  }

  /** The window a viewer watches; for a viewer without a stream (tests, a closing one), the window it controls. */
  private laneOfViewer(viewerId: string): Lane | undefined {
    const viewer = this.viewers.get(viewerId);
    return (viewer ? this.lanes.get(viewer.whatsAppSessionId) : undefined) ?? this.laneControlledBy(viewerId);
  }

  private laneControlledBy(viewerId: string): Lane | undefined {
    for (const lane of this.lanes.values()) if (lane.controllerViewerId === viewerId) return lane;
    return undefined;
  }

  async integration(viewerId: string, raw: unknown) {
    const { action } = z.object({ action: z.enum(['tree', 'focus', 'activate', 'copy', 'paste', 'screenshot', 'image', 'drop', 'location', 'notifications', 'open-chat-panel']) }).parse(raw);
    const viewer = this.viewers.get(viewerId);
    const lane = viewer ? this.lanes.get(viewer.whatsAppSessionId) : undefined;
    const engine = lane?.engine;
    const authorize = () => {
      if (!viewer || !lane || !engine || engine !== lane.engine || lane !== this.lanes.get(viewer.whatsAppSessionId) ||
          viewer !== this.viewers.get(viewerId) || viewer.visible === false ||
          !engine.media || !engine.onWhatsAppWeb() ||
          (action !== 'tree' && action !== 'notifications' && lane.controllerViewerId !== viewerId)) {
        throw Object.assign(new Error('This WhatsApp viewer action is unavailable.'), { statusCode: 403 });
      }
    };
    authorize();
    if (!engine || !viewer || !lane) throw new Error('Viewer unavailable.');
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
    const epoch = action === 'tree' ? null : lane.epoch;
    const run = async (effect: EngineAction) => {
      const result = await engine.action(epoch, viewerId, effect);
      authorize();
      return result;
    };
    if (action === 'location') {
      const position = z.object({ id: z.string().uuid(), point: z.object({
        latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().nonnegative()
      }).nullable() }).parse(raw);
      if (lane.locationRequest?.id !== position.id || lane.locationRequest.viewer !== viewer) throw new Error('Location request expired.');
      lane.locationRequest = null;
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
    const lane = viewer ? this.lanes.get(viewer.whatsAppSessionId) : undefined;
    const engine = lane?.engine;
    if (!viewer || !lane || viewer.visible === false || !engine?.media || !engine.instance || !engine.onWhatsAppWeb()) return undefined;
    return { connection: viewer, browser: engine, instance: engine.instance, controller: viewerId === lane.controllerViewerId };
  }, async viewerId => {
    const engine = this.laneOfViewer(viewerId)?.engine;
    if (!engine) throw new Error('Viewer is unavailable.');
    return engine.region();
  }, viewerId => {
    const viewer = this.viewers.get(viewerId);
    const frame = viewer ? this.lanes.get(viewer.whatsAppSessionId)?.lastFrame : undefined;
    if (viewer && frame) viewer.send('frame', frame);
  });

  private revokeLaneMedia(lane: Lane): Promise<unknown> {
    return Promise.allSettled([...this.viewers.values()]
      .filter(viewer => viewer.whatsAppSessionId === lane.whatsAppSessionId)
      .map(viewer => this.media.revoke(viewer.viewerId)));
  }

  private refreshDisplay(lane: Lane) {
    return this.media.resetDisplay((viewerId, id) => this.viewers.get(viewerId)?.send('display', { id }),
      viewerId => this.viewers.get(viewerId)?.whatsAppSessionId === lane.whatsAppSessionId);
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
    const lastFrame = this.lanes.get(query.whatsAppSessionId)?.lastFrame;
    if (lastFrame) {
      send('frame', lastFrame);
    }

    void this.start(
      { whatsAppSessionId: query.whatsAppSessionId },
      query.surface,
      this.preferredViewportForSession(query.whatsAppSessionId, viewer.viewport),
      sessionKey || null
    ).catch((error) => {
      send('error', { message: errorMessage(error) });
    });
  }

  async shutdown(): Promise<void> {
    await this.releaseTestViewport();
    const lanes = [...this.lanes.values()];
    this.lanes.clear();
    await Promise.all(lanes.map(lane => this.closeEngine(lane)));
  }

  /** Places the window, then opens its engine there. A refused window waits (no engine) until one is free. */
  private async launchLane(lane: Lane, source: WhatsAppWebSurface | 'manual', viewport: ViewportPatch, requester: string | null): Promise<void> {
    const placed = await this.place(lane, requester);
    if (placed === false) {
      await this.auditEvent('operator_console.whatsapp_web.waiting', { source, whatsAppSessionId: lane.whatsAppSessionId });
      return;
    }
    const current = (engine: WhatsAppWebEngine) => lane.engine === engine && this.lanes.get(lane.whatsAppSessionId) === lane;
    const closedMeanwhile = async (engine: WhatsAppWebEngine) => {
      if (current(engine)) return;
      if (lane.engine === engine) this.detachEngine(lane);
      await engine.close().catch(() => undefined);
      throw new Error(lane.lastError ?? 'The window closed while it was opening.');
    };
    if (lane.display === 'primary-device' && this.primaryDevice && placed) {
      let device: PrimaryDeviceViewportEngine | null = null;
      device = new PrimaryDeviceViewportEngine(this.primaryDevice, placed, this.engineHost(lane, () => device !== null && current(device)));
      lane.engine = device;
      await device.control(lane.epoch);
      try {
        // The device's display takes the viewers' size, as WhatsApp Web's window does.
        await device.open(this.preferredViewportForSession(lane.whatsAppSessionId, viewport));
      } catch (error) {
        if (lane.engine === device) this.detachEngine(lane);
        await device.close();
        throw error;
      }
      if (!current(device)) await closedMeanwhile(device);
      await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId: lane.whatsAppSessionId, display: 'primary-device' });
      return;
    }
    const profilePath = await this.profilePath(lane.whatsAppSessionId);
    expireQuarantinedProfiles(profilePath);
    const media = process.env.WABP_WEB_RUNTIME_SOCKET ? await this.mediaAllowed(lane.whatsAppSessionId) : false;
    let engine: WhatsAppWebEngine | null = null;
    engine = await launchWhatsAppWebEngine({ profile: profilePath, media, launcher: this.chromium,
      host: this.engineHost(lane, () => engine !== null && current(engine)) });
    if (this.lanes.get(lane.whatsAppSessionId) !== lane) {
      await engine.close().catch(() => undefined);
      throw new Error('The window closed while it was opening.');
    }
    lane.engine = engine;
    await engine.control(lane.epoch);
    await engine.open(this.preferredViewportForSession(lane.whatsAppSessionId, viewport));
    if (!current(engine)) await closedMeanwhile(engine);
    await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId: lane.whatsAppSessionId, display: 'web' });
  }

  /**
   * Decides where the window opens, one placement at a time, and closes the window that gives way.
   * Returns the device number for the device's display, null for WhatsApp Web, false when it waits.
   */
  private place(lane: Lane, requester: string | null): Promise<string | null | false> {
    const run = this.placing.then(async () => {
      if (this.lanes.get(lane.whatsAppSessionId) !== lane) throw new Error('The window closed while it was opening.');
      const decision = await this.placementFor(lane.whatsAppSessionId, lane.preference, requester);
      const placement = decision.placement;
      if (placement.display === 'none') {
        lane.waiting = placementRefusal(placement.reason, await this.holderLabel(decision.holder));
        return false;
      }
      lane.waiting = null;
      lane.display = placement.display;
      lane.alternative = decision.alternative;
      lane.placed = true;
      const giving = placement.reclaim ? this.lanes.get(placement.reclaim) : undefined;
      if (giving && giving !== lane) await this.yieldLane(giving);
      return placement.display === 'primary-device' ? decision.number : null;
    });
    this.placing = run.catch(() => undefined);
    return run;
  }

  /** What the placement rule needs to know about this account, the device and the open windows. */
  private async placementFor(whatsAppSessionId: string, preference: DisplayPreference, requester: string | null) {
    const device = await this.deviceOffer(whatsAppSessionId);
    const open = (display: LaneDisplay) => [...this.lanes.values()].filter(other =>
      other.whatsAppSessionId !== whatsAppSessionId && other.placed && other.display === display && !other.waiting && (other.engine || other.starting));
    const window = (other: Lane): OpenWindow => {
      const viewers = [...this.viewers.values()].filter(viewer => viewer.whatsAppSessionId === other.whatsAppSessionId);
      return { whatsAppSessionId: other.whatsAppSessionId, viewers: viewers.length,
        othersWatching: viewers.some(viewer => requester === null || viewer.sessionKey !== requester) };
    };
    const holder = open('primary-device')[0];
    // An account the device does not hold keeps WhatsApp Web as before, linked or not (its QR is the way in).
    const webUsable = device.offers ? await this.webWorkspaceLinked(whatsAppSessionId) : true;
    const placement = placeWindow({
      deviceOffersAccount: device.offers,
      deviceBusy: device.busy && !holder,
      deviceHolder: holder ? window(holder) : null,
      webUsable,
      webWindows: open('web').map(window),
      webWindowCap: this.webWindowCap,
      preference
    });
    const alternative: LaneDisplay | null = placement.display === 'web' ? (device.offers ? 'primary-device' : null)
      : placement.display === 'primary-device' ? (webUsable ? 'web' : null) : null;
    return { placement, number: device.number, holder: holder?.whatsAppSessionId ?? null, alternative };
  }

  /** Whether the device holds this account and offers its display with input, and whether a step holds the device. */
  private async deviceOffer(whatsAppSessionId: string): Promise<{ offers: boolean; busy: boolean; number: string | null }> {
    const none = { offers: false, busy: false, number: null };
    if (!this.primaryDevice) return none;
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { account: { select: { phoneNumber: true } } }
    }).catch(() => null);
    const number = primaryDeviceNumber(normalizePhoneNumber(session?.account?.phoneNumber ?? ''));
    if (!number) return none;
    try {
      const [display, inventory, hello] = await Promise.all([this.primaryDevice.viewport(), this.primaryDevice.inventory(),
        this.primaryDevice.hello?.().catch(() => null) ?? Promise.resolve(null)]);
      // Without input (the compositor runs without the Weston module) nobody could act on the device.
      if (!display?.available || !display.input) return none;
      const offers = slotHolding(inventory.slots, number)?.state === 'registered';
      return { offers, busy: display.session?.state === 'busy' || hello?.busy === true, number: offers ? number : null };
    } catch {
      return none;
    }
  }

  /** The account's WhatsApp Web workspace is linked and its profile is on disk. */
  private async webWorkspaceLinked(whatsAppSessionId: string): Promise<boolean> {
    try {
      const session = await this.db.whatsAppSession.findUnique({
        where: { id: whatsAppSessionId },
        select: { account: { select: { id: true } } }
      });
      const accountId = session?.account?.id;
      if (!accountId) return false;
      const link = await this.db.whatsAppProviderLink.findUnique({
        where: { whatsAppAccountId_providerId: { whatsAppAccountId: accountId, providerId: 'web' } },
        select: { status: true, role: true }
      });
      if (link?.status !== WhatsAppProviderLinkStatus.LINKED || link.role !== 'operator-console-browser') return false;
      return existsSync(path.join(await this.profilePath(whatsAppSessionId), 'Default'));
    } catch {
      // Unknown means no: WhatsApp Web is offered only for a workspace known to be linked.
      return false;
    }
  }

  /** A readable name for the account a window shows, for refusals. */
  private async holderLabel(whatsAppSessionId: string | null): Promise<string | null> {
    if (!whatsAppSessionId) return null;
    try {
      const session = await this.db.whatsAppSession.findUnique({
        where: { id: whatsAppSessionId },
        select: { displayName: true, account: { select: { displayName: true } } }
      });
      return session?.account?.displayName || session?.displayName || 'another account';
    } catch {
      return 'another account';
    }
  }

  /** A window gives way to another. Watched still (by the asking operator), it waits to open again. */
  private async yieldLane(lane: Lane): Promise<void> {
    await this.endLane(lane, 'gave-way');
    if (this.lanes.get(lane.whatsAppSessionId) !== lane) return;
    if (this.hasViewersForSession(lane.whatsAppSessionId)) {
      lane.waiting = 'This window gave way to another account you opened. It opens again when a window is free.';
      lane.placed = false;
    } else {
      this.lanes.delete(lane.whatsAppSessionId);
    }
    this.broadcastStatus();
  }

  /** A window closed or failed: windows that wait, and still have viewers, try again. */
  private retryWaiting(): void {
    for (const lane of this.lanes.values()) {
      if (!lane.waiting || lane.starting || lane.engine) continue;
      const viewer = [...this.viewers.values()].find(candidate => candidate.whatsAppSessionId === lane.whatsAppSessionId);
      if (!viewer) continue;
      void this.start({ whatsAppSessionId: lane.whatsAppSessionId, display: lane.preference }, viewer.surface,
        this.preferredViewportForSession(lane.whatsAppSessionId, viewer.viewport), viewer.sessionKey || null).catch(() => undefined);
    }
  }

  /** What the engine reports, applied only while it is still this window's engine. */
  private engineHost(lane: Lane, current: () => boolean): EngineHost {
    const controller = () => {
      const viewer = lane.controllerViewerId ? this.viewers.get(lane.controllerViewerId) : undefined;
      return viewer && viewer.visible !== false && viewer.whatsAppSessionId === lane.whatsAppSessionId ? viewer : undefined;
    };
    return {
      frame: ({ data, width, height }) => {
        if (!current()) return;
        const frame: LastFrame = { seq: ++this.frameSeq, dataUrl: `data:image/jpeg;base64,${data}`, width, height, receivedAt: new Date().toISOString() };
        lane.lastFrame = frame;
        for (const viewer of this.viewers.values()) {
          if (viewer.whatsAppSessionId !== lane.whatsAppSessionId) continue;
          if (!this.media.hasDecodedDisplay(viewer.viewerId)) viewer.send('frame', frame);
        }
      },
      failed: message => { if (current()) this.failLane(lane, message); },
      error: message => { if (current()) lane.lastError = message; },
      changed: () => { if (current()) this.broadcastStatus(); },
      surfaceChanged: () => {
        if (!current()) return;
        lane.lastFrame = null;
        lane.locationRequest = null;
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
        lane.locationRequest = { id, viewer };
        viewer.send('integration', { kind: 'location', id });
      },
      notification: (action, id) => {
        if (!current()) return;
        for (const viewer of this.alerts.keys()) if (viewer.whatsAppSessionId === lane.whatsAppSessionId) {
          viewer.send('integration', { kind: 'notification', action, id });
        }
      },
      displayReset: async () => { if (current()) await this.refreshDisplay(lane); },
      controllerViewerId: () => lane.controllerViewerId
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
    const lane = viewer ? this.lanes.get(viewer.whatsAppSessionId) : undefined;
    if (!viewer || !lane) {
      return false;
    }
    viewer.viewport = { ...viewer.viewport, ...viewport };
    if (visible !== undefined) viewer.visible = visible;
    if (visible === false) {
      await this.media.revoke(viewerId);
      if (lane.controllerViewerId === viewerId) await this.setControl({ viewerId, whatsAppSessionId: viewer.whatsAppSessionId, surface: viewer.surface, mode: 'view_only' });
    }
    if (!lane.engine) {
      return true;
    }
    await this.applyViewport(lane, this.preferredViewportForSession(viewer.whatsAppSessionId));
    return true;
  }

  private async applyViewport(lane: Lane, viewport: ViewportPatch): Promise<void> {
    await lane.engine?.setViewport(viewport);
  }

  private detachViewer(viewerId: string): void {
    const viewer = this.viewers.get(viewerId);
    this.viewers.delete(viewerId);
    if (viewer) this.stopAlerts(viewer);
    const lane = viewer ? this.lanes.get(viewer.whatsAppSessionId) : this.laneControlledBy(viewerId);
    if (lane && lane.locationRequest?.viewer === viewer) lane.locationRequest = null;
    lane?.engine?.forgetViewer(viewerId);
    void this.media.revoke(viewerId);
    if (lane && lane.controllerViewerId === viewerId) {
      lane.controllerViewerId = null;
      lane.interactiveSurface = null;
      void this.nextEpoch(lane).catch(() => undefined);
      void this.auditEvent('operator_console.whatsapp_web.control.released', { viewerId, reason: 'viewer-disconnected' });
      lane.engine?.filesControlChanged();
    }
    this.broadcastStatus();
    if (!viewer || !lane) {
      return;
    }
    if (!this.hasViewersForSession(viewer.whatsAppSessionId)) {
      void this.stop({ whatsAppSessionId: viewer.whatsAppSessionId }, 'last-viewer-left').catch(() => undefined);
    } else {
      void this.applyViewport(lane, this.preferredViewportForSession(viewer.whatsAppSessionId)).catch(() => undefined);
    }
  }

  private failLane(lane: Lane, message: string): void {
    this.detachEngine(lane);
    lane.controllerViewerId = null;
    lane.interactiveSurface = null;
    lane.epoch += 1;
    lane.lastFrame = null;
    lane.lastError = message;
    // Keep the lane so status exposes the failure and a retry reuses its saved profile.
    // Closing intentionally detaches before emitting events.
    this.broadcastStatus();
    void this.auditEvent('operator_console.whatsapp_web.failed', {
      whatsAppSessionId: lane.whatsAppSessionId,
      ...(lane.placed ? { display: lane.display } : {}),
      error: message
    }).catch(() => undefined);
    this.retryWaiting();
  }

  private detachEngine(lane: Lane): WhatsAppWebEngine | null {
    lane.locationRequest = null;
    for (const viewer of [...this.alerts.keys()]) if (viewer.whatsAppSessionId === lane.whatsAppSessionId) this.stopAlerts(viewer);
    void this.revokeLaneMedia(lane);
    for (const key of [...this.identityPersistence.keys()]) if (key.startsWith(`${lane.whatsAppSessionId}:`)) this.identityPersistence.delete(key);
    const engine = lane.engine;
    lane.engine = null;
    return engine;
  }

  private async closeEngine(lane: Lane): Promise<void> {
    const engine = this.detachEngine(lane);
    if (!engine) return;
    await engine.close().catch((error) => {
      lane.lastError = errorMessage(error);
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
    const lane = selectedWhatsAppSessionId ? this.lanes.get(selectedWhatsAppSessionId) : undefined;
    const engine = lane?.engine ?? null;
    const running = Boolean(engine?.isOpen);
    const starting = Boolean(lane?.starting);
    const identity = selectedWhatsAppSessionId
      ? await this.identityStatusForSession(selectedWhatsAppSessionId, running)
      : {};
    if (identity.identityStatus === 'mismatched' && selectedWhatsAppSessionId) {
      await this.rejectMismatchedBrowserIdentity(selectedWhatsAppSessionId, identity.observedWid ?? null);
    }
    const files = engine?.filesStatus();
    return {
      state: lane?.lastError && !running ? 'failed' : starting ? 'starting' : running ? 'running' : 'stopped',
      running,
      starting,
      whatsAppSessionId: selectedWhatsAppSessionId,
      activeWhatsAppSessionId: lane ? selectedWhatsAppSessionId : this.defaultSessionId(),
      viewerCount: selectedWhatsAppSessionId
        ? [...this.viewers.values()].filter((viewer) => viewer.whatsAppSessionId === selectedWhatsAppSessionId).length
        : this.viewers.size,
      controllerViewerId: lane?.controllerViewerId ?? null,
      interactiveSurface: lane?.interactiveSurface ?? null,
      lastFrameAt: lane?.lastFrame?.receivedAt ?? null,
      lastError: lane?.lastError ?? null,
      url: engine?.url() ?? null,
      title: null,
      profilePath: selectedWhatsAppSessionId ? await this.profilePath(selectedWhatsAppSessionId) : null,
      ...identity,
      mediaAvailable: Boolean(running && engine?.media),
      ...(engine?.layout(running) ?? { compactLayout: 'desktop' as const, chatOpen: false, backAvailable: false, navAvailable: false }),
      ...(lane?.placed ? { display: lane.display } : {}),
      ...(engine instanceof PrimaryDeviceViewportEngine ? engine.status() : {}),
      ...(files ? { files } : {}),
      placementNotice: lane?.waiting ?? null,
      alternativeDisplay: lane?.placed && running ? lane.alternative : null,
      windows: this.openWindows(),
      settings
    };
  }

  /** The open windows of every account, for operators deciding where to look. */
  private openWindows(): WhatsAppWebWindow[] {
    return [...this.lanes.values()]
      .filter(lane => lane.placed && !lane.waiting && (lane.engine || lane.starting))
      .map(lane => ({ whatsAppSessionId: lane.whatsAppSessionId, display: lane.display,
        viewerCount: [...this.viewers.values()].filter(viewer => viewer.whatsAppSessionId === lane.whatsAppSessionId).length }));
  }

  /** The session a request without one means: the newest window. */
  private defaultSessionId(): string | null {
    let newest: string | null = null;
    for (const whatsAppSessionId of this.lanes.keys()) newest = whatsAppSessionId;
    return newest;
  }

  private hasViewersForSession(whatsAppSessionId: string): boolean {
    return [...this.viewers.values()].some((viewer) => viewer.whatsAppSessionId === whatsAppSessionId);
  }

  private preferredViewportForSession(whatsAppSessionId: string, fallback: ViewportPatch = {}): ViewportPatch {
    const controllerViewerId = this.lanes.get(whatsAppSessionId)?.controllerViewerId;
    const controller = controllerViewerId ? this.viewers.get(controllerViewerId) : undefined;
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
    const engine = this.lanes.get(whatsAppSessionId)?.engine ?? null;
    if (engine instanceof PrimaryDeviceViewportEngine) {
      // The device sidecar proved the account on the display itself. This is not a WhatsApp Web
      // connection, so nothing is recorded for the Web provider.
      return {
        expectedAccountWid: account?.wid ?? null,
        expectedAccountPhoneNumber: account?.phoneNumber ?? null,
        observedWid: null,
        identityStatus: running && engine.proved() ? 'matched' : 'unknown'
      };
    }
    const observedWid = running
      ? await (engine?.account() ?? Promise.resolve(null)).then((wid) => {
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
    const lane = this.lanes.get(whatsAppSessionId);
    if (lane) await this.closeEngine(lane);
    const profilePath = await this.profilePath(whatsAppSessionId);
    quarantineProfile(profilePath);
    mkdirSync(profilePath, { recursive: true });
    this.observedWidBySession.delete(whatsAppSessionId);
    if (lane) lane.lastError = message;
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
