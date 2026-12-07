import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { appSchema, type AndroidUserKind, type App, type Hello, type Slot } from '../../../packages/primary-device-protocol/src';

/**
 * Where the primary device puts a new account (docs/primary-device-pool.md, build step 1). The console decides and
 * names the slot; the sidecar only performs the step. One policy, in one setting:
 *
 * - `appPreference`: the WhatsApp app new connections go to. An account may name its own app instead, and only an
 *   account that allows it goes to the other app when its own is full.
 * - `accountsPerApp`: two accounts per app (density, the default) or one (isolation: an app's crash, update or
 *   logout then touches one account, for about 0.14 GB per extra app process).
 * - Critical accounts (other systems depend on them, such as an MFA sender) go only to Android users that start
 *   with Android, and moving one needs a confirmation that names what depends on it.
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
  /** Set for an account other systems depend on: what depends on it, in words the move confirmation shows. */
  critical: z.string().trim().min(1).max(200).optional()
}).strict();
export type AccountPlacement = z.infer<typeof accountPlacementSchema>;

export const placementPolicySchema = z.object({
  appPreference: appSchema.default('business'),
  accountsPerApp: z.union([z.literal(1), z.literal(2)]).default(2),
  /** By WhatsApp account id. */
  accounts: z.record(z.string().min(1).max(128), accountPlacementSchema).default({})
}).strict();
export type PlacementPolicy = z.infer<typeof placementPolicySchema>;

const storedPolicySchema = placementPolicySchema.extend({
  revision: z.number().int().nonnegative().default(0),
  updatedAt: z.string().datetime().nullable().default(null)
});
export type StoredPlacementPolicy = z.infer<typeof storedPolicySchema>;

export const DEFAULT_PLACEMENT_POLICY: StoredPlacementPolicy = { appPreference: 'business', accountsPerApp: 2, accounts: {}, revision: 0, updatedAt: null };

export const policyUpdateSchema = z.object({
  appPreference: appSchema,
  accountsPerApp: z.union([z.literal(1), z.literal(2)]),
  /** The revision the operator edited: another operator's save in between refuses this one. */
  revision: z.number().int().nonnegative()
}).strict();

export const accountPlacementUpdateSchema = z.object({
  app: appSchema.nullable(),
  otherApp: z.boolean(),
  critical: z.string().trim().max(200).nullable(),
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
  app: App;
  /** May go to the other app when `app` has no free place. */
  otherApp: boolean;
  critical: boolean;
  /** A move: the Android user the number leaves goes first (WhatsApp Business offers to take the number over there). */
  nearUser?: number | undefined;
}

export type PlacementResult =
  | { slot: Slot; user: PlacementUser; usedOtherApp: boolean }
  | { slot: null; reason: string };

const holds = (slot: Pick<Slot, 'state'>) => slot.state === 'registered' || slot.state === 'registering';

/** Why `user`'s copy of `app` takes no new account now, or null when it takes one (the slot is then `slot`). */
function appRefusal(slots: readonly Slot[], user: PlacementUser, app: App, policy: Pick<PlacementPolicy, 'accountsPerApp'>, critical: boolean):
  { slot: Slot; reason: null } | { slot: null; reason: string } {
  const own = slots.filter((slot) => slot.androidUser === user.id && slot.app === app).sort((a, b) => a.index - b.index);
  if (!own.length || (user.apps && !user.apps.includes(app))) return { slot: null, reason: `${APP_NAMES[app]} is not installed for ${androidUserName(user)}.` };
  if (!user.running) return { slot: null, reason: `${androidUserName(user)} is stopped; the service does not start users yet.` };
  if (critical && user.startsWithAndroid !== true) {
    return { slot: null, reason: user.startsWithAndroid === false
      ? `${androidUserName(user)} does not start with Android, so it takes no critical account.`
      : `It is not known whether ${androidUserName(user)} starts with Android, so it takes no critical account.` };
  }
  const used = own.filter(holds).length;
  if (used >= policy.accountsPerApp) {
    return { slot: null, reason: `${APP_NAMES[app]} on ${androidUserName(user)} holds ${used} of the ${policy.accountsPerApp} ${policy.accountsPerApp === 1 ? 'account' : 'accounts'} the policy allows.` };
  }
  // A second account is added to an app that holds a first one: index 2 only beside a registered index 1.
  const slot = own.find((candidate) => candidate.state === 'free'
    && (candidate.index === 1 || own.some((other) => other.key !== candidate.key && other.state === 'registered')));
  if (!slot) return { slot: null, reason: `${APP_NAMES[app]} on ${androidUserName(user)} has no free place.` };
  return { slot, reason: null };
}

/**
 * The slot a new account (or a moving one) goes to, or why there is none. Apps: the wanted one, then the other when
 * the account allows it. Users: the move's own user first, then by kind (owner, work profile, clone profile, running
 * secondary users). Within an app, place 1 before place 2.
 */
export function placeAccount(slots: readonly Slot[], users: readonly PlacementUser[], policy: Pick<PlacementPolicy, 'accountsPerApp'>,
  request: PlacementRequest): PlacementResult {
  const apps: App[] = request.otherApp ? [request.app, request.app === 'business' ? 'whatsapp' : 'business'] : [request.app];
  const ordered = [...users].sort((a, b) => Number(b.id === request.nearUser) - Number(a.id === request.nearUser)
    || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id - b.id);
  const reasons: string[] = [];
  for (const app of apps) {
    for (const user of ordered) {
      const found = appRefusal(slots, user, app, policy, request.critical);
      if (found.slot) return { slot: found.slot, user, usedOtherApp: app !== request.app };
      reasons.push(found.reason);
    }
  }
  const what = request.critical ? 'this critical account' : 'another account';
  const where = apps.map((app) => APP_NAMES[app]).join(' or ');
  return { slot: null, reason: `No ${where} place can take ${what}. ${[...new Set(reasons)].join(' ')}`.trim() };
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
    /** New accounts it can still take under the policy. */
    free: number;
    /** The most the policy lets it hold. */
    limit: number;
    /** Why it takes no new account, when it takes none. */
    refusal?: string | undefined;
  }>;
}

export interface PlacementView {
  appPreference: App;
  accountsPerApp: 1 | 2;
  revision: number;
  updatedAt: string | null;
  /** Accounts with their own placement, by name. */
  accounts: Array<AccountPlacement & { whatsAppAccountId: string; displayName: string }>;
  users: CapacityUserView[];
  /** Where a new account would go now, by the policy's preference, and a critical one. */
  next: { slot: string; app: App; androidUser: number; label: string } | { slot: null; reason: string };
  nextCritical: { slot: string; app: App; androidUser: number; label: string } | { slot: null; reason: string };
}

function nextView(result: PlacementResult): PlacementView['next'] {
  return result.slot
    ? { slot: result.slot.key, app: result.slot.app, androidUser: result.user.id, label: `${APP_NAMES[result.slot.app]} on ${androidUserName(result.user)}` }
    : { slot: null, reason: result.reason };
}

/** The capacity view: per Android user and app, what it holds and can still take, and where the next accounts go. */
export function placementView(slots: readonly Slot[], users: readonly PlacementUser[], policy: StoredPlacementPolicy,
  accountNames: ReadonlyMap<string, string>): PlacementView {
  const appsOf = (user: PlacementUser): App[] => (['whatsapp', 'business'] as const)
    .filter((app) => slots.some((slot) => slot.androidUser === user.id && slot.app === app) || Boolean(user.apps?.includes(app)));
  return {
    appPreference: policy.appPreference,
    accountsPerApp: policy.accountsPerApp,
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
        const used = own.filter(holds).length;
        const refusal = appRefusal(slots, user, app, policy, false);
        const installed = user.apps ? user.apps.includes(app) : own.length ? null : false;
        return {
          app, name: APP_NAMES[app], installed, used,
          free: refusal.slot ? Math.max(0, Math.min(Math.min(policy.accountsPerApp, own.length) - used, own.filter((slot) => slot.state === 'free').length)) : 0,
          limit: Math.min(policy.accountsPerApp, own.length),
          ...(refusal.slot ? {} : { refusal: refusal.reason })
        };
      })
    })),
    next: nextView(placeAccount(slots, users, policy, { app: policy.appPreference, otherApp: false, critical: false })),
    nextCritical: nextView(placeAccount(slots, users, policy, { app: policy.appPreference, otherApp: true, critical: true }))
  };
}

/** What one account asks of placement, from the policy and the account's own entry. */
export function accountRequest(policy: PlacementPolicy, whatsAppAccountId: string | null | undefined, choice?: App): Omit<PlacementRequest, 'nearUser'> {
  const own = whatsAppAccountId ? policy.accounts[whatsAppAccountId] : undefined;
  return { app: choice ?? own?.app ?? policy.appPreference, otherApp: own?.otherApp ?? false, critical: Boolean(own?.critical) };
}

/** The apps an account the device holds can move to now: the other app, when placement finds it a place there. */
export function moveTargets(slots: readonly Slot[], users: readonly PlacementUser[], policy: Pick<PlacementPolicy, 'accountsPerApp'>,
  held: Pick<Slot, 'app' | 'androidUser'>, critical: boolean): App[] {
  const other: App = held.app === 'business' ? 'whatsapp' : 'business';
  return placeAccount(slots, users, policy, { app: other, otherApp: false, critical, nearUser: held.androidUser }).slot ? [other] : [];
}
