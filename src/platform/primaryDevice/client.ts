import http from 'node:http';
import type { z } from 'zod';
import {
  errorSchema,
  helloSchema,
  inventorySchema,
  linkCodeResultSchema,
  linkedDevicesSchema,
  registrationSchema,
  SUPPORTED_PRIMARY_DEVICE_PROTOCOLS,
  type App,
  type Hello,
  type Inventory,
  type LinkCodeResult,
  type LinkedDevices,
  type Registration
} from '../../../packages/primary-device-protocol/src';

/** The sidecar answered with an error (it never echoes numbers or codes back). */
export class PrimaryDeviceRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'PrimaryDeviceRequestError';
  }
}

/** The sidecar did not answer: not installed, restarting, or its socket is missing. */
export class PrimaryDeviceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrimaryDeviceUnavailableError';
  }
}

const MAX_RESPONSE = 256 * 1024;

/** The longest a link-code request may take: the device's journey, WhatsApp's login of the new device, its name. */
export const LINK_CODE_TIMEOUT_MS = 210_000;

/**
 * The console's client for the primary-device sidecar (ops/primary-device). Numbers, codes and
 * PINs go only in request bodies. Device steps take tens of seconds (WhatsApp animates between
 * screens), so the deadlines are long; the sidecar runs one step at a time.
 */
export class PrimaryDeviceClient {
  constructor(private readonly socketPath: string, private readonly defaultTimeoutMs = 150_000) {}

  /** The configured client, or null when this install has no primary device. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): PrimaryDeviceClient | null {
    const socket = env.WABP_PRIMARY_DEVICE_SOCKET?.trim();
    return socket ? new PrimaryDeviceClient(socket) : null;
  }

  async hello(): Promise<Hello> {
    const hello = await this.request('GET', '/hello', helloSchema, undefined, 20_000);
    if (!hello.protocols.some((protocol) => (SUPPORTED_PRIMARY_DEVICE_PROTOCOLS as readonly number[]).includes(protocol))) {
      throw new PrimaryDeviceUnavailableError(`The primary-device sidecar speaks protocol ${hello.protocols.join(', ')}, not ${SUPPORTED_PRIMARY_DEVICE_PROTOCOLS.join(', ')}.`);
    }
    return hello;
  }

  inventory(): Promise<Inventory> {
    return this.request('GET', '/inventory', inventorySchema, undefined, 10_000);
  }

  verifyInventory(): Promise<Inventory> {
    return this.request('POST', '/inventory/verify', inventorySchema, {}, 300_000);
  }

  /**
   * Types a provider's pairing code into the account of `number` on the primary device.
   * The device switches to the account, types the code and waits while WhatsApp logs the new device in (up to 90 s;
   * WhatsApp Business also asks for its name, 12-06): longer than the default wait. Below the workspace link's
   * wait for this report (LINK_DEVICE_REPORT_MS).
   */
  linkCode(number: string, code: string): Promise<LinkCodeResult> {
    return this.request('POST', '/link-code', linkCodeResultSchema, { number, code }, LINK_CODE_TIMEOUT_MS);
  }

  linkedDevices(number: string): Promise<LinkedDevices> {
    return this.request('POST', '/linked-devices', linkedDevicesSchema, { number });
  }

  /**
   * `app` moves a number the device holds in the other app (or prefers that app for a new one).
   * Send it only to a sidecar whose inventory has slots of that app: older ones refuse the field.
   */
  register(number: string, displayName: string, slot?: string, app?: App): Promise<Registration> {
    return this.request('POST', '/registrations', registrationSchema, { number, displayName, ...(slot ? { slot } : {}), ...(app ? { app } : {}) }, 20_000);
  }

  registration(id: string): Promise<Registration> {
    return this.request('GET', `/registrations/${encodeURIComponent(id)}`, registrationSchema, undefined, 10_000);
  }

  submitCode(id: string, code: string): Promise<Registration> {
    return this.request('POST', `/registrations/${encodeURIComponent(id)}/code`, registrationSchema, { code }, 300_000);
  }

  submitPin(id: string, pin: string): Promise<Registration> {
    return this.request('POST', `/registrations/${encodeURIComponent(id)}/pin`, registrationSchema, { pin }, 300_000);
  }

  cancelRegistration(id: string): Promise<Registration> {
    return this.request('POST', `/registrations/${encodeURIComponent(id)}/cancel`, registrationSchema, {}, 10_000);
  }

  private request<T>(method: 'GET' | 'POST', path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, body?: unknown, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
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
            req.destroy(new PrimaryDeviceUnavailableError('The primary-device sidecar sent an oversized response.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new PrimaryDeviceUnavailableError(`The primary-device sidecar answered ${res.statusCode} without JSON.`));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            const error = errorSchema.safeParse(parsed);
            reject(error.success
              ? new PrimaryDeviceRequestError(status, error.data.error, error.data.message)
              : new PrimaryDeviceRequestError(status, 'unknown', `The primary-device sidecar answered ${status}.`));
            return;
          }
          const result = schema.safeParse(parsed);
          if (!result.success) {
            reject(new PrimaryDeviceUnavailableError(`The primary-device sidecar's answer to ${method} ${path.split('/').slice(0, 2).join('/')} did not match protocol 1.`));
            return;
          }
          resolve(result.data);
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new PrimaryDeviceUnavailableError(`The primary device did not finish within ${Math.round(timeoutMs / 1000)} s.`)));
      req.on('error', (error) => {
        reject(error instanceof PrimaryDeviceUnavailableError ? error : new PrimaryDeviceUnavailableError(`The primary-device sidecar is not reachable: ${(error as NodeJS.ErrnoException).code ?? error.message}.`));
      });
      req.end(payload);
    });
  }
}

/** E.164 digits of a stored phone number ("+351 912…" or "351912…"), or null. */
export function primaryDeviceNumber(phoneNumber: string | null | undefined): string | null {
  const digits = (phoneNumber ?? '').replace(/\D/g, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}
