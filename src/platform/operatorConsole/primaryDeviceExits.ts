import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AuditLogger } from '../audit/auditLog';
import type { IdentityChannel, IdentityStatus } from './primaryDeviceIdentities';

/**
 * Exits for identities of their own (silver-rabbit-net on the host), managed from the console for any provider:
 * an exit is a WireGuard connection, from a provider's wg-quick config or your own server's. No provider is named
 * here. The console asks through exit-requests/ in the identity channel's folder, and silver-rabbit-net takes each
 * request once and reports its result, and every exit, in identity-status.json.
 *
 * - add: a config, sealed here to the host's own key before it is written to the shared folder (X25519,
 *   HKDF-SHA256, AES-256-GCM, bound to the request), so the device sidecar, which shares that folder, never reads a
 *   private key. A config without PrivateKey takes the key the host made for that name (key).
 * - key: the host makes a key for an exit name and reports its public key, to register with a provider that takes
 *   your own key: then no private key passes through the console at all.
 * - remove: refused by the host while an identity has the exit, or it is assigned.
 * - settings: what an identity does when every exit is taken, and exits assigned to apps. `direct` and `system` stay
 *   the host's.
 *
 * A config's text is never logged, audited, stored or sent back.
 */
export const EXIT_REQUESTS_DIR = 'exit-requests';
export const SEAL_ALG = 'x25519-hkdf-sha256-aes256gcm';
const SEAL_INFO = Buffer.from('silver-rabbit exit v1');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
const MAX_CONFIG = 16 * 1024;
/** silver-rabbit-net takes requests every 15 s. */
const RESULT_WAIT_MS = 45_000;

export const exitNameSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  'An exit\'s name is letters, digits, ".", "_" and "-", 64 at most, starting with a letter or digit.');
const identityKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*@[0-9]{1,6}$/);

export const addExitSchema = z.object({
  name: exitNameSchema,
  config: z.string().min(1).max(MAX_CONFIG, `A config is ${MAX_CONFIG / 1024} KiB at most.`)
}).strict();
export const exitKeySchema = z.object({ name: exitNameSchema }).strict();
export const exitSettingsSchema = z.object({
  whenFull: z.enum(['refuse', 'share']),
  assign: z.record(identityKeySchema, exitNameSchema).refine((value) => Object.keys(value).length <= 200)
}).strict();

export interface SealedConfig {
  alg: typeof SEAL_ALG;
  epk: string;
  nonce: string;
  ct: string;
}

/** Seals a config to the host's key (base64 X25519), for one request: only the host opens it, for that request. */
export function sealExitConfig(text: string, hostKey: string, aad: string): SealedConfig {
  const host = Buffer.from(hostKey, 'base64');
  if (host.length !== 32) throw new Error('The host\'s sealing key is not an X25519 key.');
  const hostPublic = createPublicKey({ key: Buffer.concat([SPKI_X25519, host]), format: 'der', type: 'spki' });
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const epk = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32);
  const shared = diffieHellman({ privateKey, publicKey: hostPublic });
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.concat([epk, host]), SEAL_INFO, 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { alg: SEAL_ALG, epk: epk.toString('base64'), nonce: nonce.toString('base64'), ct: ct.toString('base64') };
}

export interface ExitView {
  name: string;
  up: boolean;
  handshakeAt: string | null;
  identities: string[];
  assigned: string[];
  system: boolean;
  problem: string | null;
}

export interface ExitsView {
  /** The host reports exits (a silver-rabbit-net that manages them, within two minutes). */
  reported: boolean;
  /** The host can open sealed configs. */
  canSeal: boolean;
  whenFull: 'refuse' | 'share' | null;
  /** Android's own traffic: "block", "host", or an exit's name; set on the host. */
  system: string | null;
  /** Identities on the host's address (no exit); set on the host. */
  direct: string[];
  assign: Record<string, string>;
  exits: ExitView[];
  /** Keys the host made that no exit uses yet: register them with the provider. */
  keys: Array<{ name: string; publicKey: string }>;
  /** The apps an exit can be assigned to: every identity the host knows but the direct ones. */
  apps: string[];
  recent: Array<{ id: string; ok: boolean; message: string; at: string }>;
}

export function exitsView(status: IdentityStatus | null): ExitsView {
  const settings = status?.settings;
  return {
    reported: Boolean(status?.exitList),
    canSeal: Boolean(status?.sealKey),
    whenFull: settings?.whenFull ?? null,
    system: settings?.system ?? null,
    direct: settings?.direct ?? [],
    assign: settings?.assign ?? {},
    exits: (status?.exitList ?? []).map((exit) => ({ ...exit, handshakeAt: exit.handshakeAt ? new Date(exit.handshakeAt * 1000).toISOString() : null })),
    keys: Object.entries(status?.keys ?? {}).map(([name, publicKey]) => ({ name, publicKey })).sort((a, b) => a.name.localeCompare(b.name)),
    // Every app with an identity, and every app assigned one already (so a save keeps each assignment).
    apps: [...new Set([...Object.keys(status?.identities ?? {}), ...Object.keys(settings?.assign ?? {})])]
      .filter((key) => !(settings?.direct ?? []).includes(key)).sort(),
    recent: Object.entries(status?.requests ?? {}).map(([id, result]) => ({ id, ...result }))
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, 5)
  };
}

export class ExitRequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export interface ExitResult {
  ok: boolean;
  /** The host's answer; null when it has not answered yet (the request stays, and it takes it at its next pass). */
  message: string | null;
  exits: ExitsView;
}

export interface PrimaryDeviceExitsDeps {
  channel: Pick<IdentityChannel, 'dir' | 'status'>;
  audit?: AuditLogger | undefined;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
}

export class PrimaryDeviceExits {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: PrimaryDeviceExitsDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async view(): Promise<ExitsView> {
    return exitsView(await this.deps.channel.status());
  }

  /** Adds an exit from a provider's config: sealed to the host's key here, opened only by the host. */
  async add(raw: unknown): Promise<ExitResult> {
    const parsed = addExitSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new ExitRequestError(400, parsed.error.issues[0]?.message ?? 'Give the exit a name and its WireGuard config.');
    const { name, config } = parsed.data;
    const status = await this.reported();
    if (!status.sealKey) throw new ExitRequestError(503, 'The host cannot open sealed configs (python3-cryptography), so no config is sent.');
    const hostKey = !/^[ \t]*PrivateKey[ \t]*=/im.test(config);
    const id = this.requestId();
    const result = await this.submit(id, { op: 'add', name, sealed: sealExitConfig(config, status.sealKey, `${id}:${name}`) });
    await this.audit('operator_console.primary_device.exit_added', { name, hostKey, ok: result.ok });
    return result;
  }

  /** The host makes a key for an exit name and reports its public key, to register with the provider. */
  async key(raw: unknown): Promise<ExitResult> {
    const parsed = exitKeySchema.safeParse(raw ?? {});
    if (!parsed.success) throw new ExitRequestError(400, parsed.error.issues[0]?.message ?? 'Give the exit a name.');
    await this.reported();
    const result = await this.submit(this.requestId(), { op: 'key', name: parsed.data.name });
    await this.audit('operator_console.primary_device.exit_key_made', { name: parsed.data.name, ok: result.ok });
    return result;
  }

  async remove(name: string): Promise<ExitResult> {
    const parsed = exitNameSchema.safeParse(name);
    if (!parsed.success) throw new ExitRequestError(400, parsed.error.issues[0]?.message ?? 'No such exit.');
    await this.reported();
    const result = await this.submit(this.requestId(), { op: 'remove', name: parsed.data });
    await this.audit('operator_console.primary_device.exit_removed', { name: parsed.data, ok: result.ok });
    return result;
  }

  async settings(raw: unknown): Promise<ExitResult> {
    const parsed = exitSettingsSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new ExitRequestError(400, 'Choose what an identity does when every exit is taken, and assign exits to apps by name.');
    const status = await this.reported();
    const direct = parsed.data.assign && Object.keys(parsed.data.assign).filter((key) => status.settings?.direct.includes(key));
    if (direct.length) throw new ExitRequestError(400, `${direct.join(', ')} keeps the host's address (set on the host), so it takes no exit.`);
    const result = await this.submit(this.requestId(), { op: 'settings', settings: { when_full: parsed.data.whenFull, assign: parsed.data.assign } });
    await this.audit('operator_console.primary_device.exit_settings_changed', { whenFull: parsed.data.whenFull, assign: parsed.data.assign, ok: result.ok });
    return result;
  }

  private async reported(): Promise<IdentityStatus> {
    const status = await this.deps.channel.status();
    if (!status?.exitList) {
      throw new ExitRequestError(503, 'The host does not report exits (silver-rabbit-net with the console\'s folder, in the last two minutes), so nothing is asked.');
    }
    return status;
  }

  /** Sorts by time on the host, and names the request in its result. */
  private requestId(): string {
    return `${String(this.now()).padStart(13, '0')}-${randomBytes(9).toString('base64url')}`;
  }

  private async submit(id: string, body: Record<string, unknown>): Promise<ExitResult> {
    const folder = path.join(this.deps.channel.dir, EXIT_REQUESTS_DIR);
    await fs.mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    const info = await fs.lstat(folder);
    if (!info.isDirectory()) throw new ExitRequestError(500, `${EXIT_REQUESTS_DIR} in the device's folder is not a folder.`);
    const temporary = path.join(folder, `.${id}.part`);
    try {
      await fs.writeFile(temporary, JSON.stringify({ format: 1, id, ...body }), { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, path.join(folder, `${id}.json`));
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw new ExitRequestError(500, `The request could not be written (${error instanceof Error ? error.message : String(error)}).`);
    }
    const deadline = this.now() + (this.deps.waitMs ?? RESULT_WAIT_MS);
    for (;;) {
      const status = await this.deps.channel.status();
      const result = status?.requests?.[id];
      if (result) {
        this.deps.log(`[primary-device] exit request ${String(body.op)}${body.name ? ` ${String(body.name)}` : ''}: ${result.ok ? 'done' : 'refused'}: ${result.message}`);
        return { ok: result.ok, message: result.message, exits: exitsView(status) };
      }
      if (this.now() >= deadline) return { ok: false, message: null, exits: exitsView(status) };
      await this.sleep(2_000);
    }
  }

  private async audit(action: string, metadata: Record<string, unknown>): Promise<void> {
    await this.deps.audit?.record({ action, targetJson: { setting: 'primaryDevice.exits' }, metadataJson: metadata }).catch(() => undefined);
  }
}
