import { AsyncLocalStorage } from 'node:async_hooks';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import puppeteer, { type ConnectionTransport, type Page, type Permission } from 'puppeteer';
import {
  commandMessageSchema, commandSchemas, encodeMessage, MessageReader, WEB_VIEWER_MAX_MESSAGE_BYTES,
  type CommandName, type CommandParams, type EventData, type EventName
} from '../../web-viewer-protocol/src';
import { LocalWhatsAppWebEngine, readWhatsAppWebWid, StaleControlError, type EngineHost, type ViewportPatch } from '../../../src/platform/operatorConsole/whatsappWebEngine';
import { PRIVATE_PROBE_CODE_HASH } from '../../../src/platform/transport/privateProbes/codeHash';
import { builtInPrivateProbeRunner, usePrivateProbeRunner } from '../../../src/platform/transport/privateProbes';
import { receivedPrivateProbeRunner, type PrivateProbeRunner } from '../../../src/platform/transport/privateProbes/runner';
import { evidenceDirectories } from '../../../src/platform/webCompatibility/viewerEvidence';
import { checkLinkedViewport, viewportProtocolTimeoutMs } from '../../../src/platform/webCompatibility/viewport';
import { linkWorkspaceWithCode } from '../../../src/platform/operatorConsole/whatsappWebLinkCode';

/** The private-probe code the console sent with the check in progress; each check keeps its own. */
const checkProbeRunner = new AsyncLocalStorage<PrivateProbeRunner>();

/** Above this much unsent output a newer frame replaces the queued one instead of adding to it. */
const FRAME_BACKLOG_BYTES = 1024 * 1024;

export interface HostedBrowser {
  /** Chromium's DevTools pipe: what Chromium writes, and where to write to it. */
  fromBrowser: Readable;
  toBrowser: Writable;
  /** The console's channel for this browser. */
  client: Socket;
  media: boolean;
  instance: string;
  /** The browser's shared files directory, mounted by the console too. */
  files: string;
  /** Launched for a compatibility check: serves only `check`, `accountAnswer` and `close`. */
  check?: boolean;
}

/** How long the core may take to decide on the account a check sees. */
const ACCOUNT_ANSWER_MS = 30_000;

/**
 * Protocol 2 in the viewer sidecar: drives this browser with the engine and serves the
 * console's commands. The console's decisions arrive as commands; page effects stay here.
 */
export async function hostEngine(hosted: HostedBrowser): Promise<void> {
  usePrivateProbeRunner(async () => checkProbeRunner.getStore() ?? builtInPrivateProbeRunner());
  if (hosted.check) return hostCheck(hosted);
  const { client } = hosted;
  let controller: string | null = null;
  let lastState = '';
  let pendingFrame: string | null = null;
  let ended = false;

  const write = (message: unknown) => { if (!ended && !client.destroyed) client.write(encodeMessage(message)); };
  const send = <N extends EventName>(event: N, data: EventData<N>) => write({ event, data });
  client.on('drain', () => {
    const frame = pendingFrame;
    pendingFrame = null;
    if (frame && !ended && !client.destroyed) client.write(frame);
  });

  const browser = await puppeteer.connect({ transport: pipeTransport(hosted.fromBrowser, hosted.toBrowser), defaultViewport: null, protocolTimeout: 15_000 });
  const [existing] = await browser.pages();
  const page = existing ?? await browser.newPage();
  const files = await realpath(hosted.files);
  await serveQaDocument(page);

  const host: EngineHost = {
    frame: frame => {
      const message = encodeMessage({ event: 'frame', data: frame });
      // Only the newest frame waits for a slow reader.
      if (client.writableLength > FRAME_BACKLOG_BYTES) pendingFrame = message;
      else if (!ended && !client.destroyed) { pendingFrame = null; client.write(message); }
    },
    failed: message => { send('failed', { message: message.slice(0, 512) }); end(); },
    error: message => send('error', { message: message.slice(0, 512) }),
    changed: () => sendState(),
    surfaceChanged: () => send('surface', {}),
    clipboard: text => send('clipboard', { text: text.slice(0, 65536) }),
    link: url => send('link', { url }),
    location: id => send('location', { id }),
    notification: () => undefined,
    displayReset: async () => send('displayReset', {}),
    controllerViewerId: () => controller
  };
  const engine = LocalWhatsAppWebEngine.attach({ browser, page, host, media: hosted.media, instance: hosted.instance, files });

  function sendState() {
    const state = { url: engine.url(), layout: engine.layout(true), files: engine.filesStatus() ?? null };
    const text = JSON.stringify(state);
    if (text === lastState) return;
    lastState = text;
    send('state', state);
  }

  function end() {
    if (ended) return;
    ended = true;
    void engine.close().catch(() => undefined).finally(() => client.end());
  }

  /** A path the console named inside the shared directory, refused if it leads anywhere else. */
  async function shared(relative: string): Promise<string> {
    const resolved = path.resolve(files, relative);
    if (!resolved.startsWith(files + path.sep)) throw new Error('File unavailable.');
    const info = await lstat(resolved);
    if (!info.isFile()) throw new Error('File unavailable.');
    return resolved;
  }

  const commands: { [N in CommandName]: (params: CommandParams<N>) => Promise<unknown> } = {
    open: async ({ viewport }) => { await engine.open(defined(viewport)); return {}; },
    close: async () => { await engine.close(); return {}; },
    reload: async () => { await engine.reload(); return {}; },
    viewport: async ({ viewport }) => { await engine.setViewport(defined(viewport)); return {}; },
    control: async ({ epoch, controller: next }) => {
      controller = next;
      await engine.control(epoch);
      engine.filesControlChanged();
      return { released: true };
    },
    input: async ({ epoch, input }) => engine.input(epoch, input),
    action: async ({ epoch, key, action }) => {
      const result = await engine.action(epoch, key, action);
      return Buffer.isBuffer(result) ? { png: result.toString('base64') } : result;
    },
    forget: async ({ key }) => { engine.forgetViewer(key); return {}; },
    upload: async ({ viewerId, requestId, filename, path: relative }) => {
      const file = await shared(relative);
      try { await engine.uploadFile(viewerId, requestId, filename, createReadStream(file)); }
      finally { await rm(file, { force: true }); }
      return {};
    },
    finish: async ({ viewerId, requestId, cancel }) => { await engine.finishFiles(viewerId, requestId, cancel); return {}; },
    download: async ({ viewerId, id }) => {
      const found = engine.downloadPath(viewerId, id);
      return { name: found.name, path: path.relative(files, found.path) };
    },
    permissions: async ({ granted }) => { await engine.setPermissions(granted as Permission[]); return {}; },
    region: async () => engine.region(),
    account: async () => ({ wid: await engine.account() }),
    check: async () => { throw new Error('Checks run in a browser launched for a check.'); },
    link: async () => { throw new Error('Links run in a browser launched for a check.'); },
    accountAnswer: async () => { throw new Error('No check is waiting for an account answer.'); }
  };

  const reader = new MessageReader(raw => {
    const message = commandMessageSchema.safeParse(raw);
    if (!message.success) { end(); return; }
    const { id, command } = message.data;
    void (async () => {
      try {
        const params = commandSchemas[command].parse(message.data.params);
        const result = await (commands[command] as (params: unknown) => Promise<unknown>)(params);
        write({ id, result });
      } catch (error) {
        write({ id, error: { message: errorMessage(error).slice(0, 512), ...(error instanceof StaleControlError ? { code: 'stale' } : {}) } });
      } finally { sendState(); }
    })();
  }, WEB_VIEWER_MAX_MESSAGE_BYTES);
  client.setEncoding('utf8');
  client.on('data', (chunk: string) => { try { reader.push(chunk); } catch { end(); } });
  client.on('error', () => end());
  client.once('close', () => end());
}

/**
 * A browser launched for a compatibility check: the live journeys run here, against the linked
 * profile. The same kind of browser links a logged-out profile with a link code. The core decides
 * whether the account the page shows belongs to it.
 */
async function hostCheck(hosted: HostedBrowser): Promise<void> {
  const { client } = hosted;
  const stop = new AbortController();
  const answers = new Map<number, (matches: boolean) => void>();
  let nextQuery = 1;
  let running = false;
  const write = (message: unknown) => { if (!stop.signal.aborted && !client.destroyed) client.write(encodeMessage(message)); };
  const browser = await puppeteer.connect({ transport: pipeTransport(hosted.fromBrowser, hosted.toBrowser), defaultViewport: null,
    protocolTimeout: viewportProtocolTimeoutMs });
  const files = await realpath(hosted.files);
  evidenceDirectories.set(browser, path.join(files, 'evidence'));

  function end() {
    if (stop.signal.aborted) return;
    stop.abort();
    for (const answer of answers.values()) answer(false);
    answers.clear();
    void browser.close().catch(() => undefined).finally(() => client.end());
  }

  /** Asks the core about the account the page shows; no answer in time counts as no match. */
  const matchesAccount = async (page: Page): Promise<boolean> => {
    const wid = await readWhatsAppWebWid(page);
    if (!wid || stop.signal.aborted) return false;
    const query = nextQuery++;
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { answers.delete(query); resolve(false); }, ACCOUNT_ANSWER_MS);
      answers.set(query, matches => { clearTimeout(timer); resolve(matches); });
      write({ event: 'accountQuery', data: { query, wid: wid.slice(0, 256) } });
    });
  };

  const handle = async (command: CommandName, raw: unknown): Promise<unknown> => {
    if (command === 'accountAnswer') {
      const { query, matches } = commandSchemas.accountAnswer.parse(raw);
      const answer = answers.get(query);
      answers.delete(query);
      answer?.(matches);
      return {};
    }
    // Answered first: the channel ends right after.
    if (command === 'close') { setImmediate(end); return {}; }
    if (command !== 'check' && command !== 'link') throw new Error('This browser runs a compatibility check or a link only.');
    if (running) throw new Error('A check is already running in this browser.');
    running = true;
    if (command === 'link') {
      const { phone } = commandSchemas.link.parse(raw);
      // The code goes to the core, which has the primary device enter it; it never reaches a log.
      const result = await linkWorkspaceWithCode({ browser, phone, signal: stop.signal, matchesAccount,
        sendCode: code => write({ event: 'linkCode', data: { code } }) });
      return { status: result.status, detail: result.detail.slice(0, 1024) };
    }
    const { phone, checkIdleProbes, groupName, probes } = commandSchemas.check.parse(raw);
    // The core's private-probe code, so both sides count the same code; without it the code built in here.
    const runner = probes ? receivedPrivateProbeRunner(probes) : undefined;
    const check = () => checkLinkedViewport({ browser, phone, signal: stop.signal, checkIdleProbes, groupName: groupName ?? undefined, matchesAccount });
    const result = runner ? await checkProbeRunner.run(runner, check) : await check();
    const { probeReport, ...rest } = result;
    return { ...rest, ...(probeReport ? { probeReport } : {}), detail: rest.detail.slice(0, 1024), probeCode: runner?.sha256 ?? PRIVATE_PROBE_CODE_HASH };
  };

  const reader = new MessageReader(raw => {
    const message = commandMessageSchema.safeParse(raw);
    if (!message.success) { end(); return; }
    const { id, command, params } = message.data;
    void handle(command, params).then(result => write({ id, result }),
      error => write({ id, error: { message: errorMessage(error).slice(0, 512) } }));
  }, WEB_VIEWER_MAX_MESSAGE_BYTES);
  client.setEncoding('utf8');
  client.on('data', (chunk: string) => { try { reader.push(chunk); } catch { end(); } });
  client.on('error', () => end());
  client.once('close', () => end());
}

/** Tests only: answers the WhatsApp origin with a fixture document and blocks everything else. */
async function serveQaDocument(page: Page): Promise<void> {
  const file = process.env.NODE_ENV === 'test' ? process.env.WABP_WEB_QA_DOCUMENT : undefined;
  if (!file) return;
  const body = await readFile(file, 'utf8');
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.url() === 'https://web.whatsapp.com/' && request.isNavigationRequest()) void request.respond({ contentType: 'text/html', body });
    else void request.abort();
  });
}

function pipeTransport(fromBrowser: Readable, toBrowser: Writable): ConnectionTransport {
  const transport: ConnectionTransport = {
    send: message => { toBrowser.write(message + '\0'); },
    close: () => { fromBrowser.destroy(); }
  };
  let buffer = '';
  fromBrowser.setEncoding('utf8');
  fromBrowser.on('data', (chunk: string) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      transport.onmessage?.(message);
    }
  });
  fromBrowser.once('close', () => transport.onclose?.());
  return transport;
}

/** A viewport patch without its absent fields: an explicit undefined would replace the current value. */
function defined(viewport: { [K in keyof ViewportPatch]?: ViewportPatch[K] | undefined }): ViewportPatch {
  return Object.fromEntries(Object.entries(viewport).filter(([, value]) => value !== undefined)) as ViewportPatch;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
