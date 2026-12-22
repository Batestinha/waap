import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import net from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Permission } from 'puppeteer';
import { z } from 'zod';
import {
  encodeMessage, eventMessageSchema, eventSchemas, MessageReader, resultSchemas, responseMessageSchema, WEB_VIEWER_MAX_MESSAGE_BYTES,
  type CommandName, type CommandParams, type CommandResult, type EventData, type EventName
} from '../../../packages/web-viewer-protocol/src';
import {
  StaleControlError, WHATSAPP_WEB_ORIGIN, type EngineAction, type EngineHost, type EngineInput, type EngineLayout,
  type ViewportPatch, type WhatsAppWebEngine
} from './whatsappWebEngine';
import { WHATSAPP_WEB_FILE_LIMIT, type WhatsAppWebFilesStatus } from './whatsappWebFiles';
import { runtimeRequest } from './whatsappWebRuntime';
import { importViewerEvidence, remoteNavigationTimeout } from '../webCompatibility/viewerEvidence';

const DESKTOP: EngineLayout = { compactLayout: 'desktop', chatOpen: false, backAvailable: false, navAvailable: false };
const instanceSchema = z.object({ id: z.string().uuid(), endpoint: z.string(), files: z.string(), media: z.boolean(), protocol: z.literal(2) });
/** Above the live journeys' longest run across four languages. */
const CHECK_TIMEOUT_MS = 30 * 60 * 1000;
/** Above the engine's own limits for a link: the page loading, the login with the code, the account check. */
const LINK_TIMEOUT_MS = 7 * 60 * 1000;
/**
 * How long a linked browser stays open for the primary device to report its side of the link: WhatsApp keeps
 * "Logging in…" until the new device has finished its first sync, and WhatsApp Business gives the link up ("Couldn't
 * link device") when that device goes offline meanwhile (12-06). Above the primary-device client's link-code wait.
 */
export const LINK_DEVICE_REPORT_MS = 4 * 60 * 1000;
const NO_HOST: EngineHost = {
  frame: () => undefined, failed: () => undefined, error: () => undefined, changed: () => undefined, surfaceChanged: () => undefined,
  clipboard: () => undefined, link: () => undefined,
  displayReset: async () => undefined, controllerViewerId: () => null
};

/**
 * Protocol 2: the engine runs in the viewer sidecar and this side only sends the core's
 * decisions. Page code, Chromium and the compact layout update with the viewer, not the console.
 */
export class RemoteWhatsAppWebEngine implements WhatsAppWebEngine {
  readonly media: boolean;
  readonly instance: string;
  private readonly files: string;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; command: CommandName }>();
  private state: EventData<'state'> = { url: null, layout: DESKTOP, files: null };
  private closed = false;
  /** Closing on request: the channel ending is then expected, not a failure. */
  private stopping = false;
  private closing: Promise<void> | null = null;
  /** During a check: the core's answer to the account the page shows. */
  private accountQueries: ((data: EventData<'accountQuery'>) => void) | null = null;
  /** During a link: the code WhatsApp Web shows, for the primary device. */
  private linkCodes: ((data: EventData<'linkCode'>) => void) | null = null;

  private constructor(private readonly socket: net.Socket, instance: z.infer<typeof instanceSchema>, private readonly host: EngineHost,
    private readonly ended?: () => void) {
    this.media = instance.media;
    this.instance = instance.id;
    this.files = instance.files;
    const reader = new MessageReader(raw => this.receive(raw), WEB_VIEWER_MAX_MESSAGE_BYTES);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => { try { reader.push(chunk); } catch { socket.destroy(); } });
    socket.on('error', () => socket.destroy());
    socket.once('close', () => this.lost('WhatsApp Web disconnected unexpectedly. Close and reopen the window to restart it.'));
  }

  static async launch(options: { profile: string; media: boolean; host: EngineHost; ended?: () => void; check?: boolean }): Promise<RemoteWhatsAppWebEngine> {
    const instance = instanceSchema.parse(await runtimeRequest('POST', '/browsers', { profile: options.profile, media: options.media, protocol: 2,
      ...(options.check ? { check: true } : {}) }));
    const socket = net.connect(instance.endpoint);
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
      return new RemoteWhatsAppWebEngine(socket, instance, options.host, options.ended);
    } catch (error) {
      socket.destroy();
      await runtimeRequest('DELETE', '/browsers/' + instance.id).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The live compatibility journeys, run by the viewer's engine in a browser of their own. The
   * engine asks about the account it sees; `matchesAccount` (the core) decides. Evidence of a
   * failed step is moved to the console's folder before the browser's files go.
   */
  static async check(options: {
    profile: string; phone: string; signal: AbortSignal; checkIdleProbes: boolean; groupName?: string | undefined;
    matchesAccount: (wid: string) => Promise<boolean>;
    /** Only for an engine whose `/hello` lists PROBE_RUNNER_FEATURE. */
    probes?: CommandParams<'check'>['probes'];
  }): Promise<CommandResult<'check'>> {
    const engine = await RemoteWhatsAppWebEngine.launch({ profile: options.profile, media: false, host: NO_HOST, check: true });
    engine.accountQueries = ({ query, wid }) => {
      void options.matchesAccount(wid).catch(() => false)
        .then(matches => engine.command('accountAnswer', { query, matches })).catch(() => undefined);
    };
    const abort = () => { void engine.close(); };
    options.signal.addEventListener('abort', abort, { once: true });
    try {
      options.signal.throwIfAborted();
      const result = await engine.command('check', { phone: options.phone, checkIdleProbes: options.checkIdleProbes, groupName: options.groupName ?? null,
        ...(options.probes ? { probes: { source: options.probes.source, sha256: options.probes.sha256, revision: options.probes.revision } } : {}) },
      CHECK_TIMEOUT_MS);
      if (result.status === 'failed') {
        const timeout = await realpath(engine.files)
          .then(files => remoteNavigationTimeout(path.join(files, 'evidence'), result.detail))
          .catch(() => undefined);
        if (timeout) return { ...result, status: 'unavailable', detail: timeout };
      }
      return result;
    } finally {
      options.signal.removeEventListener('abort', abort);
      await realpath(engine.files).then(files => importViewerEvidence(path.join(files, 'evidence'))).catch(() => undefined);
      await engine.close();
    }
  }

  /**
   * Links a logged-out profile in a browser of its own, with a link code instead of a QR. The
   * engine sends the code WhatsApp Web shows; `enterCode` has the account's primary device enter
   * it, and a refusal ends the link with that error. The engine then asks about the account that
   * logged in; `matchesAccount` (the core) decides. Only for an engine whose `/hello` lists
   * LINK_CODE_FEATURE.
   */
  static async link(options: {
    profile: string; phone: string; signal: AbortSignal;
    matchesAccount: (wid: string) => Promise<boolean>;
    enterCode: (code: string) => Promise<void>;
  }): Promise<CommandResult<'link'>> {
    const engine = await RemoteWhatsAppWebEngine.launch({ profile: options.profile, media: false, host: NO_HOST, check: true });
    let refused: Error | null = null;
    engine.accountQueries = ({ query, wid }) => {
      void options.matchesAccount(wid).catch(() => false)
        .then(matches => engine.command('accountAnswer', { query, matches })).catch(() => undefined);
    };
    /** The primary device entering the code; settles when it reports the link done or refused. */
    const device: { entering: Promise<void> | null } = { entering: null };
    engine.linkCodes = ({ code }) => {
      device.entering = options.enterCode(code).catch((error: unknown) => {
        refused = error instanceof Error ? error : new Error(String(error));
        void engine.close();
      });
    };
    const abort = () => { void engine.close(); };
    options.signal.addEventListener('abort', abort, { once: true });
    try {
      options.signal.throwIfAborted();
      const result = await engine.command('link', { phone: options.phone }, LINK_TIMEOUT_MS);
      if (result.status === 'linked' && device.entering) {
        // The page is logged in; the primary device may still be finishing its side. Closing now ends the link there.
        let timer: NodeJS.Timeout | undefined;
        const reported = await Promise.race([
          device.entering.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), LINK_DEVICE_REPORT_MS);
            options.signal.addEventListener('abort', () => resolve(false), { once: true });
          })
        ]).finally(() => clearTimeout(timer));
        options.signal.throwIfAborted();
        const failure = refused as Error | null;
        if (failure) return { status: 'failed', detail: `The primary device did not finish the link: ${failure.message}`.slice(0, 1024) };
        if (!reported) return { status: 'failed', detail: 'The primary device did not report the link in time.' };
      }
      return result;
    } catch (error) {
      throw refused ?? error;
    } finally {
      options.signal.removeEventListener('abort', abort);
      await engine.close();
    }
  }

  get isOpen(): boolean { return !this.closed && !this.stopping; }
  url(): string | null { return this.closed ? null : this.state.url; }
  onWhatsAppWeb(): boolean {
    try { return Boolean(this.state.url) && new URL(this.state.url!).origin === WHATSAPP_WEB_ORIGIN; } catch { return false; }
  }
  layout(running: boolean): EngineLayout { return running ? this.state.layout : DESKTOP; }
  filesStatus(): WhatsAppWebFilesStatus | undefined { return this.closed ? undefined : this.state.files ?? undefined; }
  /** The control command carries the controller, so files already know. */
  filesControlChanged(): void {}

  async open(viewport: ViewportPatch): Promise<void> { await this.command('open', { viewport }, 120_000); }
  async reload(): Promise<void> { await this.command('reload', {}, 90_000); }
  async setViewport(viewport: ViewportPatch): Promise<void> { if (!this.closed) await this.command('viewport', { viewport }); }

  async control(epoch: number): Promise<void> {
    if (!this.closed) await this.command('control', { epoch, controller: this.host.controllerViewerId() });
  }

  async input(epoch: number, input: EngineInput): Promise<{ accepted: boolean; text?: string }> {
    const { accepted, text } = await this.command('input', { epoch, input: input as CommandParams<'input'>['input'] });
    return text === undefined ? { accepted } : { accepted, text };
  }

  async action(epoch: number | null, key: string, action: EngineAction): Promise<unknown> {
    const result = await this.command('action', { epoch, key, action });
    if (action.action !== 'screenshot') return result;
    return Buffer.from(z.object({ png: z.string() }).parse(result).png, 'base64');
  }

  forgetViewer(key: string): void { if (!this.closed) void this.command('forget', { key }).catch(() => undefined); }

  async uploadFile(viewerId: string, requestId: string, filename: string, body: Readable): Promise<void> {
    const relative = 'incoming/' + randomUUID();
    const directory = path.join(await realpath(this.files), 'incoming');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, path.basename(relative));
    let bytes = 0;
    const limit = new Transform({ transform: (chunk: Buffer, _encoding, done) => {
      bytes += chunk.length;
      done(bytes > WHATSAPP_WEB_FILE_LIMIT ? new Error('Files are limited to 100 MB each and 200 MB per viewer session.') : null, chunk);
    } });
    try {
      await pipeline(body, limit, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      await this.command('upload', { viewerId, requestId, filename, path: relative }, 120_000);
    } finally { await rm(target, { force: true }); }
  }

  async finishFiles(viewerId: string, requestId: string, cancel: boolean): Promise<void> {
    await this.command('finish', { viewerId, requestId, cancel });
  }

  async downloadFile(viewerId: string, id: string): Promise<{ name: string; body: Readable }> {
    const found = await this.command('download', { viewerId, id });
    const root = await realpath(this.files);
    const file = path.resolve(root, found.path);
    if (!file.startsWith(root + path.sep)) throw new Error('This download is no longer available.');
    return { name: found.name, body: createReadStream(file) };
  }

  async setPermissions(granted: Permission[]): Promise<void> {
    if (this.closed) return;
    await this.command('permissions', { granted: granted as CommandParams<'permissions'>['granted'] });
  }

  region() { return this.command('region', {}); }
  async account(): Promise<string | null> { return this.closed ? null : (await this.command('account', {}).catch(() => ({ wid: null }))).wid; }

  /** Closes the browser on the sidecar and frees its instance. Safe to call twice. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (!this.closed) {
        this.stopping = true;
        await this.command('close', {}, 20_000).catch(() => undefined);
        this.lost('closed');
      }
      await runtimeRequest('DELETE', '/browsers/' + this.instance).catch(() => undefined);
    })();
    return this.closing;
  }

  private command<N extends CommandName>(command: N, params: CommandParams<N>, timeout = 30_000): Promise<CommandResult<N>> {
    if (this.closed || this.socket.destroyed) return Promise.reject(new Error('Viewer is unavailable.'));
    const id = this.nextId++;
    return new Promise<CommandResult<N>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('The WhatsApp viewer did not answer.'));
      }, timeout);
      this.pending.set(id, {
        command,
        resolve: value => { clearTimeout(timer); resolve(value as CommandResult<N>); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      this.socket.write(encodeMessage({ id, command, params }));
    });
  }

  private receive(raw: unknown): void {
    const response = responseMessageSchema.safeParse(raw);
    if (response.success) {
      const call = this.pending.get(response.data.id);
      if (!call) return;
      this.pending.delete(response.data.id);
      if ('error' in response.data) {
        call.reject(response.data.error.code === 'stale' ? new StaleControlError() : new Error(response.data.error.message));
        return;
      }
      const result = resultSchemas[call.command].safeParse(response.data.result);
      if (result.success) call.resolve(result.data);
      else call.reject(new Error('Invalid viewer response.'));
      return;
    }
    const event = eventMessageSchema.safeParse(raw);
    if (!event.success) return;
    const data = eventSchemas[event.data.event].safeParse(event.data.data);
    if (data.success) this.event(event.data.event, data.data as never);
  }

  private event<N extends EventName>(name: N, data: EventData<N>): void {
    if (this.closed || this.stopping) return;
    const host = this.host;
    switch (name) {
      case 'frame': host.frame(data as EventData<'frame'>); break;
      case 'state': this.state = data as EventData<'state'>; host.changed(); break;
      case 'failed': this.lost((data as EventData<'failed'>).message); break;
      case 'error': host.error((data as EventData<'error'>).message); break;
      case 'surface': host.surfaceChanged(); break;
      case 'clipboard': host.clipboard((data as EventData<'clipboard'>).text); break;
      case 'link': host.link((data as EventData<'link'>).url); break;
      case 'displayReset': void host.displayReset().catch(() => undefined); break;
      case 'accountQuery': this.accountQueries?.(data as EventData<'accountQuery'>); break;
      case 'linkCode': this.linkCodes?.(data as EventData<'linkCode'>); break;
    }
  }

  private lost(message: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const call of this.pending.values()) call.reject(new Error(message));
    this.pending.clear();
    this.socket.destroy();
    this.ended?.();
    if (!this.stopping) this.host.failed(message);
  }
}
