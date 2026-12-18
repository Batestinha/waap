import http from 'node:http';
import { z } from 'zod';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  errorSchema,
  helloSchema,
  inventorySchema,
  linkCodeResultSchema,
  linkedDevicesSchema,
  registrationSchema,
  SUPPORTED_PRIMARY_DEVICE_PROTOCOLS,
  viewportChatResultSchema,
  viewportInputResultSchema,
  viewportFileListSchema,
  viewportSessionSchema,
  viewportStatusSchema,
  ViewportStreamReader,
  type App,
  type Hello,
  type Inventory,
  type LinkCodeResult,
  type ViewportChatTarget,
  type LinkedDevices,
  type Registration,
  type ViewportDisplayRequest,
  type ViewportInput,
  type ViewportSession,
  type ViewportStatus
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
   * `verifyBy` only to a sidecar whose hello lists VERIFY_BY_SMS_FEATURE.
   */
  register(number: string, displayName: string, slot?: string, app?: App, verifyBy?: 'sms'): Promise<Registration> {
    return this.request('POST', '/registrations', registrationSchema,
      { number, displayName, ...(slot ? { slot } : {}), ...(app ? { app } : {}), ...(verifyBy ? { verifyBy } : {}) }, 20_000);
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

  /** The device's display for the console's viewer; null when this sidecar predates it. */
  async viewport(includeDensity = false): Promise<ViewportStatus | null> {
    try {
      return await this.request('GET', includeDensity ? '/viewport?density=1' : '/viewport', viewportStatusSchema, undefined, 5_000);
    } catch (error) {
      if (error instanceof PrimaryDeviceRequestError && error.status === 404) return null;
      throw error;
    }
  }

  /** Brings the account of `number` to the front and proves it; takes as long as a device step. */
  openViewport(number: string): Promise<ViewportSession> {
    return this.request('POST', '/viewport/sessions', viewportSessionSchema, { number }, 150_000);
  }

  viewportControl(id: string, control: boolean): Promise<ViewportSession> {
    return this.request('POST', `/viewport/sessions/${encodeURIComponent(id)}/control`, viewportSessionSchema, { control }, 20_000);
  }

  viewportInput(id: string, events: ViewportInput[]): Promise<{ accepted: boolean }> {
    return this.request('POST', `/viewport/sessions/${encodeURIComponent(id)}/input`, viewportInputResultSchema, { events }, 20_000);
  }

  /** The display size and density the viewer wants; the device takes it while the account is shown. */
  viewportDisplay(id: string, display: ViewportDisplayRequest): Promise<ViewportSession> {
    return this.request('POST', `/viewport/sessions/${encodeURIComponent(id)}/display`, viewportSessionSchema, display, 10_000);
  }

  closeViewport(id: string): Promise<ViewportSession> {
    return this.request('DELETE', `/viewport/sessions/${encodeURIComponent(id)}`, viewportSessionSchema, undefined, 10_000);
  }

  viewportOpenChat(id: string, phone: string) {
    return this.request('POST', '/viewport/sessions/' + encodeURIComponent(id) + '/chat',
      z.object({ reached: z.literal('chat') }), { phone }, 15_000);
  }

  viewportOpenChatPanel(id: string, target: ViewportChatTarget) {
    return this.request('POST', '/viewport/sessions/' + encodeURIComponent(id) + '/chat',
      viewportChatResultSchema, target, 45_000);
  }

  viewportFiles(id: string) {
    return this.request('GET', this.filesPath(id), viewportFileListSchema, undefined, 9000);
  }

  viewportFilesBegin(id: string) {
    return this.request('POST', this.filesPath(id) + '/begin', z.object({ id: z.string().uuid() }), {}, 9000);
  }

  async viewportFilesEnd(id: string): Promise<void> {
    await this.request('POST', this.filesPath(id) + '/end', z.object({ accepted: z.literal(true) }), {}, 9000);
  }

  async viewportFilesFinish(id: string, batch: string, cancel: boolean): Promise<void> {
    await this.request('POST', this.filesPath(id) + '/finish', z.object({ accepted: z.literal(true) }), { batch, cancel }, 9000);
  }

  async viewportFileUpload(id: string, batch: string, name: string, body: Readable, signal: AbortSignal): Promise<void> {
    const params = new URLSearchParams({ batch, name });
    const [request, result] = this.fileRequest('POST', this.filesPath(id) + '/upload?' + params, signal);
    const drain = result.then(response => { response.resume(); });
    await Promise.all([pipeline(body, request, { signal }), drain]);
  }

  async viewportFileDownload(id: string, file: string, signal: AbortSignal): Promise<Readable> {
    const [request, response] = this.fileRequest('GET', this.filesPath(id) + '/download?' + new URLSearchParams({ id: file }), signal);
    request.end();
    return response;
  }

  private filesPath(id: string): string {
    return '/viewport/sessions/' + encodeURIComponent(id) + '/files';
  }

  private fileRequest(method: 'GET' | 'POST', path: string, signal: AbortSignal): [http.ClientRequest, Promise<http.IncomingMessage>] {
    const request = http.request({ socketPath: this.socketPath, path, method, timeout: 90_000, signal });
    const response = new Promise<http.IncomingMessage>((resolve, reject) => {
      request.on('timeout', () => request.destroy(new Error('Android file transfer timed out.')));
      request.on('error', reject);
      request.once('response', answer => {
        if (answer.statusCode !== 200) {
          answer.resume();
          reject(new Error('Android file transfer is unavailable.'));
        } else resolve(answer);
      });
    });
    return [request, response];
  }

  /**
   * Frames, clipboard and session changes until the session ends (VIEWPORT_MESSAGE). The sidecar
   * ends the session when this stream closes. Returns a function that closes it.
   */
  viewportStream(id: string, receive: (type: number, payload: Buffer) => void, ended: (error: Error | null) => void): () => void {
    let done = false;
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      ended(error);
    };
    const reader = new ViewportStreamReader(receive);
    const req = http.request({ socketPath: this.socketPath, path: `/viewport/sessions/${encodeURIComponent(id)}/stream`, method: 'GET' }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(new PrimaryDeviceUnavailableError(`The primary device's display answered ${res.statusCode}.`));
        return;
      }
      res.on('data', (chunk: Buffer) => {
        try {
          reader.push(chunk);
        } catch (error) {
          req.destroy();
          finish(error as Error);
        }
      });
      res.on('end', () => finish(null));
      res.on('error', (error) => finish(error));
      res.on('close', () => finish(null));
    });
    req.on('error', (error) => finish(new PrimaryDeviceUnavailableError(`The primary-device sidecar is not reachable: ${(error as NodeJS.ErrnoException).code ?? error.message}.`)));
    req.end();
    return () => {
      done = true;
      req.destroy();
    };
  }

  private request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, body?: unknown, timeoutMs = this.defaultTimeoutMs): Promise<T> {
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
