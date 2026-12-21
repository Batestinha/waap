import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { appSchema, type AndroidUserKind, type App, type Hello, type Slot } from '../../../packages/primary-device-protocol/src';
import { primaryDeviceNumber } from '../primaryDevice/client';
import { normalizePhoneNumber } from '../whatsapp/accountService';
import {
  identityKey, separateIdentitiesSchema, type AppIdentity, type IdentityOrder, type IdentityPlan, type IdentityStatus, type SeparateIdentities
} from './primaryDeviceIdentities';
import { exitsView, type ExitsView } from './primaryDeviceExits';

/**
 * Where the primary device puts a new account (docs/primary-device-pool.md, build step 1). The console decides and
 * names the slot; the sidecar only performs the step. One policy, in one setting:
 *
 * - `businessShare`: the share of the device's accounts in WhatsApp Business, 0 to 100; the rest go to WhatsApp. At 0
 *   or 100 new connections go to that app only. In between, each goes to the app that keeps the device's mix closest
 *   to the share, and to the other app when that one has no place. An account may name its own app instead, and only
 *   an account that allows it goes to the other app when its own is full.
 * - `appSharing`: whether two accounts share one app (each app holds two). Accounts in one app share its identity on
 *   the device (the device model and network Silver Rabbit gives the app on its Android user) and its fate (a crash,
 *   update or logout), so this trades memory and Android users against separation:
 *   - `never`: one account per app;
 *   - `when-full`: an account gets an app of its own while one is free anywhere, and shares only after that;
 *   - `always`: two per app, packed onto the first Android user with room (the fewest users and app processes).
 *   An account may set its own. An account that never shares keeps every other account out of its app, and one that
 *   shares only when full is joined only when no app of its own is left for the newcomer.
 * - `separateIdentities` (primaryDeviceIdentities.ts, opt-in): whether new accounts get an identity of their own (the
 *   app's device model and exit). It wins over app sharing where they disagree: `always` never shares an app,
 *   `until-full` shares one only when out of room (an account that never shares still never does), and only `never`
 *   leaves app sharing to its own setting.
 *
 * Android users are tried in order of their kind: the owner, its work profile, its clone profile, then running
 * secondary users. Starting a stopped user, creating users and adding devices are later build steps: a stopped user
 * takes no new account here.
 */
export const PLACEMENT_POLICY_KEY = 'primaryDevice.placement.v1';

export const accountPlacementSchema = z.object({
  /** The app for this account's new registrations, instead of the policy's preference. */
  app: appSchema.optional(),
  /** The account may go to the other app when its own app has no free place. */
  otherApp: z.boolean().optional(),
  /** Whether this account shares an app, instead of the policy's setting. */
  appSharing: z.enum(['never', 'when-full', 'always']).optional()
}).strict();
export type AccountPlacement = z.infer<typeof accountPlacementSchema>;

export const appSharingSchema = z.enum(['never', 'when-full', 'always']);
export type AppSharing = z.infer<typeof appSharingSchema>;
export const businessShareSchema = z.number().int().min(0).max(100);

export const placementPolicySchema = z.object({
  businessShare: businessShareSchema.default(100),
  appSharing: appSharingSchema.default('always'),
  /** Opt-in: until an operator chooses otherwise, new accounts get no identity of their own. */
  separateIdentities: separateIdentitiesSchema.default('never'),
  /** By WhatsApp account id. */
  accounts: z.record(z.string().min(1).max(128), accountPlacementSchema).default({})
}).strict();
export type PlacementPolicy = z.infer<typeof placementPolicySchema>;

/**
 * A policy saved before the share and the sharing setting (12-07) had an app preference and accounts per app: read as
 * the same choices, 100 or 0 % Business, and two per app packed or one.
 */
function readLegacy(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { appPreference, accountsPerApp, ...rest } = value as Record<string, unknown>;
  // Earlier installs stored a free-text tier. Ignore it even during a rolling upgrade.
  if (rest.accounts && typeof rest.accounts === 'object' && !Array.isArray(rest.accounts)) {
    rest.accounts = Object.fromEntries(Object.entries(rest.accounts).flatMap(([id, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !('critical' in value)) return [[id, value]];
      const { critical: removed, ...preferences } = value;
      return Object.keys(preferences).length ? [[id, preferences]] : [];
    }));
  }
  return {
    ...(appPreference === 'business' || appPreference === 'whatsapp' ? { businessShare: appPreference === 'business' ? 100 : 0 } : {}),
    ...(accountsPerApp === 1 || accountsPerApp === 2 ? { appSharing: accountsPerApp === 1 ? 'never' : 'always' } : {}),
    ...rest
  };
}

const storedPolicySchema = z.preprocess(readLegacy, placementPolicySchema.extend({
  revision: z.number().int().nonnegative().default(0),
  updatedAt: z.string().datetime().nullable().default(null)
}));
export type StoredPlacementPolicy = z.infer<typeof storedPolicySchema>;

export const DEFAULT_PLACEMENT_POLICY: StoredPlacementPolicy = {
  businessShare: 100, appSharing: 'always', separateIdentities: 'never', accounts: {}, revision: 0, updatedAt: null
};

/** The parts of the policy placement reads. */
export type PlacementRules = Pick<PlacementPolicy, 'businessShare' | 'appSharing' | 'separateIdentities' | 'accounts'>;

export const policyUpdateSchema = z.object({
  businessShare: businessShareSchema,
  appSharing: appSharingSchema,
  /** Absent (a page from before it): the policy keeps the one it has. */
  separateIdentities: separateIdentitiesSchema.optional(),
  /** The revision the operator edited: another operator's save in between refuses this one. */
  revision: z.number().int().nonnegative()
}).strict();

export const placementPreviewSchema = z.object({
  policy: policyUpdateSchema.optional(),
  app: appSchema.optional()
}).strict();

export const accountPlacementUpdateSchema = z.object({
  app: appSchema.nullable(),
  otherApp: z.boolean(),
  /** Null: the policy's. Absent (a page from before it): the account keeps the one it has. */
  appSharing: appSharingSchema.nullable().optional(),
  revision: z.number().int().nonnegative()
}).strict();

export class PlacementPolicyError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

/** The policy setting. One console process writes it; writes queue behind each other and check the revision. */
export class PlacementPolicyStore {
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: Pick<PrismaClient, 'botSetting'>, private readonly now: () => number = Date.now) {}

  async read(): Promise<StoredPlacementPolicy> {
    const row = await this.db.botSetting.findUnique({ where: { key: PLACEMENT_POLICY_KEY } });
    const parsed = storedPolicySchema.safeParse(row?.valueJson ?? null);
    return parsed.success ? parsed.data : { ...DEFAULT_PLACEMENT_POLICY, accounts: {} };
  }

  /** Applies `change` to the stored policy when `revision` is still the stored one. */
  async update(revision: number, change: (policy: StoredPlacementPolicy) => PlacementPolicy): Promise<StoredPlacementPolicy> {
    const run = this.writing.then(async () => {
      const current = await this.read();
      if (current.revision !== revision) {
        throw new PlacementPolicyError(409, 'Someone else changed the placement policy meanwhile. Reload the page and make the change again.');
      }
      const next: StoredPlacementPolicy = {
        // The change may hand back the stored revision and time with the policy: they are set here.
        ...placementPolicySchema.strip().parse(change(current)),
        revision: current.revision + 1,
        updatedAt: new Date(this.now()).toISOString()
      };
      const valueJson = next as unknown as object;
      await this.db.botSetting.upsert({
        where: { key: PLACEMENT_POLICY_KEY },
        create: { key: PLACEMENT_POLICY_KEY, valueJson, description: 'Primary device: which WhatsApp app and Android user new accounts go to.' },
        update: { valueJson }
      });
      return next;
    });
    this.writing = run.catch(() => undefined);
    return run;
  }
}

export type PlacementUserKind = AndroidUserKind | 'unknown';

/** One Android user as placement sees it. */
export interface PlacementUser {
  id: number;
  kind: PlacementUserKind;
  running: boolean;
  /** Android starts this user by itself, so its apps run after every Android start; null while not verified. */
  startsWithAndroid: boolean | null;
  /** The WhatsApp apps installed for this user; null when the device does not say. */
  apps: App[] | null;
}

const KIND_ORDER: Record<PlacementUserKind, number> = { owner: 0, 'work-profile': 1, 'clone-profile': 2, secondary: 3, other: 4, unknown: 4 };
// A clone profile runs beside its parent, but whether Android starts it by itself is not verified yet.
const STARTS_WITH_ANDROID: Record<PlacementUserKind, boolean | null> = { owner: true, 'work-profile': true, 'clone-profile': null, secondary: false, other: null, unknown: null };
const KIND_NAMES: Record<PlacementUserKind, string | null> = {
  owner: 'owner', 'work-profile': 'work profile', 'clone-profile': 'clone profile', secondary: 'secondary user', other: null, unknown: null
};
export const APP_NAMES: Record<App, string> = { whatsapp: 'WhatsApp', business: 'WhatsApp Business' };

export function androidUserName(user: Pick<PlacementUser, 'id' | 'kind'>): string {
  const kind = KIND_NAMES[user.kind];
  return kind ? `Android user ${user.id} (${kind})` : `Android user ${user.id}`;
}

/**
 * The device's Android users, from its hello and the slots. User 0 is always the owner; other users have a kind only
 * when the sidecar reports one. A user that only the slots name counts as stopped, unless the device runs and could
 * not list its users at all (its `pm list users` failed): then nothing says it stopped.
 */
export function placementUsers(hello: Pick<Hello, 'device'> | null, slots: readonly Pick<Slot, 'androidUser'>[]): PlacementUser[] {
  const users = new Map<number, PlacementUser>();
  const unlisted = Boolean(hello?.device.reachable && hello.device.booted && !hello.device.androidUsers.length);
  for (const user of hello?.device.androidUsers ?? []) {
    const kind: PlacementUserKind = user.kind ?? (user.id === 0 ? 'owner' : 'unknown');
    users.set(user.id, { id: user.id, kind, running: user.running, startsWithAndroid: STARTS_WITH_ANDROID[kind], apps: user.apps ? [...user.apps] : null });
  }
  for (const slot of slots) {
    if (users.has(slot.androidUser)) continue;
    const kind: PlacementUserKind = slot.androidUser === 0 ? 'owner' : 'unknown';
    users.set(slot.androidUser, { id: slot.androidUser, kind, running: unlisted, startsWithAndroid: STARTS_WITH_ANDROID[kind], apps: null });
  }
  return [...users.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id - b.id);
}

/** What one account asks of placement. */
export interface PlacementRequest {
  /** The app it must use (its own, or the operator's choice for this connection); absent, the policy's share picks. */
  app?: App | undefined;
  /** May go to the other app when `app` has no free place. */
  otherApp: boolean;
  /** Whether it shares an app: its own setting, else the policy's. */
  appSharing: AppSharing;
  /** A move: the Android user the number leaves goes first (WhatsApp Business offers to take the number over there). */
  nearUser?: number | undefined;
}

/** The console account each held slot belongs to, by slot key: whose sharing setting a second account would meet. */
export type SlotHolders = ReadonlyMap<string, string>;

export type PlacementResult =
  | { slot: Slot; user: PlacementUser; usedOtherApp: boolean }
  | { slot: null; reason: string };

const holds = (slot: Pick<Slot, 'state'>) => slot.state === 'registered' || slot.state === 'registering';
const otherAppOf = (app: App): App => (app === 'business' ? 'whatsapp' : 'business');
const SHARE_EPSILON = 1e-9;

/** The app the policy's share picks for one more account: the one that leaves the device's mix closest to the share. */
export function shareApp(slots: readonly Pick<Slot, 'app' | 'state'>[], businessShare: number): App {
  if (businessShare >= 100) return 'business';
  if (businessShare <= 0) return 'whatsapp';
  const held = slots.filter(holds);
  const business = held.filter((slot) => slot.app === 'business').length;
  const target = businessShare / 100;
  const ifBusiness = Math.abs((business + 1) / (held.length + 1) - target);
  const ifWhatsApp = Math.abs(business / (held.length + 1) - target);
  if (Math.abs(ifBusiness - ifWhatsApp) <= SHARE_EPSILON) return businessShare >= 50 ? 'business' : 'whatsapp';
  return ifBusiness < ifWhatsApp ? 'business' : 'whatsapp';
}

/** The apps an account may go to, in order. */
function appOrder(slots: readonly Slot[], policy: Pick<PlacementPolicy, 'businessShare'>, request: PlacementRequest): App[] {
  if (request.app) return request.otherApp ? [request.app, otherAppOf(request.app)] : [request.app];
  const first = shareApp(slots, policy.businessShare);
  // At 0 or 100 % the share names one app; in between, either app takes accounts.
  const oneApp = policy.businessShare <= 0 || policy.businessShare >= 100;
  return oneApp && !request.otherApp ? [first] : [first, otherAppOf(first)];
}

/**
 * App sharing as separate identities allow it: two accounts in one app share its identity, so `always` never shares,
 * `until-full` shares only when out of room (or never, for an account that never does), and `never` leaves it be.
 */
export function effectiveSharing(identities: SeparateIdentities, sharing: AppSharing): AppSharing {
  if (identities === 'always') return 'never';
  if (identities === 'until-full') return sharing === 'never' ? 'never' : 'when-full';
  return sharing;
}

/** Whether the account in `slot` shares its app: its own setting, else the policy's, as separate identities allow. */
export function slotSharing(policy: Pick<PlacementPolicy, 'appSharing' | 'separateIdentities' | 'accounts'>, holders: SlotHolders, slot: Pick<Slot, 'key'>): AppSharing {
  const account = holders.get(slot.key);
  return effectiveSharing(policy.separateIdentities, (account ? policy.accounts[account]?.appSharing : undefined) ?? policy.appSharing);
}

/**
 * One pass of placement: whether apps that hold an account may be shared yet, and which apps without one it takes:
 * any, those with an identity of their own ready for an account, or those without one.
 */
interface Pass {
  shareNow: boolean;
  empty: 'any' | 'own' | 'none';
}

/**
 * The passes for a mode: an app of its own with an identity first, then one without, then a shared one. `always`
 * takes only the first, even with no plan: without the host no app has an identity of its own to give.
 */
function passes(identities: SeparateIdentities, plan: IdentityPlan | undefined): Pass[] {
  if (identities === 'always') return [{ shareNow: false, empty: 'own' }];
  if (!plan || identities === 'never') return [{ shareNow: false, empty: 'any' }, { shareNow: true, empty: 'any' }];
  return [{ shareNow: false, empty: 'own' }, { shareNow: false, empty: 'none' }, { shareNow: true, empty: 'any' }];
}

/** Why an app without an account does not fit the pass, or null when it does. */
function emptyRefusal(where: string, identity: AppIdentity | undefined, pass: Pass): string | null {
  if (pass.empty === 'any') return null;
  if (!identity) return `${where} has no identity of its own: the console cannot reach the host that gives them.`;
  if (pass.empty === 'none') return identity.choice === 'none' ? null : `${where} has an identity of its own.`;
  if (identity.choice === 'own' && identity.ready) return null;
  return identity.choice === 'own'
    ? `${where} has no identity of its own ready: ${identity.why ?? 'no exit is free for it'}.`
    : `${where} gets no identity of its own: every exit has an identity.`;
}

/**
 * The place `user`'s copy of `app` has for the account, or why it has none. An app no account holds is the account's
 * own; one that holds an account is shared, which both accounts' settings must allow: `never` on either side refuses,
 * and `when-full` on either side waits for `shareNow` (no app of its own left anywhere for the account).
 */
/** A previous registration is still reserved until the device proves that the old copy is gone. */
export function movedTo(slots: readonly Slot[], source: Slot): Pick<Slot, 'androidUser' | 'app'> | undefined {
  if (source.state !== 'logged-out' || !source.number) return;
  const target = slots.find(s => s.state === 'registered' && s.number === source.number
    && (s.androidUser !== source.androidUser || s.app !== source.app));
  if (target) return { androidUser: target.androidUser, app: target.app };
}

function appPlace(slots: readonly Slot[], user: PlacementUser, app: App, policy: Pick<PlacementPolicy, 'appSharing' | 'separateIdentities' | 'accounts'>,
  holders: SlotHolders, request: Pick<PlacementRequest, 'appSharing'>, pass: Pass, plan?: IdentityPlan):
  { slot: Slot; reason: null } | { slot: null; reason: string } {
  const own = slots.filter((slot) => slot.androidUser === user.id && slot.app === app).sort((a, b) => a.index - b.index);
  const where = `${APP_NAMES[app]} on ${androidUserName(user)}`;
  if (!own.length || (user.apps && !user.apps.includes(app))) return { slot: null, reason: `${APP_NAMES[app]} is not installed for ${androidUserName(user)}.` };
  if (!user.running) return { slot: null, reason: `${androidUserName(user)} is stopped; the service does not start users yet.` };
  // A second account is added to an app that holds a first one: index 2 only beside a registered index 1.
  const slot = own.find((candidate) => candidate.state === 'free'
    && (candidate.index === 1 || own.some((other) => other.key !== candidate.key && other.state === 'registered')));
  if (!slot) {
    if (own.some(s => movedTo(slots, s))) return { slot: null, reason: `${where} needs its previous registration cleared.` };
    if (own.some(s => s.state === 'logged-out' && s.number)) return { slot: null, reason: `${where} is reserved for sign-in.` };
    return { slot: null, reason: `${where} has no free place.` };
  }
  const holding = own.filter(holds);
  if (!holding.length) {
    const refusal = emptyRefusal(where, plan?.get(identityKey(app, user.id)), pass);
    return refusal ? { slot: null, reason: refusal } : { slot, reason: null };
  }
  const theirs = holding.map((held) => slotSharing(policy, holders, held));
  if (request.appSharing === 'never') return { slot: null, reason: `${where} holds an account, and this account never shares an app.` };
  if (theirs.includes('never')) return { slot: null, reason: `${where} holds an account that never shares its app.` };
  if (!pass.shareNow && (request.appSharing === 'when-full' || theirs.includes('when-full'))) {
    return { slot: null, reason: `${where} holds an account, and is shared only when no app of its own is free.` };
  }
  return { slot, reason: null };
}

/**
 * The slot a new account (or a moving one) goes to, or why there is none. Apps: the wanted one (or the share's), then
 * the other when allowed. Users: the move's own user first, then by kind (owner, work profile, clone profile, running
 * secondary users). Within an app, place 1 before place 2. An app of its own anywhere comes before an app shared with
 * an account that shares only when full. With separate identities (`plan`, from identityPlan): an app of its own with
 * an identity of its own first; with `until-full` then one without, then a shared one; with `always` nothing else.
 */
export function placeAccount(slots: readonly Slot[], users: readonly PlacementUser[], policy: PlacementRules,
  request: PlacementRequest, holders: SlotHolders = new Map(), plan?: IdentityPlan): PlacementResult {
  const apps = appOrder(slots, policy, request);
  const ordered = [...users].sort((a, b) => Number(b.id === request.nearUser) - Number(a.id === request.nearUser)
    || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id - b.id);
  let reasons: string[] = [];
  for (const pass of passes(policy.separateIdentities, plan)) {
    reasons = [];
    for (const app of apps) {
      for (const user of ordered) {
        const found = appPlace(slots, user, app, policy, holders, request, pass, plan);
        if (found.slot) return { slot: found.slot, user, usedOtherApp: Boolean(request.app) && app !== request.app };
        reasons.push(found.reason);
      }
    }
  }
  const where = apps.map((app) => APP_NAMES[app]).join(' or ');
  return { slot: null, reason: `No ${where} place can take another account. ${[...new Set(reasons)].join(' ')}`.trim() };
}

/** The console account of each held slot, by slot key, from the number the slot holds. */
export async function slotHolders(db: Pick<PrismaClient, 'whatsAppAccount'>, slots: readonly Slot[]): Promise<Map<string, string>> {
  const held = slots.filter((slot) => holds(slot) && slot.number);
  if (!held.length) return new Map();
  const accounts = await db.whatsAppAccount.findMany({ where: { phoneNumber: { not: null } }, select: { id: true, phoneNumber: true } });
  const byNumber = new Map<string, string>();
  for (const account of accounts) {
    const number = primaryDeviceNumber(normalizePhoneNumber(account.phoneNumber));
    if (number) byNumber.set(number, account.id);
  }
  const result = new Map<string, string>();
  for (const slot of held) {
    const account = byNumber.get(slot.number!);
    if (account) result.set(slot.key, account);
  }
  return result;
}

/** One Android user in the capacity view. */
export interface CapacityUserView {
  id: number;
  label: string;
  kind: PlacementUserKind;
  running: boolean;
  startsWithAndroid: boolean | null;
  apps: Array<{
    app: App;
    name: string;
    installed: boolean | null;
    /** Accounts the app holds or is registering. */
    used: number;
    /** The accounts it holds, by name: two share the app, and with it their identity on the device. */
    accounts: string[];
    /** New accounts it can still take under the policy. */
    free: number;
    /** The most the policy and its accounts' settings let it hold. */
    limit: number;
    /** Why it takes no new account, when it takes none. */
    refusal?: string | undefined;
    /** Its identity, with separate identities known (an identity channel to the host). */
    identity?: AppIdentityView | undefined;
  }>;
}

/** An app's identity in the capacity view. */
export interface AppIdentityView {
  /** `own`: a device (and exit) of its own; `none`: the device's plain identity; `keeps`: it holds an account. */
  choice: 'own' | 'none' | 'keeps';
  /** What the host reports: it has its device; its exit; it keeps the host's address. null: no report. */
  device: boolean | null;
  exit: string | null;
  direct: boolean;
  /** With `own`: an exit is there for it. */
  ready: boolean;
}

/** Separate identities in the view: the choice, and what the host reports of its pools. */
export interface IdentitiesView {
  separateIdentities: SeparateIdentities;
  /** The console can reach the host's identity files (beside the primary-device socket). */
  channel: boolean;
  /** The host's last report, when it is recent. */
  reported: boolean;
  exits: { on: boolean; up: number; free: number } | null;
  problem: string | null;
}

export interface PlacementView {
  businessShare: number;
  appSharing: AppSharing;
  identities: IdentitiesView;
  /** The exits identities of their own leave through, as the host reports them; null without a channel to it. */
  exits: ExitsView | null;
  /** The accounts the device holds or is registering, per app: the mix the share is kept close to. */
  mix: Record<App, number>;
  revision: number;
  updatedAt: string | null;
  /** Accounts with their own placement, by name. */
  accounts: Array<AccountPlacement & { whatsAppAccountId: string; displayName: string }>;
  users: CapacityUserView[];
  next: { slot: string; app: App; androidUser: number; label: string } | { slot: null; reason: string };
}

export function nextView(result: PlacementResult): PlacementView['next'] {
  return result.slot
    ? { slot: result.slot.key, app: result.slot.app, androidUser: result.user.id, label: `${APP_NAMES[result.slot.app]} on ${androidUserName(result.user)}` }
    : { slot: null, reason: result.reason };
}

/** The identity side of the view: the plan, and the host's report. Absent: the console has no channel to the host. */
export interface IdentityContext {
  plan: IdentityPlan;
  status: IdentityStatus | null;
}

/** The capacity view: per Android user and app, what it holds and can still take, and where the next accounts go. */
export function placementView(slots: readonly Slot[], users: readonly PlacementUser[], policy: StoredPlacementPolicy,
  accountNames: ReadonlyMap<string, string>, holders: SlotHolders = new Map(), identities?: IdentityContext): PlacementView {
  const appsOf = (user: PlacementUser): App[] => (['whatsapp', 'business'] as const)
    .filter((app) => slots.some((slot) => slot.androidUser === user.id && slot.app === app) || Boolean(user.apps?.includes(app)));
  const sharing = effectiveSharing(policy.separateIdentities, policy.appSharing);
  const newAccount = { appSharing: sharing };
  const capacityPass: Pass = { shareNow: true, empty: policy.separateIdentities === 'always' ? 'own' : 'any' };
  const plan = identities?.plan;
  const held = slots.filter(holds);
  const status = identities?.status ?? null;
  return {
    businessShare: policy.businessShare,
    appSharing: policy.appSharing,
    identities: {
      separateIdentities: policy.separateIdentities,
      channel: Boolean(identities),
      reported: Boolean(status),
      exits: status ? { on: status.exits.on, up: status.exits.up, free: status.exits.free } : null,
      problem: status?.problem ?? null
    },
    exits: identities ? exitsView(status) : null,
    mix: { whatsapp: held.filter((slot) => slot.app === 'whatsapp').length, business: held.filter((slot) => slot.app === 'business').length },
    revision: policy.revision,
    updatedAt: policy.updatedAt,
    accounts: Object.entries(policy.accounts)
      .map(([whatsAppAccountId, placement]) => ({ whatsAppAccountId, displayName: accountNames.get(whatsAppAccountId) ?? 'An account no longer in this console', ...placement }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    users: users.map((user) => ({
      id: user.id,
      label: androidUserName(user),
      kind: user.kind,
      running: user.running,
      startsWithAndroid: user.startsWithAndroid,
      apps: appsOf(user).map((app) => {
        const own = slots.filter((slot) => slot.androidUser === user.id && slot.app === app);
        const holding = own.filter(holds);
        const place = appPlace(slots, user, app, policy, holders, newAccount, capacityPass, plan);
        const alone = sharing === 'never' || holding.some((slot) => slotSharing(policy, holders, slot) === 'never');
        const identity = plan?.get(identityKey(app, user.id));
        const limit = Math.min(alone ? Math.max(1, holding.length) : 2, own.length);
        const installed = user.apps ? user.apps.includes(app) : own.length ? null : false;
        return {
          app, name: APP_NAMES[app], installed, used: holding.length,
          accounts: holding.map((slot) => {
            const account = holders.get(slot.key);
            return (account ? accountNames.get(account) : undefined) ?? slot.profileName ?? 'An account not in this console';
          }),
          free: place.slot ? Math.max(0, Math.min(limit - holding.length, own.filter((slot) => slot.state === 'free').length)) : 0,
          limit,
          ...(place.slot ? {} : { refusal: place.reason }),
          ...(identity ? { identity: {
            choice: identity.choice ?? 'keeps',
            device: identity.reported ? identity.reported.device : null,
            exit: identity.reported?.exit ?? null,
            direct: Boolean(identity.reported?.direct),
            ready: identity.ready
          } } : {})
        };
      })
    })),
    next: nextView(placeAccount(slots, users, policy, { otherApp: false, appSharing: sharing }, holders, plan)),
  };
}

/** What one account asks of placement, from the policy and the account's own entry. No app: the policy's share picks. */
export function accountRequest(policy: PlacementPolicy, whatsAppAccountId: string | null | undefined, choice?: App): Omit<PlacementRequest, 'nearUser'> {
  const own = whatsAppAccountId ? policy.accounts[whatsAppAccountId] : undefined;
  const app = choice ?? own?.app;
  return {
    ...(app ? { app } : {}), otherApp: own?.otherApp ?? false,
    appSharing: effectiveSharing(policy.separateIdentities, own?.appSharing ?? policy.appSharing)
  };
}

/** The apps an account the device holds can move to now: the other app, when placement finds it a place there. */
export function moveTargets(slots: readonly Slot[], users: readonly PlacementUser[], policy: PlacementRules,
  held: Pick<Slot, 'app' | 'androidUser'>, request: Pick<PlacementRequest, 'appSharing'>, holders: SlotHolders = new Map(),
  plan?: IdentityPlan): App[] {
  const other = otherAppOf(held.app);
  return placeAccount(slots, users, policy, { app: other, otherApp: false, appSharing: request.appSharing, nearUser: held.androidUser }, holders, plan).slot
    ? [other] : [];
}

/**
 * The order placement tries apps for a request: its apps, each on the Android users by kind. Free exits go to apps
 * without an account in this order, so an exit is kept for the app the next account would take, not one it never uses.
 */
export function placementOrder(slots: readonly Slot[], users: readonly PlacementUser[], policy: Pick<PlacementPolicy, 'businessShare'>,
  request: Pick<PlacementRequest, 'app' | 'otherApp'> = { otherApp: false }): IdentityOrder {
  return {
    apps: appOrder(slots, policy, { appSharing: 'always', ...request }),
    users: [...users].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id - b.id).map((user) => user.id)
  };
}
