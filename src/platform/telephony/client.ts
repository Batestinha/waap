import http from 'node:http';
import { z } from 'zod';
import {
  callSchema,
  carrierListSchema,
  carrierRuleSchema,
  downloadSchema,
  errorSchema,
  eventSchema,
  helloSchema,
  leaseCodeSchema,
  leaseSchema,
  messageSchema,
  profileListSchema,
  profileSchema,
  SUPPORTED_TELEPHONY_PROTOCOLS,
  ussdResultSchema,
  type Call,
  type CarrierRule,
  type CarrierRuleBody,
  type Download,
  type Hello,
  type Lease,
  type LeaseCode,
  type Message,
  type Profile,
  type RuleOverrides,
  type TelephonyEvent
} from '../../../packages/telephony-protocol/src';

/** The sidecar answered with an error (it never echoes numbers, codes or activation codes back). */
export class TelephonyRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'TelephonyRequestError';
  }
}

/** The sidecar did not answer: not installed, restarting, no modem plugged in, or its socket is missing. */
export class TelephonyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelephonyUnavailableError';
  }
}

const MAX_RESPONSE = 512 * 1024;
const deletedSchema = z.object({ deleted: z.literal(true) }).strict();

export interface ProfilePatch {
  number?: string | null | undefined;
  carrier?: string | null | undefined;
  nickname?: string | null | undefined;
  overrides?: RuleOverrides | undefined;
  home?: true | undefined;
  updatedBy: string;
}

export interface DownloadRequest {
  activationCode: string;
  confirmationCode?: string | undefined;
  number?: string | undefined;
  carrier?: string | undefined;
  nickname?: string | undefined;
  updatedBy: string;
}

/**
 * The console's client for the telephony sidecar (ops/telephony): the modem and eSIM card that
 * hold the bots' numbers. Numbers, codes and activation codes go only in request bodies.
 */
export class TelephonyClient {
  constructor(private readonly socketPath: string, private readonly defaultTimeoutMs = 20_000) {}

  /** The configured client, or null when this install has no telephony sidecar. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): TelephonyClient | null {
    const socket = env.WABP_TELEPHONY_SOCKET?.trim();
    return socket ? new TelephonyClient(socket) : null;
  }

  async hello(): Promise<Hello> {
    const hello = await this.request('GET', '/hello', helloSchema, undefined, 10_000);
    if (!hello.protocols.some((protocol) => (SUPPORTED_TELEPHONY_PROTOCOLS as readonly number[]).includes(protocol))) {
      throw new TelephonyUnavailableError(`The telephony sidecar speaks protocol ${hello.protocols.join(', ')}, not ${SUPPORTED_TELEPHONY_PROTOCOLS.join(', ')}.`);
    }
    return hello;
  }

  async profiles(): Promise<Profile[]> {
    return (await this.request('GET', '/profiles', profileListSchema)).profiles;
  }

  patchProfile(id: string, patch: ProfilePatch): Promise<Profile> {
    return this.request('PATCH', `/profiles/${encodeURIComponent(id)}`, profileSchema, patch);
  }

  /** Deletes the profile from the card: cannot be undone. `iccidTail` confirms which one. */
  async deleteProfile(id: string, iccidTail: string, updatedBy: string): Promise<void> {
    await this.request('POST', `/profiles/${encodeURIComponent(id)}/delete`, deletedSchema, { iccidTail, updatedBy }, 300_000);
  }

  /** Sends a USSD code from the profile; switching to it first can take minutes. */
  ussd(id: string, code: string): Promise<z.infer<typeof ussdResultSchema>> {
    return this.request('POST', `/profiles/${encodeURIComponent(id)}/ussd`, ussdResultSchema, { code }, 300_000);
  }

  download(request: DownloadRequest): Promise<Download> {
    return this.request('POST', '/profiles/downloads', downloadSchema, request);
  }

  downloadState(id: string): Promise<Download> {
    return this.request('GET', `/profiles/downloads/${encodeURIComponent(id)}`, downloadSchema);
  }

  async carriers(): Promise<CarrierRule[]> {
    return (await this.request('GET', '/carriers', carrierListSchema)).carriers;
  }

  putCarrier(id: string, rule: CarrierRuleBody, updatedBy: string): Promise<CarrierRule> {
    return this.request('PUT', `/carriers/${encodeURIComponent(id)}`, carrierRuleSchema, { rule, updatedBy });
  }

  async deleteCarrier(id: string): Promise<void> {
    await this.request('DELETE', `/carriers/${encodeURIComponent(id)}`, deletedSchema);
  }

  /** Makes `number` reachable: its profile becomes the active one. Poll `lease` until it is ready. */
  requestLease(number: string, purpose: 'registration' | 'check', ttlMs?: number): Promise<Lease> {
    return this.request('POST', '/leases', leaseSchema, { number, purpose, ...(ttlMs ? { ttlMs } : {}) });
  }

  lease(id: string): Promise<Lease> {
    return this.request('GET', `/leases/${encodeURIComponent(id)}`, leaseSchema);
  }

  /** The WhatsApp code that reached the lease's number; handed out once. */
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

  /** Queues a retention visit of the profile now; `force` runs its qualifying events even when not due. */
  runRetention(id: string, force: boolean): Promise<Profile> {
    return this.request('POST', `/retention/${encodeURIComponent(id)}/run`, profileSchema, { force });
  }

  private request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, body?: unknown, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    // The route's first segment only: never an id, number or query in a message.
    const where = `${method} /${path.split(/[/?]/)[1] ?? ''}`;
    return new Promise<T>((resolve, reject) => {
      const req = http.request({
        socketPath: this.socketPath,
        path,
        method,
        headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs
      }, (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE) {
            req.destroy(new TelephonyUnavailableError('The telephony sidecar sent an oversized response.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new TelephonyUnavailableError(`The telephony sidecar answered ${res.statusCode} without JSON.`));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const error = errorSchema.safeParse(parsed);
            reject(error.success
              ? new TelephonyRequestError(status, error.data.error, error.data.message)
              : new TelephonyRequestError(status, 'unknown', `The telephony sidecar answered ${status}.`));
            return;
          }
          const result = schema.safeParse(parsed);
          if (!result.success) {
            reject(new TelephonyUnavailableError(`The telephony sidecar's answer to ${where} did not match protocol 1.`));
            return;
          }
          resolve(result.data);
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new TelephonyUnavailableError(`The telephony sidecar did not answer ${where} within ${Math.round(timeoutMs / 1000)} s.`)));
      req.on('error', (error) => {
        reject(error instanceof TelephonyUnavailableError ? error : new TelephonyUnavailableError(`The telephony sidecar is not reachable: ${(error as NodeJS.ErrnoException).code ?? error.message}.`));
      });
      req.end(payload);
    });
  }
}
