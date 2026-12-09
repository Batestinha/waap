import { chmodSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  carrierIdSchema,
  carrierPutSchema,
  downloadRequestSchema,
  leaseRequestSchema,
  lifecycleRequestSchema,
  outboxRequestSchema,
  profileDeleteSchema,
  profileIdSchema,
  profilePatchSchema,
  retentionRunSchema,
  ussdRequestSchema,
  V2_PREFIX
} from '../../protocol/src';
import type { Consumer } from './consumers';
import { ServiceError, type TelephonyService } from './service';

const MAX_BODY = 32 * 1024;

async function body(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ServiceError(413, 'too-large', 'The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ServiceError(400, 'invalid-json', 'The request body is not JSON.');
  }
}

function send(response: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  response.end(text);
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  // Never echo the input back: it may hold a number or an activation code.
  if (!result.success) {
    throw new ServiceError(400, 'invalid', `Invalid request: ${result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}.`.slice(0, 600));
  }
  return result.data;
}

function intParam(url: URL, name: string, fallback: number, max: number): number {
  const value = Number(url.searchParams.get(name) ?? fallback);
  return Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
}

interface Request {
  method: string;
  /** The path after /v2. */
  path: string;
  url: URL;
  request: IncomingMessage;
  response: ServerResponse;
}

/**
 * The HTTP API on one consumer's socket: routes under /v2, which see what the consumer may see. A read-only socket
 * answers their GET routes only, as its consumer (`readSocket`).
 */
export function createTelephonyServer(service: TelephonyService, consumer: Consumer, options: { readOnly?: boolean } = {}): Server {
  const readOnly = options.readOnly ?? false;
  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://telephony');
      const method = request.method ?? 'GET';
      const v2 = url.pathname === V2_PREFIX || url.pathname.startsWith(`${V2_PREFIX}/`);
      const r: Request = { method, path: url.pathname.slice(V2_PREFIX.length) || '/', url, request, response };
      try {
        // The container health check: the process answers. Never touches the modem.
        if (method === 'GET' && url.pathname === '/health') return send(response, 200, { ok: true });
        if (readOnly && method !== 'GET') {
          return send(response, 403, { error: 'read-only', message: 'This socket only reads: it answers GET under /v2.' });
        }
        if (!v2) return send(response, 404, { error: 'not-found', message: `This socket speaks protocol 2: its routes start with ${V2_PREFIX}.` });
        if (await protocol2(service, consumer, r)) return;
        send(response, 404, { error: 'not-found', message: `No route ${method} ${url.pathname.replace(/\d{6,}/g, '<n>')}.` });
      } catch (error) {
        if (error instanceof ServiceError) return send(response, error.status, { error: error.code, message: error.message });
        service.store.journal('request', 'error', `${method} ${url.pathname.replace(/\d{6,}/g, '<n>')}: ${(error as Error).message}`);
        send(response, 500, { error: 'internal', message: 'The telephony service could not complete the request.' });
      }
    })();
  });
}

const routes = {
  carrier: /^\/carriers\/([^/]+)$/,
  profile: /^\/profiles\/(p[0-9a-f]{12})(\/(ussd|delete|lifecycle))?$/,
  download: /^\/profiles\/downloads\/([0-9a-f-]{36})$/,
  lease: /^\/leases\/([0-9a-f-]{36})(\/code)?$/,
  retention: /^\/retention\/(p[0-9a-f]{12})\/run$/,
  outbox: /^\/outbox\/([0-9a-f-]{36})$/
};

/** The card, carrier rules, owners, USSD and retention runs. */
async function admin(service: TelephonyService, r: Request): Promise<boolean> {
  const { method, path, response, request } = r;
  const carrier = routes.carrier.exec(path);
  const profile = routes.profile.exec(path);
  const download = routes.download.exec(path);
  const retention = routes.retention.exec(path);
  if (carrier) {
    const id = parse(carrierIdSchema, carrier[1]);
    if (method === 'PUT') {
      const input = parse(carrierPutSchema, await body(request));
      send(response, 200, service.putCarrier(id, input.rule, input.updatedBy));
      return true;
    }
    if (method === 'DELETE') {
      service.deleteCarrier(id);
      send(response, 200, { deleted: true });
      return true;
    }
  }
  if (method === 'POST' && path === '/profiles/downloads') {
    const input = parse(downloadRequestSchema, await body(request));
    send(response, 202, service.download(input));
    return true;
  }
  if (download && method === 'GET') {
    send(response, 200, service.downloadState(download[1]!));
    return true;
  }
  if (profile) {
    const id = parse(profileIdSchema, profile[1]);
    const action = profile[3];
    if (method === 'PATCH' && !action) {
      const input = parse(profilePatchSchema, await body(request));
      send(response, 200, service.patchProfile(id, input));
      return true;
    }
    if (method === 'POST' && action === 'ussd') {
      const input = parse(ussdRequestSchema, await body(request));
      send(response, 200, await service.ussd(id, input.code));
      return true;
    }
    if (method === 'POST' && action === 'delete') {
      const input = parse(profileDeleteSchema, await body(request));
      await service.deleteProfile(id, input.iccidTail, input.updatedBy);
      send(response, 200, { deleted: true });
      return true;
    }
  }
  if (retention && method === 'POST') {
    const id = parse(profileIdSchema, retention[1]);
    const input = parse(retentionRunSchema, await body(request));
    const before = service.profileById(id);
    service.requireOnAir(id);
    service.visit(id, input.force).catch(() => undefined);
    send(response, 202, before);
    return true;
  }
  return false;
}

/** Whether a route only an admin may use: the card, carrier rules, owners, USSD and retention. */
function adminRoute(method: string, path: string): boolean {
  if (routes.carrier.test(path)) return method !== 'GET';
  if (path === '/profiles/downloads' || routes.download.test(path) || routes.retention.test(path)) return true;
  return routes.profile.test(path) && method !== 'GET';
}

async function protocol2(service: TelephonyService, consumer: Consumer, r: Request): Promise<boolean> {
  const { method, path, url, response, request } = r;
  const lease = routes.lease.exec(path);
  const outbox = routes.outbox.exec(path);
  if (method === 'GET' && path === '/hello') return sent(response, 200, service.hello(consumer));
  if (method === 'GET' && path === '/carriers') return sent(response, 200, { carriers: service.carriers() });
  if (method === 'GET' && path === '/profiles') return sent(response, 200, { profiles: service.profiles(consumer) });
  // A number's owner changes its lifecycle, and its label, note and collection, as an admin does.
  const own = routes.profile.exec(path);
  if (own && method === 'POST' && own[3] === 'lifecycle') {
    const input = parse(lifecycleRequestSchema, await body(request));
    return sent(response, 200, await service.changeLifecycle(consumer, parse(profileIdSchema, own[1]), input));
  }
  if (own && method === 'PATCH' && !own[3] && consumer.role !== 'admin') {
    const input = parse(profilePatchSchema, await body(request));
    return sent(response, 200, service.patchOwnProfile(consumer, parse(profileIdSchema, own[1]), input));
  }
  if (adminRoute(method, path)) {
    if (consumer.role !== 'admin') throw new ServiceError(403, 'admin-only', 'Only an admin consumer may do this.');
    if (await admin(service, r)) return true;
  }
  if (method === 'POST' && path === '/leases') {
    const input = parse(leaseRequestSchema, await body(request));
    return sent(response, 202, service.requestLease(consumer, input));
  }
  if (lease) {
    const [, id, code] = lease;
    if (method === 'GET' && code) return sent(response, 200, service.collectCode(consumer, id!));
    if (method === 'GET' && !code) return sent(response, 200, service.lease(consumer, id!));
    if (method === 'DELETE' && !code) return sent(response, 200, service.releaseLease(consumer, id!));
  }
  if (method === 'POST' && path === '/outbox') {
    const input = parse(outboxRequestSchema, await body(request));
    return sent(response, 202, service.send(consumer, input));
  }
  if (outbox && method === 'GET') return sent(response, 200, service.sendState(consumer, outbox[1]!));
  if (method === 'GET' && path === '/messages') {
    return sent(response, 200, { messages: service.messages(consumer, profileParam(url), intParam(url, 'limit', 50, 500)) });
  }
  if (method === 'GET' && path === '/calls') {
    return sent(response, 200, { calls: service.calls(consumer, profileParam(url), intParam(url, 'limit', 50, 500)) });
  }
  if (method === 'GET' && path === '/events') {
    return sent(response, 200, { events: service.events(consumer, intParam(url, 'since', 0, Number.MAX_SAFE_INTEGER), intParam(url, 'limit', 200, 500)) });
  }
  return false;
}

function profileParam(url: URL): string | null {
  const profileId = url.searchParams.get('profileId');
  return profileId ? parse(profileIdSchema, profileId) : null;
}

function sent(response: ServerResponse, status: number, payload: unknown): true {
  send(response, status, payload);
  return true;
}

/**
 * Listens on a Unix socket readable and writable by the owner and its consumer's group only. The socket takes its
 * directory's group only when the directory is setgid (a consumer's volume: mode 2750); otherwise it gets the
 * service's own group, and a consumer in another group cannot connect. Returns a warning when that happened.
 */
export async function listen(server: Server, socketPath: string): Promise<string | null> {
  if (existsSync(socketPath)) unlinkSync(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o660);
  const socketGid = statSync(socketPath).gid;
  const dirGid = statSync(dirname(socketPath)).gid;
  return socketGid === dirGid ? null
    : `${socketPath} is in group ${socketGid}, its directory in group ${dirGid}: that group cannot connect. Make the directory setgid (a volume's mode=2750).`;
}
