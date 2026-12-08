import { createHash, randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { App, Slot } from '../../../packages/primary-device-protocol/src';

/**
 * Separate identities on the primary device (opt-in). An identity is what an app shows of itself: the device model
 * Silver Rabbit gives the app on its Android user, and its own exit (a WireGuard address) from silver-rabbit-net on
 * the host. Accounts in one app share its identity; apps without one show the plain device from the host's address.
 *
 * - `never` (the default): new accounts get no identity of their own;
 * - `until-full`: an account gets an app with an identity of its own while the pools allow (an app with no account,
 *   and a free exit), and goes without one after that;
 * - `always`: every new account gets an app with an identity of its own, or none is connected.
 *
 * The console decides for apps that hold no account; an app that holds one (registered, registering, logged out)
 * keeps the identity it has. The console writes its decisions to `identity-policy.json` beside the primary-device
 * socket, a volume only the console and the sidecar mount; silver-rabbit-net (root, on the host) applies them and
 * reports what exists in `identity-status.json`.
 */
export const separateIdentitiesSchema = z.enum(['never', 'until-full', 'always']);
export type SeparateIdentities = z.infer<typeof separateIdentitiesSchema>;

export const IDENTITY_POLICY_FILE = 'identity-policy.json';
export const IDENTITY_STATUS_FILE = 'identity-status.json';
/** A report older than this is not trusted: silver-rabbit-net writes one every pass (15 s). */
export const IDENTITY_STATUS_MAX_AGE_MS = 2 * 60_000;
const MAX_STATUS_BYTES = 256 * 1024;

export const IDENTITY_PACKAGES: Record<App, string> = { whatsapp: 'com.whatsapp', business: 'com.whatsapp.w4b' };

/** `com.whatsapp@10`: an app on one Android user, as Silver Rabbit names it. */
export function identityKey(app: App, androidUser: number): string {
  return `${IDENTITY_PACKAGES[app]}@${androidUser}`;
}

const statusIdentitySchema = z.object({
  /** In Silver Rabbit's apps: it has, or gets at its next start, a device (and an exit, with exits on) of its own. */
  inScope: z.boolean(),
  /** It has its device now. */
  device: z.boolean(),
  /** Its exit, by name; null: none (yet, or direct). */
  exit: z.string().max(64).nullable(),
  /** It keeps the host's address (an account from before exits). */
  direct: z.boolean(),
  /** The host keeps it as it is, whatever the console asks (direct identities). */
  pinned: z.boolean(),
  /** The last fresh-identity request applied to it. */
  fresh: z.string().max(80).nullable().optional()
});

export const identityStatusSchema = z.object({
  format: z.literal(1),
  at: z.string().datetime(),
  /** The request (identity-policy.json) applied last; null: none read yet. */
  applied: z.string().max(80).nullable(),
  exits: z.object({
    on: z.boolean(),
    /** Exits up for identities. */
    up: z.number().int().min(0),
    /** Exits up that no identity has and none is assigned to. */
    free: z.number().int().min(0),
    whenFull: z.enum(['refuse', 'share'])
  }),
  identities: z.record(z.string().max(160), statusIdentitySchema),
  problem: z.string().max(1000).nullable(),
  /** Exits as the console manages them (primaryDeviceExits.ts); absent from a host before that. */
  exitList: z.array(z.object({
    name: z.string().max(64),
    up: z.boolean(),
    /** The last handshake, seconds since the epoch to the minute; null: none, or not up. */
    handshakeAt: z.number().int().nullable(),
    identities: z.array(z.string().max(160)).max(500),
    assigned: z.array(z.string().max(160)).max(500),
    system: z.boolean(),
    problem: z.string().max(1000).nullable()
  })).max(300).optional(),
  /** The host's key for sealed configs (X25519, base64); null: the host cannot open them. */
  sealKey: z.string().max(64).nullable().optional(),
  /** Public keys of the keys the host made for exit names that no exit uses yet. */
  keys: z.record(z.string().max(64), z.string().max(64)).optional(),
  /** The results of the console's exit requests, by request id. */
  requests: z.record(z.string().max(80), z.object({ ok: z.boolean(), message: z.string().max(1000), at: z.string().max(40) })).optional(),
  settings: z.object({
    whenFull: z.enum(['refuse', 'share']),
    system: z.string().max(64),
    direct: z.array(z.string().max(160)).max(500),
    assign: z.record(z.string().max(160), z.string().max(64))
  }).optional()
});
export type IdentityStatus = z.infer<typeof identityStatusSchema>;

export type IdentityChoiceKind = 'own' | 'none';
export interface IdentityChoice {
  identity: IdentityChoiceKind;
  /** Set once to have the app's identity made anew (a device and an exit no account used) before an account comes. */
  fresh?: string | undefined;
}

/** What the console asks of the host: identity-policy.json. */
export interface IdentityRequest {
  format: 1;
  /** Names this content: the host echoes it as `applied` once it is in place. */
  request: string;
  writtenAt: string;
  mode: SeparateIdentities;
  apps: Record<string, IdentityChoice>;
}

/** One app (a WhatsApp on one Android user) as placement sees its identity. */
export interface AppIdentity {
  key: string;
  androidUser: number;
  app: App;
  /** It holds an account (any place, any state but free): its identity stays as it is. */
  held: boolean;
  /** For an app without an account: what it gets. null: it keeps what it has (held). */
  choice: IdentityChoiceKind | null;
  /** With choice `own`: an exit is there for it (it has one, a free exit is kept for it, or there are no exits). */
  ready: boolean;
  /** Why it is not ready. */
  why?: string | undefined;
  /** What the host reports, when it does. */
  reported: z.infer<typeof statusIdentitySchema> | null;
}

export type IdentityPlan = ReadonlyMap<string, AppIdentity>;

/** The order placement tries apps in (placementOrder): its apps, each on the Android users by kind. */
export interface IdentityOrder {
  apps: readonly App[];
  users: readonly number[];
}

/**
 * The identity of every app on the device under `mode`: apps that hold an account keep theirs; the others get one of
 * their own or none. With `until-full` the free exits go to apps without an account in `order` (placement's: its
 * apps, each on the users by kind), and an app that gets none goes without; with `always` such an app is not ready
 * and takes no account. Without a report from the host (`status` null) its pools are unknown: `until-full` assumes
 * they allow, `always` takes no account.
 */
export function identityPlan(slots: readonly Slot[], order: IdentityOrder, mode: SeparateIdentities, status: IdentityStatus | null): IdentityPlan {
  const apps = new Map<string, AppIdentity>();
  const rank = (list: readonly (number | App)[], value: number | App, fallback: number) => {
    const at = list.indexOf(value);
    return at < 0 ? list.length + fallback : at;
  };
  const keys = [...new Map(slots.map((slot) => [identityKey(slot.app, slot.androidUser), slot])).values()]
    .sort((a, b) => rank(order.apps, a.app, a.app === 'whatsapp' ? 0 : 1) - rank(order.apps, b.app, b.app === 'whatsapp' ? 0 : 1)
      || rank(order.users, a.androidUser, a.androidUser) - rank(order.users, b.androidUser, b.androidUser));
  let budget = status?.exits.on ? status.exits.free : Number.POSITIVE_INFINITY;
  for (const first of keys) {
    const key = identityKey(first.app, first.androidUser);
    const own = slots.filter((slot) => slot.androidUser === first.androidUser && slot.app === first.app);
    const held = own.some((slot) => slot.state !== 'free' || slot.number !== null);
    const reported = status?.identities[key] ?? null;
    let choice: IdentityChoiceKind | null = null;
    let ready = true;
    let why: string | undefined;
    if (!held) {
      const hasExit = Boolean(reported?.exit) || Boolean(reported?.direct && reported.device);
      if (mode === 'never') {
        choice = 'none';
      } else if (!status) {
        choice = 'own';
        ready = mode === 'until-full';
        if (!ready) why = 'the host does not report identities, so one of its own cannot be promised';
      } else if (hasExit || budget > 0) {
        choice = 'own';
        if (!hasExit) budget -= 1;
      } else if (mode === 'until-full') {
        choice = 'none';
      } else {
        choice = 'own';
        ready = false;
        why = 'every exit has an identity';
      }
    }
    apps.set(key, { key, androidUser: first.androidUser, app: first.app, held, choice, ready, ...(why ? { why } : {}), reported });
  }
  return apps;
}

/** What the host must apply for this plan: every app without an account. */
export function identityChoices(plan: IdentityPlan, fresh: ReadonlyMap<string, string> = new Map()): Record<string, IdentityChoice> {
  const apps: Record<string, IdentityChoice> = {};
  for (const entry of [...plan.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (!entry.choice) continue;
    const token = entry.choice === 'own' ? fresh.get(entry.key) : undefined;
    apps[entry.key] = { identity: entry.choice, ...(token ? { fresh: token } : {}) };
  }
  return apps;
}

function digest(mode: SeparateIdentities, apps: Record<string, IdentityChoice>): string {
  return createHash('sha256').update(JSON.stringify({ mode, apps })).digest('hex').slice(0, 24);
}

export class IdentityChannelError extends Error {}

/**
 * The files beside the primary-device socket. Writes are atomic (a new file renamed over the old one) and reads take
 * regular files only, so neither side follows a link the other left there.
 */
export class IdentityChannel {
  /** Fresh-identity requests not yet applied, by app: written with every request until the host reports them. */
  private readonly fresh = new Map<string, string>();
  private written: string | null = null;

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {}

  /** The channel beside the primary-device socket, or the directory WABP_PRIMARY_DEVICE_IDENTITY_DIR names. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, now?: () => number): IdentityChannel | null {
    const dir = env.WABP_PRIMARY_DEVICE_IDENTITY_DIR?.trim() || (env.WABP_PRIMARY_DEVICE_SOCKET?.trim() ? path.dirname(env.WABP_PRIMARY_DEVICE_SOCKET.trim()) : '');
    return dir && path.isAbsolute(dir) ? new IdentityChannel(dir, now) : null;
  }

  /** The host's report, or null when there is none, it does not read, or it is older than two minutes. */
  async status(): Promise<IdentityStatus | null> {
    const file = path.join(this.dir, IDENTITY_STATUS_FILE);
    let text: string;
    try {
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_STATUS_BYTES) return null;
        text = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
    let parsed: z.SafeParseReturnType<unknown, IdentityStatus>;
    try {
      parsed = identityStatusSchema.safeParse(JSON.parse(text));
    } catch {
      return null;
    }
    if (!parsed.success) return null;
    const age = this.now() - Date.parse(parsed.data.at);
    if (!(age <= IDENTITY_STATUS_MAX_AGE_MS)) return null;
    for (const [key, token] of [...this.fresh]) {
      if (parsed.data.identities[key]?.fresh === token) this.fresh.delete(key);
    }
    return parsed.data;
  }

  /** Asks for a new identity for the app (a device and an exit no account used) before an account comes to it. */
  freshFor(key: string): string {
    const token = randomBytes(9).toString('base64url');
    this.fresh.set(key, token);
    return token;
  }

  pendingFresh(): ReadonlyMap<string, string> {
    return this.fresh;
  }

  /** Writes the request when it changed; returns its name. */
  async request(mode: SeparateIdentities, plan: IdentityPlan): Promise<string> {
    // A fresh identity is for an app without an account: once one comes (or the app gets none), it is moot.
    for (const key of [...this.fresh.keys()]) {
      if (plan.get(key)?.choice !== 'own') this.fresh.delete(key);
    }
    const apps = identityChoices(plan, this.fresh);
    const name = digest(mode, apps);
    if (this.written === name) return name;
    const body: IdentityRequest = { format: 1, request: name, writtenAt: new Date(this.now()).toISOString(), mode, apps };
    const temporary = path.join(this.dir, `.${IDENTITY_POLICY_FILE}.${randomBytes(6).toString('hex')}`);
    try {
      await fs.writeFile(temporary, `${JSON.stringify(body, null, 1)}\n`, { flag: 'wx', mode: 0o644 });
      await fs.rename(temporary, path.join(this.dir, IDENTITY_POLICY_FILE));
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw new IdentityChannelError(`The identity request could not be written (${error instanceof Error ? error.message : String(error)}).`);
    }
    this.written = name;
    return name;
  }

  /** Waits until the host reports the request applied and `check` holds; null when it does not within `timeoutMs`. */
  async applied(name: string, check: (status: IdentityStatus) => boolean, timeoutMs: number, sleep: (ms: number) => Promise<void>): Promise<IdentityStatus | null> {
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const status = await this.status();
      if (status?.applied === name && check(status)) return status;
      if (this.now() >= deadline) return null;
      await sleep(2_000);
    }
  }
}
