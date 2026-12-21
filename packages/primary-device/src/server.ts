import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  inventorySchema,
  linkCodeRequestSchema,
  linkedDevicesSchema,
  numberSchema,
  slotKeySchema,
  registrationCodeSchema,
  registrationPinSchema,
  registrationRequestSchema,
  viewportChatRequestSchema,
  viewportControlRequestSchema,
  viewportDisplayRequestSchema,
  viewportInputRequestSchema,
  viewportOpenRequestSchema
} from '../../primary-device-protocol/src';
import type { GraphicsWatch } from './graphics';
import { PrimaryDeviceService, ServiceError } from './service';
import { Viewport, ViewportError } from './viewport';

const MAX_BODY = 16 * 1024;
/** Viewport input may carry pasted text. */
const MAX_INPUT_BODY = 160 * 1024;

async function body(request: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ServiceError(413, 'too-large', 'The request body is too large.');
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

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  // Never echo the input back: it may hold a code or a number.
  if (!result.success) throw new ServiceError(400, 'invalid', `Invalid request: ${result.error.issues.map((i) => i.path.join('.') || 'body').join(', ')}.`);
  return result.data;
}

export function createPrimaryDeviceServer(service: PrimaryDeviceService, viewport?: Viewport, graphics?: Pick<GraphicsWatch, 'status'>): Server {
  return createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://primary-device');
      const path = url.pathname;
      const method = request.method ?? 'GET';
      const registration = /^\/registrations\/([0-9a-f-]{36})(\/(code|pin|cancel))?$/.exec(path);
      const viewportFiles = /^\/viewport\/sessions\/([0-9a-f-]{36})\/files(?:\/(begin|finish|end|upload|download))?$/.exec(path);
      const viewportSession = /^\/viewport\/sessions\/([0-9a-f-]{36})(\/(control|input|stream|display|chat))?$/.exec(path);
      try {
        // The container health check: the process answers. Never touches the device.
        if (method === 'GET' && path === '/health') return send(response, 200, { ok: true });
        if (method === 'GET' && path === '/hello') return send(response, 200, await service.hello());
        // For the host's wabp-primary-graphics-watch (graphics.ts); the console does not read it.
        if (graphics && method === 'GET' && path === '/graphics') return send(response, 200, graphics.status());
        if (method === 'GET' && path === '/inventory') return send(response, 200, inventorySchema.parse({ slots: service.inventorySlots() }));
        if (method === 'POST' && path === '/inventory/verify') return send(response, 200, { slots: await service.verifyInventory() });
        if (method === 'POST' && path === '/inventory/reclaim-moved') {
          const reference = z.object({
            source: slotKeySchema, destination: slotKeySchema, number: numberSchema, checkedAt: z.string().datetime()
          }).strict();
          const input = parse(z.union([
            reference.extend({ deleteLocalChats: z.literal(true) }),
            reference.extend({ confirmEmptyOnly: z.literal(true) })
          ]), await body(request));
          return send(response, 200, await service.reclaimMoved(input));
        }
        if (method === 'POST' && path === '/link-code') {
          const input = parse(linkCodeRequestSchema, await body(request));
          return send(response, 200, await service.linkCode(input.number, input.code));
        }
        if (method === 'POST' && path === '/linked-devices') {
          const input = parse(z.object({ number: numberSchema }).strict(), await body(request));
          const devices = await service.linkedDevices(input.number);
          return send(response, 200, linkedDevicesSchema.parse({ number: input.number, devices }));
        }
        if (method === 'POST' && path === '/registrations') {
          const input = parse(registrationRequestSchema, await body(request));
          return send(response, 202, service.register(input.number, input.displayName, input.slot, input.app));
        }
        if (registration) {
          const [, id, , action] = registration;
          if (method === 'GET' && !action) return send(response, 200, service.registration(id!));
          if (method === 'POST' && action === 'code') {
            const input = parse(registrationCodeSchema, await body(request));
            return send(response, 200, await service.submitCode(id!, input.code));
          }
          if (method === 'POST' && action === 'pin') {
            const input = parse(registrationPinSchema, await body(request));
            return send(response, 200, await service.submitPin(id!, input.pin));
          }
          if (method === 'POST' && action === 'cancel') return send(response, 200, service.cancel(id!));
        }
        if (viewport && method === 'GET' && path === '/viewport') {
          const status = url.searchParams.get('density') === '1' ? await viewport.statusWithDensity() : viewport.status();
          return send(response, 200, status);
        }
        if (viewport && method === 'POST' && path === '/viewport/sessions') {
          const input = parse(viewportOpenRequestSchema, await body(request));
          return send(response, 200, await viewport.open(input.number));
        }
        if (viewport?.files && viewportFiles) {
          const [, id, action] = viewportFiles;
          if (!id) throw new ViewportError(404, 'not-found', 'Viewer file session unavailable.');
          const { user, app } = viewport.filesAccess(id);
          if (method === 'GET' && !action) {
            viewport.watchLinks(id);
            return send(response, 200, await viewport.files.list(id, user, app));
          }
          if (method === 'POST' && action === 'begin') return send(response, 200, await viewport.files.begin(id, user, app));
          if (method === 'POST' && action === 'end') {
            await viewport.files.close(id);
            return send(response, 200, { accepted: true });
          }
          if (method === 'POST' && action === 'upload') {
            const input = parse(z.object({ batch: z.string().uuid(), name: z.string().min(1).max(512) }),
              { batch: url.searchParams.get('batch'), name: url.searchParams.get('name') });
            await viewport.files.upload(id, user, input.batch, input.name, request);
            return send(response, 200, { accepted: true });
          }
          if (method === 'POST' && action === 'finish') {
            const input = parse(z.object({ batch: z.string().uuid(), cancel: z.boolean() }), await body(request));
            await viewport.files.finish(id, user, input.batch, input.cancel);
            return send(response, 200, { accepted: true });
          }
          if (method === 'GET' && action === 'download') {
            const fileId = parse(z.string().uuid(), url.searchParams.get('id'));
            // Check the transfer is still in the active Android profile before opening its bytes.
            const file = (await viewport.files.list(id, user, app)).find(item => item.id === fileId);
            if (!file) throw new ViewportError(404, 'not-found', 'Viewer file unavailable.');
            response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
            await viewport.files.download(id, user, fileId, response);
            return;
          }
        }
        if (viewport && viewportSession) {
          const [, id, , action] = viewportSession;
          if (method === 'GET' && !action) return send(response, 200, viewport.get(id!));
          if (method === 'DELETE' && !action) return send(response, 200, viewport.close(id!));
          if (method === 'GET' && action === 'stream') return viewport.attach(id!, response);
          if (method === 'POST' && action === 'control') {
            const input = parse(viewportControlRequestSchema, await body(request));
            return send(response, 200, await viewport.control(id!, input.control));
          }
          if (method === 'POST' && action === 'chat') {
            const input = parse(viewportChatRequestSchema, await body(request));
            return send(response, 200, await viewport.openChat(id!, input));
          }
          if (method === 'POST' && action === 'input') {
            const input = parse(viewportInputRequestSchema, await body(request, MAX_INPUT_BODY));
            return send(response, 200, await viewport.input(id!, input.events));
          }
          if (method === 'POST' && action === 'display') {
            const input = parse(viewportDisplayRequestSchema, await body(request));
            return send(response, 200, viewport.setDisplay(id!, input));
          }
        }
        send(response, 404, { error: 'not-found', message: `No route ${method} ${path.replace(/\d{6,}/g, '<n>')}.` });
      } catch (error) {
        if (response.headersSent || response.destroyed) { response.destroy(); return; }
        if (error instanceof ServiceError || error instanceof ViewportError) return send(response, error.status, { error: error.code, message: error.message });
        service.journal('request', 'error', `${method} ${path}: ${(error as Error).message}`);
        send(response, 500, { error: 'internal', message: 'The primary device could not complete the step.' });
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
