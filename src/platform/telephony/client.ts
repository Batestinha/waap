import http from 'node:http';
import { z } from 'zod';
import {
  callSchema,
  carrierListSchema,
  errorSchema,
  eventSchema,
  helloSchema,
  leaseCodeSchema,
  leaseSchema,
  messageSchema,
  profileListSchema,
  profileSchema,
  SUPPORTED_TELEPHONY_PROTOCOLS,
  V2_PREFIX,
  type Call,
  type CarrierRule,
  type CodeExpect,
  type Hello,
  type Lease,
  type LeaseCode,
  type Message,
  type Profile,
  type TelephonyEvent
} from '../../../packages/telephony-protocol/src';

/** Columbarium answered with an error (it never echoes numbers or codes back). */
export class TelephonyRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'TelephonyRequestError';
  }
}

/** Columbarium did not answer: not installed, restarting, or its socket is missing. */
export class TelephonyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelephonyUnavailableError';
  }
}

const MAX_RESPONSE = 512 * 1024;

/**
 * WhatsApp's verification SMS, as the console's registration leases describe it to Columbarium, which knows no
 * WhatsApp. WhatsApp and WhatsApp Business send the 6-digit code as "123-456" (and again inside a link), in the
 * phone's language: "<#> Your WhatsApp code: 123-456", "O seu código do WhatsApp: 123-456", "Tu código de WhatsApp
 * Business: 123 456". The SMS must name WhatsApp, so a carrier's balance or a date is never read as a code; the code is
 * split by a dash or a space, or is 6 digits after a word for "code". Columbarium watches WABP's numbers for the same
 * pattern (the `watch` of `wabp` in its consumers file; tests/fixtures/telephony keeps a copy that a test compares).
 */
export const WHATSAPP_CODE: CodeExpect = {
  name: 'WhatsApp',
  pattern: '^(?=[\\s\\S]*whats\\s?app)[\\s\\S]*?(?<!\\d)(?<code>\\d{3}[-\\u2010\\u2011\\u2013\\u00a0 ]\\d{3}|(?<=(?:code|c[oó]digo|codice|kod|verification)\\D{0,24})\\d{6})(?!\\d)'
};

/** What an owner may change on its own numbers; the rest is Columbarium's admin's. */
export interface OwnProfilePatch {
  label?: string | null | undefined;
  note?: string | null | undefined;
  collectEveryHours?: number | null | undefined;
  updatedBy: string;
}

export interface LeaseRequest {
  number: string;
  /** A label for Columbarium's journal and queue, such as "WhatsApp registration". */
  purpose: string;
  /** The code the lease waits for; without it, the lease only makes the number reachable. */
  expect?: CodeExpect | undefined;
  ttlMs?: number | undefined;
}

/**
 * The console's client for Columbarium, the telephony platform that holds the bots' numbers (Batestinha/columbarium).
 * The console is an ordinary consumer there: it sees and uses only the numbers Columbarium's admin gave it (owner
 * `wabp`), and changes only their label, note and collection. Numbers and codes go only in request bodies.
 */
export class TelephonyClient {
  constructor(private readonly socketPath: string, private readonly defaultTimeoutMs = 20_000) {}

  /** The configured client, or null when this install has no Columbarium. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): TelephonyClient | null {
    const socket = env.WABP_TELEPHONY_SOCKET?.trim();
    return socket ? new TelephonyClient(socket) : null;
  }

  async hello(): Promise<Hello> {
    const hello = await this.request('GET', '/hello', helloSchema, undefined, 10_000);
    if (!hello.protocols.some((protocol) => (SUPPORTED_TELEPHONY_PROTOCOLS as readonly number[]).includes(protocol))) {
      throw new TelephonyUnavailableError(`Columbarium speaks protocol ${hello.protocols.join(', ')}, not ${SUPPORTED_TELEPHONY_PROTOCOLS.join(', ')}.`);
    }
    return hello;
  }

  async profiles(): Promise<Profile[]> {
    return (await this.request('GET', '/profiles', profileListSchema)).profiles;
  }

  patchProfile(id: string, patch: OwnProfilePatch): Promise<Profile> {
    return this.request('PATCH', `/profiles/${encodeURIComponent(id)}`, profileSchema, patch);
  }

  /** Reports that the number, which is in a phone, was used there: that counts as its carrier activity. */
  reportActivity(id: string, updatedBy: string): Promise<Profile> {
    return this.request('POST', `/profiles/${encodeURIComponent(id)}/lifecycle`, profileSchema, { action: 'activity', updatedBy });
  }

  /** Carrier rules, to name each number's; only Columbarium's admin changes them. */
  async carriers(): Promise<CarrierRule[]> {
    return (await this.request('GET', '/carriers', carrierListSchema)).carriers;
  }

  /** Makes `number` reachable (its profile becomes the active one), and with `expect` waits for that code. Poll `lease` until it is ready. */
  requestLease(request: LeaseRequest): Promise<Lease> {
    const { number, purpose, expect, ttlMs } = request;
    return this.request('POST', '/leases', leaseSchema, { number, purpose, ...(expect ? { expect } : {}), ...(ttlMs ? { ttlMs } : {}) });
  }

  lease(id: string): Promise<Lease> {
    return this.request('GET', `/leases/${encodeURIComponent(id)}`, leaseSchema);
  }

  /** The code that reached the lease's number; handed out once. */
  leaseCode(id: string): Promise<LeaseCode> {
    return this.request('GET', `/leases/${encodeURIComponent(id)}/code`, leaseCodeSchema);
  }

  releaseLease(id: string): Promise<Lease> {
    return this.request('DELETE', `/leases/${encodeURIComponent(id)}`, leaseSchema);
  }

  async messages(profileId?: string, limit = 50): Promise<Message[]> {
    const query = new URLSearchParams({ limit: String(limit), ...(profileId ? { profileId } : {}) });
    return (await this.request('GET', `/messages?${query}`, z.object({ messages: z.array(messageSchema) }).strict())).messages;
  }

  async calls(profileId?: string, limit = 50): Promise<Call[]> {
    const query = new URLSearchParams({ limit: String(limit), ...(profileId ? { profileId } : {}) });
    return (await this.request('GET', `/calls?${query}`, z.object({ calls: z.array(callSchema) }).strict())).calls;
  }

  async events(since: number, limit = 200): Promise<TelephonyEvent[]> {
    return (await this.request('GET', `/events?since=${since}&limit=${limit}`, z.object({ events: z.array(eventSchema) }).strict())).events;
  }

  private request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, body?: unknown, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    // The route's first segment only: never an id, number or query in a message.
    const where = `${method} /${path.split(/[/?]/)[1] ?? ''}`;
    return new Promise<T>((resolve, reject) => {
      const req = http.request({
        socketPath: this.socketPath,
        path: `${V2_PREFIX}${path}`,
        method,
        headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs
      }, (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE) {
            req.destroy(new TelephonyUnavailableError('Columbarium sent an oversized response.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new TelephonyUnavailableError(`Columbarium answered ${res.statusCode} without JSON.`));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const error = errorSchema.safeParse(parsed);
            reject(error.success
              ? new TelephonyRequestError(status, error.data.error, error.data.message)
              : new TelephonyRequestError(status, 'unknown', `Columbarium answered ${status}.`));
            return;
          }
          const result = schema.safeParse(parsed);
          if (!result.success) {
            reject(new TelephonyUnavailableError(`Columbarium's answer to ${where} did not match protocol 2.`));
            return;
          }
          resolve(result.data);
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new TelephonyUnavailableError(`Columbarium did not answer ${where} within ${Math.round(timeoutMs / 1000)} s.`)));
      req.on('error', (error) => {
        reject(error instanceof TelephonyUnavailableError ? error : new TelephonyUnavailableError(`Columbarium is not reachable: ${(error as NodeJS.ErrnoException).code ?? error.message}.`));
      });
      req.end(payload);
    });
  }
}
