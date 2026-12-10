import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import puppeteer, { type Browser, type ConnectionTransport } from 'puppeteer';
import { z } from 'zod';

export const mediaKind = z.enum(['sound', 'microphone', 'camera', 'display', 'share']);
export type MediaKind = z.infer<typeof mediaKind>;
export type RuntimeBrowser = { id: string; endpoint: string; files: string; media: boolean };
export const runtimeBrowsers = new WeakMap<Browser, RuntimeBrowser>();
const iceSchema = z.array(z.object({
  urls: z.union([z.string(), z.array(z.string())]), username: z.string().optional(), credential: z.string().optional()
}));

export async function issueTurnServers() {
  const id = process.env.WABP_WEB_TURN_KEY_ID;
  const file = process.env.WABP_WEB_TURN_TOKEN_FILE;
  if (!id && !file) return [];
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !file) throw new Error('TURN configuration is incomplete.');
  const token = (await readFile(file, 'utf8')).trim();
  const response = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + id + '/credentials/generate-ice-servers', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 600 })
  });
  if (!response.ok) throw new Error('TURN credentials unavailable.');
  return z.object({ iceServers: iceSchema }).parse(await response.json()).iceServers;
}

const viewerRoute = new AsyncLocalStorage<{ key: string; slot: number }>();

export async function withViewerRoute<T>(key: string, slot: number, run: () => Promise<T>): Promise<T> {
  const hello = await runtimeRequest('GET', '/hello');
  if (!z.object({ features: z.array(z.string()) }).parse(hello).features.includes('account-egress')) {
    throw new Error('The viewer cannot apply this account’s network route.');
  }
  return viewerRoute.run({ key, slot }, run);
}

export async function runtimeRequest(method: string, route: string, body?: unknown): Promise<unknown> {
  if (method === 'POST' && route === '/browsers' && (viewerRoute.getStore() || process.env.WABP_COMPANION_ROUTING === 'enforce')) {
    const companion = viewerRoute.getStore();
    if (!companion) throw new Error('Browser launch requires an account route.');
    body = { ...z.record(z.string(), z.unknown()).parse(body), companion };
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: process.env.WABP_WEB_RUNTIME_SOCKET, path: route, method,
      signal: AbortSignal.timeout(22000), headers: { 'content-type': 'application/json' } }, res => {
      let response = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { response += chunk; if (response.length > 128 * 1024) res.destroy(new Error('Runtime response too large')); });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error('WhatsApp browser runtime unavailable.')); return; }
        try { resolve(JSON.parse(response)); } catch { reject(new Error('Invalid browser runtime response.')); }
      });
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** Every in-page wait is one protocol call, so this timeout also caps `waitForFunction` and `waitForSelector`. */
export async function launchRuntimeBrowser(profile: string, media: boolean, protocolTimeout = 15_000): Promise<Browser> {
  const instance = z.object({ id: z.string().uuid(), endpoint: z.string(), files: z.string(), media: z.boolean() }).parse(
    await runtimeRequest('POST', '/browsers', { profile, media }));
  const socket = net.connect(instance.endpoint);
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
    socket.setEncoding('utf8');
    const transport: ConnectionTransport = {
      send: message => { socket.write(message + '\0'); }, close: () => socket.destroy()
    };
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 32 * 1024 * 1024) { socket.destroy(); return; }
      let end;
      while ((end = buffer.indexOf('\0')) !== -1) {
        const message = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        transport.onmessage?.(message);
      }
    });
    socket.on('error', () => socket.destroy());
    socket.once('close', () => transport.onclose?.());
    const browser = await puppeteer.connect({ transport, defaultViewport: null, protocolTimeout });
    runtimeBrowsers.set(browser, instance);
    return browser;
  } catch (error) {
    socket.destroy();
    await runtimeRequest('DELETE', '/browsers/' + instance.id).catch(() => undefined);
    throw error;
  }
}

export function watchRuntimeNotifications(id: string, signal: AbortSignal, event: (kind: 'show' | 'close', id: string) => void) {
  const req = http.get({ socketPath: process.env.WABP_WEB_RUNTIME_SOCKET, path: '/browsers/' + id + '/notifications', signal }, res => {
    if (res.statusCode !== 200) { res.resume(); return; }
    const lines = createInterface({ input: res });
    lines.on('error', () => lines.close());
    res.on('error', () => lines.close());
    lines.on('line', line => {
      const match = /^(show|close) ([0-9]{1,10})$/.exec(line);
      if (match) event(match[1] === 'show' ? 'show' : 'close', id + '-' + match[2]);
    });
  });
  req.on('error', () => req.destroy());
}
