import { companionRoutingRequired, reserveCompanion } from '../whatsapp/companion';
import { withViewerRoute } from './whatsappWebRuntime';
import type { ViewportResult } from '../webCompatibility/viewport';
import { randomBytes } from 'node:crypto';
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
import { runtimeRequest } from './whatsappWebRuntime';
import type { EngineAction, EngineHost, WhatsAppWebEngine } from './whatsappWebEngine';
import { checkLinkedProfile, launchWhatsAppWebEngine, linkProfileWithCode, type ProfileLinkResult } from './whatsappWebEngineLaunch';
import { withCompatibilityLease } from '../webCompatibility/runtime';
import { slotHolding } from '../../../packages/primary-device-protocol/src';
import { PrimaryDeviceClient, primaryDeviceNumber } from '../primaryDevice/client';
import { normalizePhoneNumber } from '../whatsapp/accountService';
import { PrimaryDeviceViewportEngine, type PrimaryDeviceDisplayStatus, type PrimaryDeviceViewportClient } from './primaryDeviceViewportEngine';
import { choiceRefusal, chosenDisplay, displayChoices, waitingNotice, type Choices, type DisplayChoice, type DisplayPreference, type LaneDisplay, type OpenWindow } from './viewerPlacement';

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
  viewerCapabilities?: {
    display: boolean;
    sound: boolean;
    microphone: boolean;
    imageClipboard: boolean;
    fileDrop: boolean;
    openPhoneChat?: boolean;
    openChatPanel?: boolean;
  };
  files?: WhatsAppWebFilesStatus;
  /** Where this viewer's window of the account is open: Primary (the device's screen) or Web. */
  display?: LaneDisplay;
  deviceState?: PrimaryDeviceDisplayStatus['deviceState'];
  deviceDetail?: string | null;
  deviceControl?: boolean;
  /** Why this viewer's window waits instead of opening; it opens when a window is free. */
  placementNotice?: string | null;
  /** Why the console moved this viewer from Primary to Web by itself (a device step took the device). */
  movedNotice?: string | null;
  /** Where the operator may open the account now, and which place the console recommends. */
  choices?: WhatsAppWebChoices;
  /** Why this viewer may watch but not act: another operator acts on Primary. */
  controlLock?: string | null;
  /** Every open window, of every account. */
  windows?: WhatsAppWebWindow[];
}

/** One place an account's native UI can open, as an operator's status shows it. */
export interface WhatsAppWebChoice {
  /** A window of the account is open there. */
  open: boolean;
  /** The operator may watch the account there now. */
  view: boolean;
  /** The operator may act on the account there now. */
  interact: boolean;
  recommended: boolean;
  /** Why the operator may not watch or act there. */
  notice: string | null;
}

export interface WhatsAppWebChoices {
  /** The primary device's own screen. */
  primary: WhatsAppWebChoice;
  /** The account's WhatsApp Web workspace. */
  linkedDevice: WhatsAppWebChoice;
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
  statusSequence?: number;
  /** The window this viewer watches; null while it waits for one. */
  display: LaneDisplay | null;
  /** Where the viewer asked to open; a waiting viewer retries it. */
  preference: DisplayPreference;
  /** Why the viewer waits. */
  waiting: string | null;
  /** Why the console moved the viewer to Web by itself; cleared when the operator picks a place. */
  moved?: string | null;
  /**
   * Interact asked for before the viewer had a window: its stream connects first and is placed after, and the page
   * asks for control as soon as it connects (12-07: Interact did nothing until switched away and back). Taken once
   * the viewer gets a window.
   */
  wantsControl?: WhatsAppWebSurface | null;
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
  display: z.enum(['auto', 'primary-device', 'web']).default('auto'),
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
export type WorkspaceLinkResult = ProfileLinkResult | { status: 'busy'; detail: string; reason?: 'compatibility-check' };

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
 * One window of an account's native UI ("lane"): Primary, the primary device's screen, or
 * Web, a WhatsApp Web browser. Its viewers share it, and one of them at a time controls
 * it. An account can be open in both, and windows of different accounts run side by side;
 * viewerPlacement.ts decides where each one may open.
 */
interface Lane {
  readonly key: string;
  readonly whatsAppSessionId: string;
  readonly display: LaneDisplay;
  /** Everything that touches the browser or the display. The service decides who may act; the engine acts. */
  engine: WhatsAppWebEngine | null;
  /** Bumped whenever control changes, so an effect issued under earlier control never reaches the page. */
  epoch: number;
  starting: Promise<void> | null;
  controllerViewerId: string | null;
  interactiveSurface: WhatsAppWebSurface | null;
  lastFrame: LastFrame | null;
  lastError: string | null;
  primaryControlViewport?: ViewportPatch;
  /** When its controller last acted. Primary stays locked for other operators until CONTROL_LOCK_MS after. */
  lastInputAt: number;
}

const laneKey = (whatsAppSessionId: string, display: LaneDisplay) => `${display}:${whatsAppSessionId}`;

/** What a viewer the console moved from Primary to Web is told. */
const MOVED_FOR_STEP = 'A background step needs the primary device, so this window moved to Web. Primary is available again when the step ends.';
const MOVED_DEVICE_GONE = 'The primary device went offline (a backup or a restart), so this window moved to Web.';

/** How long Primary stays locked for other operators after its controller's last input: the device's own control lapse. */
const CONTROL_LOCK_MS = 3 * 60_000;

/** How long a status may reuse what the device and the database said about an account's places. */
const OFFER_TTL_MS = 2_000;

const placeSchema = z.enum(['primary-device', 'web']);

const startSchema = requiredSessionSchema.extend({
  display: z.enum(['auto', 'primary-device', 'web']).default('auto')
});

const placedSessionSchema = optionalSessionSchema.extend({ display: placeSchema.optional() });

const switchSchema = z.object({
  viewerId: z.string().trim().min(1).max(128),
  display: placeSchema
});

interface AccountOffer {
  device: { offers: boolean; busy: boolean; number: string | null };
  webUsable: boolean;
}

/** The device client the viewer uses; `hello` tells whether a device step holds the device. */
export type ViewerPrimaryDevice = PrimaryDeviceViewportClient & Partial<Pick<PrimaryDeviceClient, 'hello'>>;

export class OperatorConsoleWhatsAppWebSessionService {
  private readonly settings: BotSettingsService;
  private readonly audit: PrismaAuditLogger;
  private readonly identityAddresses: IdentityAddressService;
  private readonly viewers = new Map<string, Viewer>();
  /** The open windows, by place and account session (laneKey), oldest first. */
  private readonly lanes = new Map<string, Lane>();
  // The last viewer can leave before shutdown. Its detached browser still owns the profile until close settles.
  private readonly closingEngines = new Set<Promise<void>>();
  /** What the device and the database said about an account's places, briefly reused by statuses. */
  private readonly offers = new Map<string, { at: number; offer: Promise<AccountOffer> }>();
  /** Primary windows whose viewers are moving to Web now. */
  private readonly evacuating = new Set<string>();
  /** Waiting viewers whose retry is under way. */
  private readonly retrying = new WeakSet<Viewer>();
  /** Placements run one at a time, so two windows never both take the same free place. */
  private placing: Promise<unknown> = Promise.resolve();
  private readonly webWindowCap = webWindowCap();
  private frameSeq = 0;
  private statusSequence = 0;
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

  /** The account's window in `display`, or the one open; without an account, the newest window. */
  async status(rawInput: unknown = {}): Promise<WhatsAppWebStatus> {
    const input = placedSessionSchema.parse(rawInput ?? {});
    return this.statusWithSettings(await this.getSettings(), input.whatsAppSessionId ?? this.defaultSessionId(), { display: input.display });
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
      return { status: 'busy', reason: 'compatibility-check', detail: 'A compatibility check is using the workspace. Try again when it finishes.' };
    }
    const open = this.webProfileOpen(sessionId);
    if (open && !options.closeOpenWorkspace) {
      return { status: 'busy', detail: 'The WhatsApp Web workspace is open. Close it, then link it again.' };
    }
    if (open) {
      if (!options.freshProfile && (await this.status({ whatsAppSessionId: sessionId, display: 'web' })).identityStatus === 'matched') {
        return { status: 'already-linked', detail: 'The open workspace is signed in to this account.' };
      }
      await this.stop({ whatsAppSessionId: sessionId, display: 'web' }, 'primary-device-link');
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
      return leased.held ? leased.value : { status: 'busy', reason: 'compatibility-check', detail: 'A compatibility check is running. Try again in a few minutes.' };
    } finally {
      if (open) await this.start({ whatsAppSessionId: sessionId, display: 'web' }, 'manual').catch(() => undefined);
    }
  }

  /** A WhatsApp Web window of this account has (or may be about to have) its browser profile open. */
  private webProfileOpen(sessionId: string): boolean {
    const lane = this.lanes.get(laneKey(sessionId, 'web'));
    return Boolean(lane && (lane.engine || lane.starting));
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
    const result = await this.withAccountRoute(sessionId, () => linkProfileWithCode({ profile, phone, signal, enterCode, matchesAccount: async wid => {
      if (wid !== seen.wid) {
        seen.matches = (await this.identityAddresses.findByWid(wid))?.id === account.identityId;
        seen.wid = wid;
      }
      return seen.matches;
    } }));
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
    return this.withAccountRoute(sessionId, () => checkLinkedProfile({ profile, phone, signal, checkIdleProbes, groupName, launcher: this.chromium, matchesAccount: async wid => {
      if (wid !== observed) {
        identityMatches = (await this.identityAddresses.findByWid(wid))?.id === account.identityId;
        observed = wid;
      }
      return identityMatches;
    } }));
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
  /**
   * Opens the account's native UI where `display` says, or joins the window open there. `auto`
   * joins a window of the account that is already open, and otherwise takes the recommended place.
   * Refused (409) when the place may not show the account now.
   */
  async start(rawInput: unknown, source: WhatsAppWebSurface | 'manual' = 'manual', viewport: ViewportPatch = {},
    requester: string | null = null): Promise<WhatsAppWebStatus> {
    const { whatsAppSessionId, display } = startSchema.parse(rawInput ?? {});
    const open = this.preferredLaneOf(whatsAppSessionId);
    const preference = display === 'auto' && open && (open.engine?.isOpen || open.starting) ? open.display : display;
    const opened = await this.openWindow({ whatsAppSessionId, preference, source, viewport, requester });
    if ('refused' in opened) throw Object.assign(new Error(opened.refused), { statusCode: 409 });
    return this.status({ whatsAppSessionId, display: opened.lane.display });
  }

  /**
   * Opens or joins a window of the account, deciding one window at a time so two never take the
   * same free place. `viewer` joins before the decision is released, so the window counts as
   * watched from the start. Automatic retries (`displace: false`) take only free places.
   */
  private async openWindow(request: {
    whatsAppSessionId: string; preference: DisplayPreference; source: WhatsAppWebSurface | 'manual'; viewport: ViewportPatch;
    requester: string | null; viewer?: Viewer; displace?: boolean;
  }): Promise<{ lane: Lane } | { refused: string }> {
    const { whatsAppSessionId, preference, viewer } = request;
    const decided = await this.serialized(async (): Promise<{ lane: Lane; fresh: boolean } | { refused: string }> => {
      if (viewer && this.viewers.get(viewer.viewerId) !== viewer) return { refused: 'The viewer closed.' };
      const offer = await this.choicesFor(whatsAppSessionId, request.requester, true);
      const display = chosenDisplay(offer.choices, preference, request.displace ?? true);
      if (!display) {
        const asked = preference === 'primary-device' ? offer.choices.primary : preference === 'web' ? offer.choices.linkedDevice : null;
        const holder = await this.holderLabel(offer.holder);
        return { refused: asked?.reason ? choiceRefusal(asked.reason, holder) : waitingNotice(offer.choices, holder) };
      }
      if (viewer) Object.assign(viewer, { display, preference, waiting: null });
      const key = laneKey(whatsAppSessionId, display);
      const existing = this.lanes.get(key);
      if (existing && (existing.engine?.isOpen || existing.starting)) return { lane: existing, fresh: false };
      if (display === 'web') await this.releaseTestViewport(whatsAppSessionId);
      const choice = display === 'primary-device' ? offer.choices.primary : offer.choices.linkedDevice;
      const giving = choice.reclaim ? this.lanes.get(laneKey(choice.reclaim, display)) : undefined;
      if (giving) await this.yieldLane(giving);
      if (existing) await this.closeEngine(existing);
      const lane: Lane = {
        key, whatsAppSessionId, display, engine: null, epoch: (existing?.epoch ?? 0) + (existing ? 1 : 0), starting: null,
        controllerViewerId: null, interactiveSurface: null, lastFrame: null, lastError: null, lastInputAt: 0
      };
      this.lanes.set(key, lane);
      lane.starting = this.launchLane(lane, request.source, request.viewport, offer.number)
        .catch((error) => {
          lane.lastError = errorMessage(error);
          throw error;
        })
        .finally(() => {
          lane.starting = null;
          this.broadcastStatus();
        });
      lane.starting.catch(() => undefined);
      return { lane, fresh: true };
    });
    this.broadcastStatus();
    if ('refused' in decided) return decided;
    const { lane, fresh } = decided;
    if (lane.starting) await lane.starting;
    if (fresh && request.source !== 'manual' && this.viewersOf(lane).length === 0 && this.isCurrent(lane)) {
      await this.stopLane(lane, 'viewer-left-during-start');
    } else if (!fresh && lane.engine?.isOpen) {
      await this.applyViewport(lane, this.preferredViewport(lane, request.viewport));
    }
    return { lane };
  }

  /** Runs placement decisions one at a time. */
  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = this.placing.then(run);
    this.placing = result.catch(() => undefined);
    return result;
  }

  /** Closes the account's window in `display`, or every window of the account. */
  async stop(rawInput: unknown = {}, reason = 'manual'): Promise<WhatsAppWebStatus> {
    const input = placedSessionSchema.parse(rawInput ?? {});
    const whatsAppSessionId = input.whatsAppSessionId ?? this.defaultSessionId();
    const lanes = whatsAppSessionId ? this.lanesOf(whatsAppSessionId).filter(lane => !input.display || lane.display === input.display) : [];
    for (const lane of lanes) await this.stopLane(lane, reason);
    return this.statusWithSettings(await this.getSettings(), whatsAppSessionId, { display: input.display });
  }

  private async stopLane(lane: Lane, reason: string): Promise<void> {
    await this.endLane(lane, reason);
    if (this.isCurrent(lane)) this.lanes.delete(lane.key);
    this.broadcastStatus();
    this.retryWaiting();
  }

  /** Ends a window's engine and control; the lane itself stays until the caller removes it. */
  private async endLane(lane: Lane, reason: string): Promise<void> {
    lane.controllerViewerId = null;
    lane.interactiveSurface = null;
    await Promise.all([this.revokeLaneMedia(lane), this.nextEpoch(lane)]);
    await this.auditEvent('operator_console.whatsapp_web.stopped', { reason, whatsAppSessionId: lane.whatsAppSessionId, display: lane.display });
    await this.closeEngine(lane);
    lane.lastFrame = null;
  }

  /**
   * Moves a viewer between Primary and Web. The window it leaves closes when nobody else
   * watches it; control comes along where the new place allows it.
   */
  async switchDisplay(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const input = switchSchema.parse(rawInput ?? {});
    const viewer = this.viewers.get(input.viewerId);
    if (!viewer) throw Object.assign(new Error('Reconnect this WhatsApp viewer.'), { statusCode: 403 });
    const previous = this.laneOf(viewer);
    viewer.moved = null;
    if (previous?.display === input.display) return this.viewerStatus(viewer);
    const controlled = previous?.controllerViewerId === viewer.viewerId;
    const opened = await this.openWindow({ whatsAppSessionId: viewer.whatsAppSessionId, preference: input.display, source: viewer.surface,
      viewport: viewer.viewport, requester: viewer.sessionKey || null, viewer });
    if ('refused' in opened) throw Object.assign(new Error(opened.refused), { statusCode: 409 });
    await this.auditEvent('operator_console.whatsapp_web.display.switched', {
      whatsAppSessionId: viewer.whatsAppSessionId, viewerId: viewer.viewerId, display: input.display
    });
    if (previous && previous !== opened.lane) this.leaveLane(previous, viewer, viewer.viewerId, 'display-switched');
    if (controlled && this.viewers.get(viewer.viewerId) === viewer) {
      await this.setControl({ viewerId: viewer.viewerId, whatsAppSessionId: viewer.whatsAppSessionId, surface: viewer.surface, mode: 'interactive' })
        .catch(() => undefined);
    } else {
      await this.takeWantedControl(viewer);
    }
    if (opened.lane.lastFrame) viewer.send('frame', opened.lane.lastFrame);
    return this.viewerStatus(viewer);
  }

  async reload(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const { whatsAppSessionId, display } = placedSessionSchema.extend({ whatsAppSessionId: requiredSessionSchema.shape.whatsAppSessionId }).parse(rawInput ?? {});
    const status = await this.start({ whatsAppSessionId, display: display ?? 'auto' }, 'manual');
    const lane = status.display ? this.lanes.get(laneKey(whatsAppSessionId, status.display)) : undefined;
    await lane?.engine?.reload().catch((error) => {
      lane.lastError = errorMessage(error);
    });
    await this.auditEvent('operator_console.whatsapp_web.reloaded', { whatsAppSessionId, ...(lane ? { display: lane.display } : {}) });
    this.broadcastStatus();
    return this.status({ whatsAppSessionId, display: lane?.display });
  }

  /** Deletes the account's WhatsApp Web profile; only its Web window closes. */
  async clearProfile(rawInput: unknown): Promise<{ cleared: true; status: WhatsAppWebStatus }> {
    const input = requiredSessionSchema.extend({ confirm: z.literal(true) }).parse(rawInput ?? {});
    await this.releaseTestViewport(input.whatsAppSessionId);
    await this.stop({ whatsAppSessionId: input.whatsAppSessionId, display: 'web' }, 'profile-clear');
    const profilePath = await this.profilePath(input.whatsAppSessionId);
    rmSync(profilePath, { recursive: true, force: true });
    mkdirSync(profilePath, { recursive: true });
    await this.auditEvent('operator_console.whatsapp_web.profile.cleared', { whatsAppSessionId: input.whatsAppSessionId });
    this.broadcastStatus();
    return { cleared: true, status: await this.status({ whatsAppSessionId: input.whatsAppSessionId }) };
  }

  /**
   * Takes or gives back control of the viewer's window. On Primary, control is refused (409)
   * while another operator acts there; watching stays allowed.
   */
  async setControl(rawInput: unknown): Promise<WhatsAppWebStatus> {
    const input = controlBodySchema.parse(rawInput ?? {});
    const viewer = this.viewers.get(input.viewerId);
    // A viewer controls only the window it watches; a call without a stream (tests) means the account's window.
    const lane = viewer ? this.laneOf(viewer) : this.laneControlledBy(input.viewerId) ?? this.preferredLaneOf(input.whatsAppSessionId);
    const answer = () => viewer ? this.viewerStatus(viewer) : this.status({ whatsAppSessionId: input.whatsAppSessionId, display: lane?.display });
    if (!lane) {
      // Not placed yet: remember what it asked for (Viewer.wantsControl).
      if (viewer && viewer.whatsAppSessionId === input.whatsAppSessionId) viewer.wantsControl = input.mode === 'interactive' ? input.surface : null;
      return answer();
    }
    if (viewer) viewer.wantsControl = null;
    const next = input.mode === 'interactive' ? input.viewerId : lane.controllerViewerId === input.viewerId ? null : lane.controllerViewerId;
    if (next === input.viewerId && viewer && (viewer.visible === false || viewer.whatsAppSessionId !== input.whatsAppSessionId)) return answer();
    if (next === input.viewerId && lane.controllerViewerId !== input.viewerId && this.lockedFor(lane, viewer ? viewer.sessionKey || null : null)) {
      throw Object.assign(new Error(choiceRefusal('display-controlled', null)), { statusCode: 409 });
    }
    if (lane.controllerViewerId !== next) {
      const previous = lane.controllerViewerId;
      lane.controllerViewerId = next;
      lane.interactiveSurface = next ? input.surface : null;
      lane.lastInputAt = next ? Date.now() : 0;
      const revoked = previous ? this.media.revoke(previous, 'control') : Promise.resolve();
      await Promise.all([revoked, this.nextEpoch(lane)]);
      await this.auditEvent(next ? 'operator_console.whatsapp_web.control.acquired' : 'operator_console.whatsapp_web.control.released',
        { viewerId: input.viewerId, surface: input.surface, mode: input.mode, whatsAppSessionId: input.whatsAppSessionId, display: lane.display });
    }
    lane.engine?.filesControlChanged();
    await this.applyViewport(lane, this.preferredViewport(lane));
    this.broadcastStatus();
    return answer();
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
    const result = await lane.engine.input(lane.epoch, { ...effect, kind: input.kind });
    if (result.accepted) lane.lastInputAt = Date.now();
    return result;
  }

  async refreshPrimaryFiles(viewerId: string): Promise<WhatsAppWebFilesStatus> {
    const viewer = this.viewers.get(viewerId);
    const lane = this.laneOf(viewer);
    if (!viewer || viewer.visible === false || lane?.controllerViewerId !== viewerId || !(lane.engine instanceof PrimaryDeviceViewportEngine)) {
      throw Object.assign(new Error('Android file transfer is unavailable.'), { statusCode: 403 });
    }
    return lane.engine.refreshFiles(viewerId);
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


  /** The window a viewer watches. */
  private laneOf(viewer: Viewer | undefined): Lane | undefined {
    return viewer?.display ? this.lanes.get(laneKey(viewer.whatsAppSessionId, viewer.display)) : undefined;
  }

  /** The window a viewer watches; for a viewer without a stream (tests, a closing one), the window it controls. */
  private laneOfViewer(viewerId: string): Lane | undefined {
    return this.laneOf(this.viewers.get(viewerId)) ?? this.laneControlledBy(viewerId);
  }

  private laneControlledBy(viewerId: string): Lane | undefined {
    for (const lane of this.lanes.values()) if (lane.controllerViewerId === viewerId) return lane;
    return undefined;
  }

  private viewersOf(lane: Lane): Viewer[] {
    return [...this.viewers.values()].filter(viewer => this.watches(viewer, lane));
  }

  private watches(viewer: Viewer, lane: Lane): boolean {
    return viewer.whatsAppSessionId === lane.whatsAppSessionId && viewer.display === lane.display;
  }

  private isCurrent(lane: Lane): boolean {
    return this.lanes.get(lane.key) === lane;
  }

  private lanesOf(whatsAppSessionId: string): Lane[] {
    return [...this.lanes.values()].filter(lane => lane.whatsAppSessionId === whatsAppSessionId);
  }

  /** The account's window a request without a place means: an open one, else a starting one, else the last that failed. */
  private preferredLaneOf(whatsAppSessionId: string): Lane | undefined {
    const lanes = this.lanesOf(whatsAppSessionId);
    return lanes.find(lane => lane.engine?.isOpen) ?? lanes.find(lane => lane.starting) ?? lanes[0];
  }

  /** Primary is locked for this login while another operator acts on it. */
  private lockedFor(lane: Lane, sessionKey: string | null): boolean {
    return lane.display === 'primary-device' && this.othersInteracting(lane, sessionKey);
  }

  /** Another login holds control of the window, has it in front of them, and acted on it lately. */
  private othersInteracting(lane: Lane, sessionKey: string | null): boolean {
    const controller = lane.controllerViewerId ? this.viewers.get(lane.controllerViewerId) : undefined;
    return Boolean(controller && controller.visible !== false && (sessionKey === null || controller.sessionKey !== sessionKey)
      && Date.now() - lane.lastInputAt < CONTROL_LOCK_MS);
  }

  async integration(viewerId: string, raw: unknown) {
    const { action } = z.object({ action: z.enum(['screenshot', 'image', 'drop', 'open-chat-panel']) }).parse(raw);
    const viewer = this.viewers.get(viewerId);
    const lane = this.laneOf(viewer);
    const engine = lane?.engine;
    const authorize = () => {
      if (!viewer || !lane || !engine || engine !== lane.engine || lane !== this.laneOf(viewer) ||
          viewer !== this.viewers.get(viewerId) || viewer.visible === false ||
          !(engine instanceof PrimaryDeviceViewportEngine
            ? (action === 'drop' && engine.canTransferFiles) || (action === 'open-chat-panel' && engine.canOpenChat)
            : engine.media && engine.onWhatsAppWeb()) ||
          lane.controllerViewerId !== viewerId) {
        throw Object.assign(new Error('This WhatsApp viewer action is unavailable.'), { statusCode: 403 });
      }
    };
    authorize();
    if (!engine || !viewer || !lane) throw new Error('Viewer unavailable.');
    const epoch = lane.epoch;
    const run = async (effect: EngineAction) => {
      const result = await engine.action(epoch, viewerId, effect);
      authorize();
      lane.lastInputAt = Date.now();
      return result;
    };
    if (action === 'open-chat-panel') {
      const input = z.object({
        chatId: z.string().regex(/^[A-Za-z0-9_-]+@(g\.us|s\.whatsapp\.net|c\.us|lid)$/).max(128),
        panel: z.enum(['chat', 'info', 'search', 'media', 'starred', 'privacy', 'security', 'report', 'lock'])
      }).parse(raw);
      const identity = await this.identityStatusForSession(viewer.whatsAppSessionId, true, engine);
      authorize();
      const expectedWid = engine instanceof PrimaryDeviceViewportEngine
        ? primaryDeviceNumber(normalizePhoneNumber(identity.expectedAccountPhoneNumber ?? ''))
        : identity.observedWid;
      if (identity.identityStatus !== 'matched' || !expectedWid) {
        throw Object.assign(new Error('The active WhatsApp account could not be verified.'), { statusCode: 409 });
      }
      if (engine instanceof PrimaryDeviceViewportEngine && engine.canOpenPanels &&
          (input.chatId.endsWith('@g.us') || input.chatId.endsWith('@lid'))) {
        const title = await this.primaryChatTitle(viewer.whatsAppSessionId, expectedWid, input.chatId);
        authorize();
        if (!title) {
          throw Object.assign(new Error('The requested Android chat could not be verified.'), { statusCode: 409 });
        }
        return run({ action, ...input, expectedWid, primaryTitle: title });
      }
      return run({ action, ...input, expectedWid });
    }
    if (action === 'image') {
      const release = await this.media.grant(viewerId, 'clipboard-read');
      try { authorize(); return await run({ action: 'image' }); } finally { await release(); }
    }
    if (action === 'screenshot') return run({ action: 'screenshot' });
    const { x, y } = z.object({ x: z.number().min(0).max(3840), y: z.number().min(0).max(2160) }).parse(raw);
    return run({ action: 'drop', x, y });
  }

  private async primaryChatTitle(whatsAppSessionId: string, expectedNumber: string, chatId: string): Promise<string | undefined> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: whatsAppSessionId },
      select: { account: { select: { phoneNumber: true, runtimeBinding: { select: { id: true } } } } }
    });
    const binding = session?.account?.runtimeBinding;
    if (!binding || primaryDeviceNumber(normalizePhoneNumber(session?.account?.phoneNumber ?? '')) !== expectedNumber) {
      return undefined;
    }
    const target = { runtimeBindingId: binding.id, chatId };
    const chat = await this.db.waChat.findUnique({
      where: { runtimeBindingId_chatId: target },
      select: { displayName: true }
    });
    const group = chatId.endsWith('@g.us') ? await this.db.groupRegistry.findUnique({
      where: { runtimeBindingId_chatId: target },
      select: { displayName: true, whatsAppDeparture: true }
    }) : null;
    if (group?.whatsAppDeparture) return undefined;
    return group?.displayName || chat?.displayName || undefined;
  }

  private primaryVideoReady = false;
  private primaryAudioReady = false;

  readonly media = new WhatsAppWebPeers(viewerId => {
    const viewer = this.viewers.get(viewerId);
    const lane = this.laneOf(viewer);
    const engine = lane?.engine;
    if (!viewer || !lane || !engine || viewer.visible === false) return undefined;
    const controller = viewerId === lane.controllerViewerId;
    if (engine instanceof PrimaryDeviceViewportEngine && this.primaryVideoReady && engine.mediaSession) {
      return { connection: viewer, browser: engine, instance: engine.mediaSession, controller, primary: true, primaryAudio: this.primaryAudioReady };
    }
    if (!engine.media || !engine.instance || !engine.onWhatsAppWeb()) return undefined;
    return { connection: viewer, browser: engine, instance: engine.instance, controller };

  }, async viewerId => {
    const engine = this.laneOfViewer(viewerId)?.engine;
    if (!engine) throw new Error('Viewer is unavailable.');
    return engine.region();
  }, viewerId => {
    const viewer = this.viewers.get(viewerId);
    const frame = this.laneOf(viewer)?.lastFrame;
    if (viewer && frame) viewer.send('frame', frame);
  });

  private revokeLaneMedia(lane: Lane): Promise<unknown> {
    return Promise.allSettled(this.viewersOf(lane).map(viewer => this.media.revoke(viewer.viewerId)));
  }

  private refreshDisplay(lane: Lane) {
    return this.media.resetDisplay((viewerId, id) => this.viewers.get(viewerId)?.send('display', { id }),
      viewerId => {
        const viewer = this.viewers.get(viewerId);
        return Boolean(viewer && this.watches(viewer, lane));
      });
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
      send,
      display: null,
      preference: query.display,
      waiting: null
    };
    this.viewers.set(query.viewerId, viewer);
    let checking = false;
    const heartbeat = setInterval(() => {
      send('heartbeat', { at: new Date().toISOString() });
      if (viewer.moved || (viewer.waiting && !viewer.display)) void this.recheckPlacement(viewer).catch(() => undefined);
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
      await this.sendViewerStatus(viewer);
    } catch (error) {
      close();
      reply.raw.end();
      throw error;
    }
    if (closed) return;
    void this.attach(viewer, query.display, true);
  }

  /**
   * Opens or joins the window a viewer asked for. Refused, the viewer waits and tries again when
   * a window closes.
   */
  private async attach(viewer: Viewer, preference: DisplayPreference, displace: boolean): Promise<void> {
    viewer.preference = preference;
    try {
      const opened = await this.openWindow({ whatsAppSessionId: viewer.whatsAppSessionId, preference, source: viewer.surface,
        viewport: viewer.viewport, requester: viewer.sessionKey || null, viewer, displace });
      if (this.viewers.get(viewer.viewerId) !== viewer) return;
      if ('refused' in opened) {
        // A viewer that already waits keeps its first reason (a window that gave way says so).
        const already = viewer.waiting !== null;
        viewer.display = null;
        if (!already) viewer.waiting = opened.refused;
        this.broadcastStatus();
        if (!already) await this.auditEvent('operator_console.whatsapp_web.waiting', { source: viewer.surface, whatsAppSessionId: viewer.whatsAppSessionId });
        return;
      }
      if (opened.lane.lastFrame) viewer.send('frame', opened.lane.lastFrame);
      await this.takeWantedControl(viewer);
    } catch (error) {
      viewer.send('error', { message: errorMessage(error) });
    }
  }

  /** Control the viewer asked for while it had no window yet (see Viewer.wantsControl). */
  private async takeWantedControl(viewer: Viewer): Promise<void> {
    const surface = viewer.wantsControl;
    if (!surface || this.viewers.get(viewer.viewerId) !== viewer || !this.laneOf(viewer)) return;
    viewer.wantsControl = null;
    // Refused (Primary locked by another operator): the viewer watches, as when it asks for Interact then.
    await this.setControl({ viewerId: viewer.viewerId, whatsAppSessionId: viewer.whatsAppSessionId, surface, mode: 'interactive' })
      .catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    await this.releaseTestViewport();
    const lanes = [...this.lanes.values()];
    this.lanes.clear();
    await Promise.all([...this.closingEngines, ...lanes.map(lane => this.closeEngine(lane))]);
  }

  /** Opens the window's engine in its place: the device's screen for `number`, or a WhatsApp Web browser. */
  private async launchLane(lane: Lane, source: WhatsAppWebSurface | 'manual', viewport: ViewportPatch, number: string | null): Promise<void> {
    const current = (engine: WhatsAppWebEngine) => lane.engine === engine && this.isCurrent(lane);
    const closedMeanwhile = async (engine: WhatsAppWebEngine) => {
      if (current(engine)) return;
      if (lane.engine === engine) this.detachEngine(lane);
      await engine.close().catch(() => undefined);
      throw new Error(lane.lastError ?? 'The window closed while it was opening.');
    };
    if (lane.display === 'primary-device') {
      if (!this.primaryDevice || !number) throw new Error(choiceRefusal('device-unavailable', null));
      let device: PrimaryDeviceViewportEngine | null = null;
      device = new PrimaryDeviceViewportEngine(this.primaryDevice, number, this.engineHost(lane, () => device !== null && current(device)));
      lane.engine = device;
      const mediaAllowed = process.env.WABP_WEB_RUNTIME_SOCKET && await this.mediaAllowed(lane.whatsAppSessionId);
      const health = mediaAllowed
        ? z.object({ ready: z.boolean(), audio: z.boolean().optional() }).safeParse(await runtimeRequest('GET', '/primary-video/health').catch(() => null))
        : undefined;
      this.primaryVideoReady = health?.success === true && health.data.ready;
      this.primaryAudioReady = this.primaryVideoReady && health?.success === true && health.data.audio === true;
      await device.control(lane.epoch);
      try {
        // The device's display takes the viewers' size, as WhatsApp Web's window does.
        await device.open(this.preferredViewport(lane, viewport));
      } catch (error) {
        if (lane.engine === device) this.detachEngine(lane);
        await device.close();
        throw error;
      }
      if (!current(device)) await closedMeanwhile(device);
      await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId: lane.whatsAppSessionId, display: lane.display });
      return;
    }
    const profilePath = await this.profilePath(lane.whatsAppSessionId);
    expireQuarantinedProfiles(profilePath);
    const media = process.env.WABP_WEB_RUNTIME_SOCKET ? await this.mediaAllowed(lane.whatsAppSessionId) : false;
    let engine: WhatsAppWebEngine | null = null;
    engine = await this.withAccountRoute(lane.whatsAppSessionId, () => launchWhatsAppWebEngine({ profile: profilePath, media, launcher: this.chromium,
      host: this.engineHost(lane, () => engine !== null && current(engine)) }));
    if (!this.isCurrent(lane)) {
      await engine.close().catch(() => undefined);
      throw new Error('The window closed while it was opening.');
    }
    lane.engine = engine;
    try {
      await engine.control(lane.epoch);
      await engine.open(this.preferredViewport(lane, viewport));
    } catch (error) {
      if (current(engine)) this.failLane(lane, errorMessage(error));
      await engine.close().catch(() => undefined);
      throw error;
    }
    if (!current(engine)) await closedMeanwhile(engine);
    await this.auditEvent('operator_console.whatsapp_web.started', { source, whatsAppSessionId: lane.whatsAppSessionId, display: lane.display });
  }

  /**
   * Where `requester` (a login; null: nobody's) may open the account now. `fresh` asks the
   * device and the database again; statuses reuse an answer for OFFER_TTL_MS.
   */
  private async choicesFor(whatsAppSessionId: string, requester: string | null, fresh = false): Promise<{ choices: Choices; number: string | null; holder: string | null }> {
    const offer = await this.accountOffer(whatsAppSessionId, fresh);
    const open = (display: LaneDisplay) => [...this.lanes.values()].filter(lane => lane.display === display && (lane.engine || lane.starting));
    const window = (lane: Lane): OpenWindow => {
      const viewers = this.viewersOf(lane);
      return {
        whatsAppSessionId: lane.whatsAppSessionId,
        viewers: viewers.length,
        othersWatching: viewers.some(viewer => viewer.visible !== false && (requester === null || viewer.sessionKey !== requester)),
        othersInteracting: this.othersInteracting(lane, requester)
      };
    };
    const holder = open('primary-device')[0];
    const choices = displayChoices({
      whatsAppSessionId,
      deviceOffersAccount: offer.device.offers,
      // A device step holds the device: Primary is refused, and its window's viewers move to Web (user 12-06).
      deviceBusy: offer.device.busy,
      deviceWindow: holder ? window(holder) : null,
      webUsable: offer.webUsable,
      webWindows: open('web').map(window),
      webWindowCap: this.webWindowCap
    });
    return { choices, number: offer.device.number, holder: holder?.whatsAppSessionId ?? null };
  }

  private accountOffer(whatsAppSessionId: string, fresh: boolean): Promise<AccountOffer> {
    const cached = this.offers.get(whatsAppSessionId);
    if (!fresh && cached && Date.now() - cached.at < OFFER_TTL_MS) return cached.offer;
    const offer = (async (): Promise<AccountOffer> => {
      const device = await this.deviceOffer(whatsAppSessionId);
      // An account the device does not hold keeps WhatsApp Web as before, linked or not (its QR is the way in).
      return { device, webUsable: device.offers ? await this.webWorkspaceLinked(whatsAppSessionId) : true };
    })();
    this.offers.set(whatsAppSessionId, { at: Date.now(), offer });
    return offer;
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
      // Busy means one of the device's own steps holds it, not a person in the viewport. Sidecars before 12-06 do not
      // say who holds it: their session is busy only during a step, and without a session any holder is a step.
      const holder = hello && 'holder' in hello ? hello.holder : undefined;
      const busy = holder !== undefined ? holder === 'journey' : display.session ? display.session.state === 'busy' : hello?.busy === true;
      return { offers, busy, number: offers ? number : null };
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

  /** A window gives way to another; its viewers wait, and take a free place if there is one. */
  private async yieldLane(lane: Lane): Promise<void> {
    const viewers = this.viewersOf(lane);
    await this.endLane(lane, 'gave-way');
    if (this.isCurrent(lane)) this.lanes.delete(lane.key);
    for (const viewer of viewers) {
      Object.assign(viewer, { display: null, waiting: 'This window gave way to another account. It opens again when a window is free.' });
    }
    this.broadcastStatus();
    this.retryWaiting();
  }

  /**
   * The console does not see a device step end: the Primary window closed when its viewers moved. So a viewer moved off
   * Primary, or waiting for a window, asks again on its stream's heartbeat. A waiting viewer tries its place again; a
   * moved one is told once Primary is offered again (the notice goes, the Primary button comes back).
   */
  private async recheckPlacement(viewer: Viewer): Promise<void> {
    if (this.viewers.get(viewer.viewerId) !== viewer) return;
    if (viewer.waiting && !viewer.display) {
      this.retryWaiting();
      return;
    }
    if (!viewer.moved) return;
    const offer = await this.choicesFor(viewer.whatsAppSessionId, viewer.sessionKey || null, true).catch(() => null);
    const reason = offer?.choices.primary.reason;
    if (!offer || reason === 'device-busy' || reason === 'device-unavailable' || this.viewers.get(viewer.viewerId) !== viewer) return;
    viewer.moved = null;
    await this.sendViewerStatus(viewer);
  }

  /** A window closed, failed or gave way: waiting viewers try again, taking only free places. */
  private retryWaiting(): void {
    for (const viewer of this.viewers.values()) {
      if (!viewer.waiting || viewer.display || this.retrying.has(viewer)) continue;
      this.retrying.add(viewer);
      void this.attach(viewer, viewer.preference, false).finally(() => this.retrying.delete(viewer));
    }
  }

  /** What the engine reports, applied only while it is still this window's engine. */
  private engineHost(lane: Lane, current: () => boolean): EngineHost {
    const controller = () => {
      const viewer = lane.controllerViewerId ? this.viewers.get(lane.controllerViewerId) : undefined;
      return viewer && viewer.visible !== false && this.watches(viewer, lane) ? viewer : undefined;
    };
    return {
      frame: ({ data, width, height }) => {
        if (!current()) return;
        const frame: LastFrame = { seq: ++this.frameSeq, dataUrl: `data:image/jpeg;base64,${data}`, width, height, receivedAt: new Date().toISOString() };
        lane.lastFrame = frame;
        for (const viewer of this.viewersOf(lane)) {
          if (!this.media.hasDecodedDisplay(viewer.viewerId)) viewer.send('frame', frame);
        }
      },
      failed: message => {
        if (!current()) return;
        // Failing the window drops its control; the operator who had it keeps it in Web.
        const controller = lane.controllerViewerId;
        this.failLane(lane, message);
        if (lane.display === 'primary-device') void this.evacuatePrimary(lane, 'device-gone', controller);
      },
      error: message => { if (current()) lane.lastError = message; },
      changed: () => {
        if (!current()) return;
        this.broadcastStatus();
        // The sidecar marks its session busy only while one of the device's own steps holds the device.
        if (lane.engine instanceof PrimaryDeviceViewportEngine && lane.engine.status().deviceState === 'busy') {
          void this.evacuatePrimary(lane, 'device-step');
        }
      },
      surfaceChanged: () => {
        if (!current()) return;
        lane.lastFrame = null;
        if (lane.display === 'primary-device') void this.revokeLaneMedia(lane);
      },
      clipboard: text => {
        const viewer = current() ? controller() : undefined;
        if (viewer) viewer.send('clipboard', { text, at: Date.now() });
      },
      link: url => {
        const viewer = current() ? controller() : undefined;
        if (viewer) viewer.send('integration', { kind: 'external', url });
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
    if (!viewer) {
      return false;
    }
    viewer.viewport = { ...viewer.viewport, ...viewport };
    if (visible !== undefined) viewer.visible = visible;
    const lane = this.laneOf(viewer);
    if (!lane) {
      // A waiting viewer keeps its size for when its window opens.
      return Boolean(viewer.waiting);
    }
    if (visible === false) {
      await this.media.revoke(viewerId);
      if (lane.controllerViewerId === viewerId) await this.setControl({ viewerId, whatsAppSessionId: viewer.whatsAppSessionId, surface: viewer.surface, mode: 'view_only' });
    }
    if (!lane.engine) {
      return true;
    }
    await this.applyViewport(lane, this.preferredViewport(lane));
    return true;
  }

  private async applyViewport(lane: Lane, viewport: ViewportPatch): Promise<void> {
    if (lane.display === 'web' && lane.starting) {
      // The Web engine starts its screencast during open. Apply the latest viewer size once it is ready.
      await lane.starting;
      viewport = this.preferredViewport(lane, viewport);
    }
    await lane.engine?.setViewport(viewport);
  }

  private detachViewer(viewerId: string): void {
    const viewer = this.viewers.get(viewerId);
    this.viewers.delete(viewerId);
    const lane = viewer ? this.laneOf(viewer) : this.laneControlledBy(viewerId);
    if (lane) this.leaveLane(lane, viewer, viewerId, 'viewer-disconnected');
    else void this.media.revoke(viewerId);
    this.broadcastStatus();
  }

  /**
   * A device step took the primary device, or its service stopped answering. User 12-06: "these background jobs that
   * need the waydroid ui should kick users into whatsapp web so they can run the ui themselves. the ui should remain
   * unavalable for remoting while these run." Every viewer of the Primary window moves to the account's Web
   * window, as switchDisplay moves one, control included, and Primary stays refused (device-busy, or
   * device-unavailable while the device does not answer) until the step ends. A viewer whose Web cannot open
   * stays where it is and sees Primary busy, as before.
   */
  private async evacuatePrimary(lane: Lane, why: 'device-step' | 'device-gone', controller = lane.controllerViewerId): Promise<void> {
    if (lane.display !== 'primary-device' || this.evacuating.has(lane.key)) return;
    this.evacuating.add(lane.key);
    try {
      this.offers.delete(lane.whatsAppSessionId);
      for (const viewer of [...this.viewersOf(lane)]) {
        if (this.viewers.get(viewer.viewerId) !== viewer) continue;
        const controlled = controller === viewer.viewerId;
        const opened = await this.openWindow({ whatsAppSessionId: viewer.whatsAppSessionId, preference: 'web', source: viewer.surface,
          viewport: viewer.viewport, requester: viewer.sessionKey || null, viewer }).catch((error: unknown) => ({ refused: errorMessage(error) }));
        if ('refused' in opened) continue;
        viewer.moved = why === 'device-step' ? MOVED_FOR_STEP : MOVED_DEVICE_GONE;
        await this.auditEvent('operator_console.whatsapp_web.display.switched', {
          whatsAppSessionId: viewer.whatsAppSessionId, viewerId: viewer.viewerId, display: 'web', reason: why
        });
        if (opened.lane !== lane) this.leaveLane(lane, viewer, viewer.viewerId, why);
        if (controlled && this.viewers.get(viewer.viewerId) === viewer) {
          await this.setControl({ viewerId: viewer.viewerId, whatsAppSessionId: viewer.whatsAppSessionId, surface: viewer.surface, mode: 'interactive' })
            .catch(() => undefined);
        }
        if (opened.lane.lastFrame) viewer.send('frame', opened.lane.lastFrame);
      }
    } finally {
      this.evacuating.delete(lane.key);
      this.broadcastStatus();
    }
  }

  /** A viewer left a window (it disconnected or moved): it gives up control, and the window closes without viewers. */
  private leaveLane(lane: Lane, viewer: Viewer | undefined, viewerId: string, reason: string): void {
    lane.engine?.forgetViewer(viewerId);
    void this.media.revoke(viewerId);
    if (lane.controllerViewerId === viewerId) {
      lane.controllerViewerId = null;
      lane.interactiveSurface = null;
      void this.nextEpoch(lane).catch(() => undefined);
      void this.auditEvent('operator_console.whatsapp_web.control.released', { viewerId, reason, display: lane.display });
      lane.engine?.filesControlChanged();
    }
    if (!viewer) return;
    if (this.viewersOf(lane).length === 0) {
      void this.stopLane(lane, 'last-viewer-left').catch(() => undefined);
    } else {
      void this.applyViewport(lane, this.preferredViewport(lane)).catch(() => undefined);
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
      display: lane.display,
      error: message
    }).catch(() => undefined);
    this.retryWaiting();
  }

  private detachEngine(lane: Lane): WhatsAppWebEngine | null {
    void this.revokeLaneMedia(lane);
    if (lane.display === 'web') {
      for (const key of [...this.identityPersistence.keys()]) if (key.startsWith(`${lane.whatsAppSessionId}:`)) this.identityPersistence.delete(key);
    }
    const engine = lane.engine;
    lane.engine = null;
    return engine;
  }

  private async closeEngine(lane: Lane): Promise<void> {
    const engine = this.detachEngine(lane);
    if (!engine) return;
    const closing = engine.close().catch((error) => {
      lane.lastError = errorMessage(error);
    });
    this.closingEngines.add(closing);
    try { await closing; } finally { this.closingEngines.delete(closing); }
  }

  private broadcastStatus(): void {
    void this.getSettings().then(settings => Promise.all([...this.viewers.values()].map(viewer => this.sendViewerStatus(viewer, settings))))
      .catch(() => undefined);
  }

  private async sendViewerStatus(viewer: Viewer, settings?: WhatsAppWebSettings): Promise<void> {
    const sequence = ++this.statusSequence;
    const status = await this.viewerStatus(viewer, settings);
    // Account checks can finish out of order. An old waiting status would clear a live picture.
    if (this.viewers.get(viewer.viewerId) !== viewer || sequence <= (viewer.statusSequence ?? 0)) return;
    viewer.statusSequence = sequence;
    viewer.send('status', status);
  }

  /** What one viewer sees: its window, where it could open, and whether Primary is locked for it. */
  private async viewerStatus(viewer: Viewer, settings?: WhatsAppWebSettings): Promise<WhatsAppWebStatus> {
    return this.statusWithSettings(settings ?? await this.getSettings(), viewer.whatsAppSessionId, { viewer });
  }

  private async statusWithSettings(settings: WhatsAppWebSettings, whatsAppSessionId: string | null | undefined,
    view: { viewer?: Viewer; display?: LaneDisplay | undefined } = {}): Promise<WhatsAppWebStatus> {
    const selectedWhatsAppSessionId = whatsAppSessionId ?? null;
    const viewer = view.viewer;
    const lane = !selectedWhatsAppSessionId ? undefined
      : viewer ? this.laneOf(viewer)
        : view.display ? this.lanes.get(laneKey(selectedWhatsAppSessionId, view.display)) : this.preferredLaneOf(selectedWhatsAppSessionId);
    const engine = lane?.engine ?? null;
    const running = Boolean(engine?.isOpen);
    const starting = Boolean(lane?.starting);
    const identity = selectedWhatsAppSessionId
      ? await this.identityStatusForSession(selectedWhatsAppSessionId, running, engine)
      : {};
    if (identity.identityStatus === 'mismatched' && selectedWhatsAppSessionId) {
      await this.rejectMismatchedBrowserIdentity(selectedWhatsAppSessionId, identity.observedWid ?? null);
    }
    const requester = viewer ? viewer.sessionKey || null : null;
    const choices = selectedWhatsAppSessionId ? await this.choiceStatus(selectedWhatsAppSessionId, requester) : null;
    const files = engine?.filesStatus();
    const linkedMedia = Boolean(running && engine?.media);
    const primaryVideo = Boolean(running && this.primaryVideoReady && engine instanceof PrimaryDeviceViewportEngine && engine.mediaSession);
    const primaryAudio = primaryVideo && this.primaryAudioReady;
    return {
      state: lane?.lastError && !running ? 'failed' : starting ? 'starting' : running ? 'running' : 'stopped',
      running,
      starting,
      whatsAppSessionId: selectedWhatsAppSessionId,
      activeWhatsAppSessionId: lane ? selectedWhatsAppSessionId : this.defaultSessionId(),
      viewerCount: lane ? this.viewersOf(lane).length
        : selectedWhatsAppSessionId ? [...this.viewers.values()].filter(other => other.whatsAppSessionId === selectedWhatsAppSessionId).length
          : this.viewers.size,
      controllerViewerId: lane?.controllerViewerId ?? null,
      interactiveSurface: lane?.interactiveSurface ?? null,
      lastFrameAt: lane?.lastFrame?.receivedAt ?? null,
      lastError: lane?.lastError ?? null,
      url: engine?.url() ?? null,
      title: null,
      profilePath: selectedWhatsAppSessionId ? await this.profilePath(selectedWhatsAppSessionId) : null,
      ...identity,
      mediaAvailable: linkedMedia,
      viewerCapabilities: {
        display: linkedMedia || primaryVideo,
        sound: linkedMedia || primaryAudio,
        microphone: linkedMedia || primaryAudio,
        imageClipboard: linkedMedia || (engine instanceof PrimaryDeviceViewportEngine && engine.canTransferFiles),
        fileDrop: linkedMedia || (engine instanceof PrimaryDeviceViewportEngine && engine.canTransferFiles),
        openPhoneChat: engine instanceof PrimaryDeviceViewportEngine && engine.canOpenChat,
        openChatPanel: engine instanceof PrimaryDeviceViewportEngine && engine.canOpenPanels
      },
      ...(engine?.layout(running) ?? { compactLayout: 'desktop' as const, chatOpen: false, backAvailable: false, navAvailable: false }),
      ...(lane ? { display: lane.display } : {}),
      ...(engine instanceof PrimaryDeviceViewportEngine ? engine.status() : {}),
      ...(files ? { files } : {}),
      placementNotice: viewer?.waiting ?? null,
      movedNotice: viewer?.moved ?? null,
      ...(choices ? { choices } : {}),
      controlLock: lane && viewer && lane.controllerViewerId !== viewer.viewerId && this.lockedFor(lane, requester)
        ? choiceRefusal('display-controlled', null) : null,
      windows: this.openWindows(),
      settings
    };
  }

  /** Primary and Web for this account and login, as statuses show them. Unknown (the device does not answer): nothing. */
  private async choiceStatus(whatsAppSessionId: string, requester: string | null): Promise<WhatsAppWebChoices | null> {
    const offer = await this.choicesFor(whatsAppSessionId, requester).catch(() => null);
    if (!offer) return null;
    const holder = offer.choices.primary.reason === 'display-in-use' ? await this.holderLabel(offer.holder) : null;
    const shown = (choice: DisplayChoice): WhatsAppWebChoice => ({
      open: choice.open,
      view: choice.view,
      interact: choice.interact,
      recommended: offer.choices.recommended === choice.display,
      notice: choice.reason ? choiceRefusal(choice.reason, holder) : null
    });
    return { primary: shown(offer.choices.primary), linkedDevice: shown(offer.choices.linkedDevice) };
  }

  /** The open windows of every account, for operators deciding where to look. */
  private openWindows(): WhatsAppWebWindow[] {
    return [...this.lanes.values()]
      .filter(lane => lane.engine || lane.starting)
      .map(lane => ({ whatsAppSessionId: lane.whatsAppSessionId, display: lane.display, viewerCount: this.viewersOf(lane).length }));
  }

  /** The session a request without one means: the newest window's. */
  private defaultSessionId(): string | null {
    let newest: string | null = null;
    for (const lane of this.lanes.values()) newest = lane.whatsAppSessionId;
    return newest;
  }

  /** Follow the controller. After Primary releases control, keep Android at its last controlled size. */
  private preferredViewport(lane: Lane, fallback: ViewportPatch = {}): ViewportPatch {
    const controller = lane.controllerViewerId ? this.viewers.get(lane.controllerViewerId) : undefined;
    if (controller && this.watches(controller, lane) && controller.visible !== false && completeViewport(controller.viewport)) {
      if (lane.display === 'primary-device') lane.primaryControlViewport = controller.viewport;
      return controller.viewport;
    }
    if (lane.primaryControlViewport) return lane.primaryControlViewport;
    const candidates = this.viewersOf(lane)
      .filter((viewer) => viewer.visible !== false)
      .map((viewer) => viewer.viewport)
      .filter(completeViewport);
    if (candidates.length === 0) {
      return fallback;
    }
    return candidates.reduce((largest, candidate) =>
      candidate.width * candidate.height > largest.width * largest.height ? candidate : largest
    );
  }

  private async withAccountRoute<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const mode = process.env.WABP_COMPANION_ROUTING;
    if (!mode || mode === 'report') return run();
    const session = await this.db.whatsAppSession.findUniqueOrThrow({ where: { id: sessionId },
      select: { whatsAppAccountId: true, runtimeBindings: { select: { whatsAppAccountId: true }, take: 1 } } });
    const companion = await reserveCompanion(this.db, session.whatsAppAccountId ?? session.runtimeBindings[0]?.whatsAppAccountId ?? null, sessionId);
    if (!companionRoutingRequired(companion.slot, mode)) return run();
    if (!process.env.WABP_WEB_RUNTIME_SOCKET) throw new Error('The account viewer worker is unavailable.');
    return withViewerRoute(companion.routeKey, companion.slot, run);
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
    running: boolean,
    engine: WhatsAppWebEngine | null = this.lanes.get(laneKey(whatsAppSessionId, 'web'))?.engine ?? null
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
    const lane = this.lanes.get(laneKey(whatsAppSessionId, 'web'));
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
