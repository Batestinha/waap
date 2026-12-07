import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  carrierIdSchema,
  carrierPutSchema,
  downloadRequestSchema,
  leaseRequestSchema,
  profileDeleteSchema,
  profileIdSchema,
  profilePatchSchema,
  retentionRunSchema,
  ussdRequestSchema
} from '../../telephony-protocol/src';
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

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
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

export function createTelephonyServer(service: TelephonyService): Server {
  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://telephony');
      const path = url.pathname;
      const method = request.method ?? 'GET';
      const carrier = /^\/carriers\/([^/]+)$/.exec(path);
      const profile = /^\/profiles\/(p[0-9a-f]{12})(\/(ussd|delete))?$/.exec(path);
      const download = /^\/profiles\/downloads\/([0-9a-f-]{36})$/.exec(path);
      const lease = /^\/leases\/([0-9a-f-]{36})(\/code)?$/.exec(path);
      const retention = /^\/retention\/(p[0-9a-f]{12})\/run$/.exec(path);
      try {
        // The container health check: the process answers. Never touches the modem.
        if (method === 'GET' && path === '/health') return send(response, 200, { ok: true });
        if (method === 'GET' && path === '/hello') return send(response, 200, service.hello());
        if (method === 'GET' && path === '/carriers') return send(response, 200, { carriers: service.carriers() });
        if (carrier) {
          const id = parse(carrierIdSchema, carrier[1]);
          if (method === 'PUT') {
            const input = parse(carrierPutSchema, await body(request));
            return send(response, 200, service.putCarrier(id, input.rule, input.updatedBy));
          }
          if (method === 'DELETE') {
            service.deleteCarrier(id);
            return send(response, 200, { deleted: true });
          }
        }
        if (method === 'GET' && path === '/profiles') return send(response, 200, { profiles: service.profiles() });
        if (method === 'POST' && path === '/profiles/downloads') {
          const input = parse(downloadRequestSchema, await body(request));
          return send(response, 202, service.download(input));
        }
        if (download && method === 'GET') return send(response, 200, service.downloadState(download[1]!));
        if (profile) {
          const id = parse(profileIdSchema, profile[1]);
          const action = profile[3];
          if (method === 'PATCH' && !action) {
            const input = parse(profilePatchSchema, await body(request));
            return send(response, 200, service.patchProfile(id, input));
          }
          if (method === 'POST' && action === 'ussd') {
            const input = parse(ussdRequestSchema, await body(request));
            return send(response, 200, await service.ussd(id, input.code));
          }
          if (method === 'POST' && action === 'delete') {
            const input = parse(profileDeleteSchema, await body(request));
            await service.deleteProfile(id, input.iccidTail, input.updatedBy);
            return send(response, 200, { deleted: true });
          }
        }
        if (method === 'POST' && path === '/leases') {
          const input = parse(leaseRequestSchema, await body(request));
          return send(response, 202, service.requestLease(input.number, input.purpose, input.ttlMs));
        }
        if (lease) {
          const [, id, code] = lease;
          if (method === 'GET' && code) return send(response, 200, service.collectCode(id!));
          if (method === 'GET' && !code) return send(response, 200, service.lease(id!));
          if (method === 'DELETE' && !code) return send(response, 200, service.releaseLease(id!));
        }
        if (method === 'GET' && path === '/messages') {
          const profileId = url.searchParams.get('profileId');
          return send(response, 200, { messages: service.messages(profileId ? parse(profileIdSchema, profileId) : null, intParam(url, 'limit', 50, 500)) });
        }
        if (method === 'GET' && path === '/calls') {
          const profileId = url.searchParams.get('profileId');
          return send(response, 200, { calls: service.calls(profileId ? parse(profileIdSchema, profileId) : null, intParam(url, 'limit', 50, 500)) });
        }
        if (method === 'GET' && path === '/events') return send(response, 200, { events: service.events(intParam(url, 'since', 0, Number.MAX_SAFE_INTEGER), intParam(url, 'limit', 200, 500)) });
        if (retention && method === 'POST') {
          const id = parse(profileIdSchema, retention[1]);
          const input = parse(retentionRunSchema, await body(request));
          const before = service.profiles().find((p) => p.id === id);
          if (!before) throw new ServiceError(404, 'no-profile', 'No such profile.');
          service.visit(id, input.force).catch(() => undefined);
          return send(response, 202, before);
        }
        send(response, 404, { error: 'not-found', message: `No route ${method} ${path.replace(/\d{6,}/g, '<n>')}.` });
      } catch (error) {
        if (error instanceof ServiceError) return send(response, error.status, { error: error.code, message: error.message });
        service.store.journal('request', 'error', `${method} ${path}: ${(error as Error).message}`);
        send(response, 500, { error: 'internal', message: 'The telephony sidecar could not complete the request.' });
      }
    })();
  });
}

/** Listens on a Unix socket readable and writable by the owner and the console's group only. */
export async function listen(server: Server, socketPath: string): Promise<void> {
  if (existsSync(socketPath)) unlinkSync(socketPath);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o660);
}
