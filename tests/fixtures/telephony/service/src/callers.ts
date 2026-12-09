import { request } from 'node:http';
import { z } from 'zod';
import { callerNameSchema, V2_PREFIX } from '../../protocol/src';

/**
 * The callers a bank may ask to text its numbers: other instances of this service, each on its own modem with an
 * ordinary SIM whose carrier charges for the SMS (README, "A caller"). This service is a consumer of each, as an
 * admin, over protocol 2: the caller's profiles give the number it sends from, its outbox sends.
 *
 * COLUMBARIUM_CALLERS lists them, comma-separated, in the order they are tried: `name=socketPath`.
 */
export interface CallerEndpoint {
  name: string;
  socket: string;
}

export function parseCallers(spec: string | undefined): CallerEndpoint[] {
  const callers = (spec ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const at = entry.indexOf('=');
    const name = entry.slice(0, at).trim();
    const socket = entry.slice(at + 1).trim();
    if (at < 1 || !callerNameSchema.safeParse(name).success || !socket.startsWith('/')) {
      throw new Error(`COLUMBARIUM_CALLERS: "${entry}" is not name=/absolute/socket/path (a name of lower-case letters, digits and dashes).`);
    }
    return { name, socket };
  });
  if (new Set(callers.map((c) => c.name)).size !== callers.length) throw new Error('COLUMBARIUM_CALLERS names a caller twice.');
  return callers;
}

/** Two ways of writing one number match: digits only, and a national form matches its international one. */
export function sameNumber(a: string, b: string): boolean {
  const x = a.replace(/\D/g, '');
  const y = b.replace(/\D/g, '');
  if (x.length < 7 || y.length < 7) return false;
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= 8 && long.endsWith(short);
}

export class CallerError extends Error {
  constructor(readonly status: number | null, message: string) {
    super(message);
    this.name = 'CallerError';
  }
}

// Read leniently: a caller may run a newer release than this bank.
const profilesSchema = z.object({
  profiles: z.array(z.object({ id: z.string(), number: z.string().nullable(), enabled: z.boolean() }).passthrough())
}).passthrough();
const outboxSchema = z.object({
  id: z.string(),
  state: z.enum(['queued', 'sending', 'sent', 'failed']),
  error: z.string().nullable()
}).passthrough();
const errorSchema = z.object({ error: z.string().optional(), message: z.string().optional() }).passthrough();

export class CallerClient {
  constructor(readonly endpoint: CallerEndpoint, private readonly timeoutMs = 10_000) {}

  get name(): string {
    return this.endpoint.name;
  }

  /** The line it sends from: its enabled profile with a number (an ordinary SIM has one profile). */
  async line(): Promise<{ profileId: string; number: string } | null> {
    const { profiles } = profilesSchema.parse(await this.call('GET', '/profiles', undefined, 200));
    const profile = profiles.find((p) => p.enabled && p.number) ?? profiles.find((p) => p.number);
    return profile?.number ? { profileId: profile.id, number: profile.number } : null;
  }

  /** Queues one SMS; resolves with the outbox id. */
  async send(profileId: string, to: string, text: string): Promise<string> {
    return outboxSchema.parse(await this.call('POST', '/outbox', { profileId, to, text }, 202)).id;
  }

  async state(id: string): Promise<{ state: 'queued' | 'sending' | 'sent' | 'failed'; error: string | null }> {
    const outbox = outboxSchema.parse(await this.call('GET', `/outbox/${encodeURIComponent(id)}`, undefined, 200));
    return { state: outbox.state, error: outbox.error };
  }

  private call(method: string, path: string, body: unknown, expected: number): Promise<unknown> {
    const text = body === undefined ? '' : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.endpoint.socket,
        method,
        path: `${V2_PREFIX}${path}`,
        timeout: this.timeoutMs,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
          } catch {
            return reject(new CallerError(res.statusCode ?? null, `caller ${this.name} answered ${res.statusCode} with no JSON`));
          }
          if (res.statusCode === expected) return resolve(parsed);
          const error = errorSchema.safeParse(parsed);
          const reason = error.success ? (error.data.error ?? error.data.message ?? 'error') : 'error';
          reject(new CallerError(res.statusCode ?? null, `caller ${this.name} answered ${res.statusCode} (${reason})`));
        });
      });
      req.on('timeout', () => req.destroy(new CallerError(null, `caller ${this.name} did not answer in time`)));
      req.on('error', (error) => reject(error instanceof CallerError ? error : new CallerError(null, `caller ${this.name} is unreachable (${(error as NodeJS.ErrnoException).code ?? error.message})`)));
      req.end(text);
    });
  }
}
