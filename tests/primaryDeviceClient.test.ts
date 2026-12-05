import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PrimaryDeviceClient,
  PrimaryDeviceRequestError,
  PrimaryDeviceUnavailableError,
  primaryDeviceNumber
} from '../src/platform/primaryDevice/client';

let server: Server | null = null;
let dir: string | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

async function sidecar(handler: (request: IncomingMessage, body: string) => { status: number; body: unknown }): Promise<string> {
  dir = mkdtempSync(path.join(tmpdir(), 'primary-device-client-'));
  const socket = path.join(dir, 'primary-device.sock');
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const answer = handler(request, body);
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(socket, resolve));
  return socket;
}

describe('PrimaryDeviceClient', () => {
  it('is off unless the install names a socket', () => {
    expect(PrimaryDeviceClient.fromEnv({})).toBeNull();
    expect(PrimaryDeviceClient.fromEnv({ WABP_PRIMARY_DEVICE_SOCKET: ' ' })).toBeNull();
    expect(PrimaryDeviceClient.fromEnv({ WABP_PRIMARY_DEVICE_SOCKET: '/run/wabp-primary-device/primary-device.sock' })).toBeInstanceOf(PrimaryDeviceClient);
  });

  it('sends the number and code only in the body', async () => {
    const seen: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];
    const socket = await sidecar((request, body) => {
      seen.push({ method: request.method, url: request.url, body });
      return { status: 200, body: { result: 'entered', linkedDevices: 3 } };
    });

    await expect(new PrimaryDeviceClient(socket).linkCode('351912345678', 'ABCD1234')).resolves.toEqual({ result: 'entered', linkedDevices: 3 });
    expect(seen).toEqual([{ method: 'POST', url: '/link-code', body: JSON.stringify({ number: '351912345678', code: 'ABCD1234' }) }]);
  });

  it('maps sidecar errors and protocol mismatches', async () => {
    const socket = await sidecar((request) => request.url === '/registrations'
      ? { status: 409, body: { error: 'no-slot', message: 'Every slot on the primary device is in use.' } }
      : { status: 200, body: { protocols: [9], revision: 'x', device: { reachable: true, booted: true, androidUsers: [], whatsappVersion: null }, busy: false } });
    const client = new PrimaryDeviceClient(socket);

    const refused = await client.register('351912345678', 'New bot').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PrimaryDeviceRequestError);
    expect(refused).toMatchObject({ status: 409, code: 'no-slot' });
    await expect(client.hello()).rejects.toBeInstanceOf(PrimaryDeviceUnavailableError);
  });

  it('reports a missing sidecar as unavailable', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'primary-device-client-'));
    const error = await new PrimaryDeviceClient(path.join(dir, 'missing.sock')).inventory().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PrimaryDeviceUnavailableError);
  });

  it('reads stored phone numbers as E.164 digits', () => {
    expect(primaryDeviceNumber('+351 912 345 678')).toBe('351912345678');
    expect(primaryDeviceNumber('351912345678')).toBe('351912345678');
    expect(primaryDeviceNumber('12')).toBeNull();
    expect(primaryDeviceNumber(null)).toBeNull();
  });
});
