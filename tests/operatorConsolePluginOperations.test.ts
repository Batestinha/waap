import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperatorConsoleAuth } from '../src/platform/operatorConsole/auth';
import { loadOperatorConsoleConfig, OPERATOR_CONSOLE_SESSION_URL } from '../src/platform/operatorConsole/config';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';

const OWNER = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const ORIGIN = 'https://waap.topomare.de';
const SESSION = 's'.repeat(43);
const CSRF = 'c'.repeat(43);
const dirs: string[] = [];

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function server(pluginOperation: (input: unknown, runtime: unknown) => Promise<unknown>, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-plugin-operations-'));
  dirs.push(dir);
  const config = loadOperatorConsoleConfig({ repoRoot: dir, env: {
    OPERATOR_CONSOLE_HOST: '127.0.0.1', TOPOMARE_OPERATOR_CONSOLE_ORIGIN: ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: OWNER, TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL
  } as NodeJS.ProcessEnv });
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
    schemaVersion: 1, applicationKey: 'operator-console', origin: ORIGIN, topomareUserId: OWNER,
    authorizationKind: 'owner', accountStatus: 'ACTIVE', permissions: { launch: true, full: true }
  }), { status: 200, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' } })) as unknown as typeof fetch;
  return createOperatorConsoleServer({
    config, auth: new OperatorConsoleAuth(config, fetchImpl),
    registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
    accountRuntimes: {} as never, operations: { pluginOperation, ...extra } as never
  });
}

const headers = {
  host: new URL(ORIGIN).host, origin: ORIGIN,
  cookie: `__Host-topomare-session=${SESSION}; __Host-topomare-csrf=${CSRF}`, 'x-topomare-csrf': CSRF
};
const base = '/api/v1/plugins/fixture.garden/scope-1/operations';

describe('the shared plugin operation route', () => {
  it('passes any plugin operation by name: query fields, the POST body and the path scope, keeping the runtime', async () => {
    const pluginOperation = vi.fn(async (input: unknown, _runtime: unknown) => ({ ok: input }));
    const app = server(pluginOperation);
    const read = await app.inject({ method: 'GET', url: `${base}/gardenState?operation=inspect&runtimeBindingId=binding-1`, headers });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ ok: { pluginId: 'fixture.garden', operation: 'gardenState', access: 'read',
      payload: { operation: 'inspect', unitId: 'scope-1', runtimeBindingId: 'binding-1' } } });
    // Ids declared in the endpoint's query (`?bedId=:bedId`) join the body; the runtime may come in the body.
    const write = await app.inject({ method: 'POST', url: `${base}/water?bedId=bed-7`, headers, payload: { litres: 2, runtimeBindingId: 'binding-1' } });
    expect(write.statusCode).toBe(200);
    expect(write.json()).toEqual({ ok: { pluginId: 'fixture.garden', operation: 'water',
      payload: { bedId: 'bed-7', litres: 2, unitId: 'scope-1', runtimeBindingId: 'binding-1' } } });
    // The same route serves another plugin with no host change.
    await app.inject({ method: 'GET', url: '/api/v1/plugins/official.other/scope-2/operations/list?runtimeBindingId=binding-1', headers });
    expect(pluginOperation.mock.calls.map(call => call[1])).toEqual(Array(3).fill({ runtimeBindingId: 'binding-1' }));
    expect(pluginOperation.mock.calls[2]![0]).toMatchObject({ pluginId: 'official.other', operation: 'list', payload: { unitId: 'scope-2' } });
    await app.close();
  });

  it('refuses bad names, a second scope, a missing runtime or a non-object body before reaching the plugin', async () => {
    const pluginOperation = vi.fn(async () => ({}));
    const app = server(pluginOperation);
    for (const request of [
      { method: 'GET' as const, url: `${base}/x.y?runtimeBindingId=b` },
      { method: 'GET' as const, url: '/api/v1/plugins/Bad_Id/scope-1/operations/x?runtimeBindingId=b' },
      { method: 'GET' as const, url: `${base}/gardenState` },
      { method: 'GET' as const, url: `${base}/gardenState?runtimeBindingId=b&unitId=other` },
      { method: 'POST' as const, url: `${base}/water?runtimeBindingId=b`, payload: { unitId: 'other' } },
      { method: 'POST' as const, url: `${base}/water?runtimeBindingId=b`, payload: [1, 2] },
      { method: 'POST' as const, url: `${base}/water?runtimeBindingId=b&bedId=1`, payload: { bedId: '2' } },
      { method: 'POST' as const, url: `${base}/water`, payload: { litres: 2 } }
    ]) {
      const response = await app.inject({ ...request, headers });
      expect(response.statusCode, request.url).toBe(400);
    }
    expect(pluginOperation).not.toHaveBeenCalled();
    expect([401, 403]).toContain((await app.inject({ method: 'POST', url: `${base}/water?runtimeBindingId=b`,
      headers: { host: headers.host }, payload: {} })).statusCode);
    expect(pluginOperation).not.toHaveBeenCalled();
    await app.close();
  });

  it('serves every plugin through the shared route; the per-plugin routes are gone, the calendar feed stays', async () => {
    const pluginOperation = vi.fn(async () => ({ generic: true }));
    const full = server(pluginOperation, { pluginCalendarSubscriptionDocument: vi.fn(async () => ({ filename: 'events.ics', mimeType: 'text/calendar', body: 'BEGIN:VCALENDAR' })) });
    const get = async (url: string) => full.inject({ method: 'GET', url: `${url}${url.includes('?') ? '&' : '?'}runtimeBindingId=binding-1`, headers });
    for (const old of ['/api/v1/plugins/official.onboarding/scope-1/members', '/api/v1/plugins/official.community-events/events/scope-1',
      '/api/v1/plugins/official.send-group-history/scope-1/preparation', '/api/v1/plugins/official.sticker-thief/scope-1/stickers']) {
      expect((await get(old)).statusCode, old).toBe(404);
    }
    expect(pluginOperation).not.toHaveBeenCalled();
    expect((await get('/api/v1/plugins/official.community-events/scope-1/operations/officialEventsForUnit')).json()).toEqual({ generic: true });
    expect((await get('/api/v1/plugins/official.community-events/calendar/binding-1/scope-1/events.ics?token=t')).statusCode).not.toBe(404);
    await full.close();
  });
});
