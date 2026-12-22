import { Agent, createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  createOperatorConsoleCentralFetch,
  OperatorConsoleAuth
} from '../src/platform/operatorConsole/auth';
import {
  loadOperatorConsoleConfig,
  OPERATOR_CONSOLE_SESSION_URL
} from '../src/platform/operatorConsole/config';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { OperatorAppearanceService } from '../src/platform/operatorConsole/appearance';

const canonicalOrigin = 'https://waap.topomare.de';
const tailscaleOrigin = 'https://wa-bot-operator-console.example.ts.net';
const ownerUserId = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const sessionToken = 's'.repeat(43);
const csrfToken = 'c'.repeat(43);

describe('operator-console central authorization boundary', () => {
  it('brokers Hub navigation and CSRF-protected shared logout without credentials in the URL', async () => {
    const logoutUrl = 'https://auth.example.test/realms/test/protocol/openid-connect/logout?client_id=wabp&post_logout_redirect_uri=https%3A%2F%2Fhub.example.test%2Fsigned-out';
    const central = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/auth/hub') return responseWithCookies(302, 'https://hub.example.test/', []);
      expect(url.pathname).toBe('/v1/auth/logout/workspace');
      expect(new Headers(init?.headers).get('x-topomare-csrf')).toBe(csrfToken);
      return new Response(JSON.stringify({ logoutUrl }), { headers: { 'content-type': 'application/json' } });
    });
    const server = testServer(testConfig(), central as typeof fetch);
    const hub = await server.inject({ url: '/api/v1/auth/hub', headers: { host: new URL(canonicalOrigin).host } });
    expect(hub.statusCode).toBe(302); expect(hub.headers.location).toBe('https://hub.example.test/');
    const missingCsrf = await server.inject({ method: 'POST', url: '/api/v1/auth/logout/workspace', headers: { host: new URL(canonicalOrigin).host, origin: canonicalOrigin } });
    expect(missingCsrf.statusCode).toBe(403); expect(central).toHaveBeenCalledTimes(1);
    const logout = await server.inject({ method: 'POST', url: '/api/v1/auth/logout/workspace', headers: authenticatedHeaders(canonicalOrigin) });
    expect(logout.statusCode).toBe(200); expect(logout.json()).toEqual({ logoutUrl });
    const notification = await server.inject({ method: 'POST', url: '/api/v1/auth/backchannel-logout', headers: { host: new URL(canonicalOrigin).host } });
    expect(notification.statusCode).not.toBe(200); expect(central).toHaveBeenCalledTimes(2);
    await server.close();
  });

  it('refuses requests outside the exact internal route, method, and header contract', async () => {
    const centralFetch = createOperatorConsoleCentralFetch();

    await expect(centralFetch(
      'https://topomare-central-api:3200/v1/integrations/operator-console/session',
      { method: 'GET', headers: { host: new URL(canonicalOrigin).host } }
    )).rejects.toThrow(/outside the Central browser-control contract/u);
    await expect(centralFetch(OPERATOR_CONSOLE_SESSION_URL, {
      method: 'POST',
      headers: { host: new URL(canonicalOrigin).host }
    })).rejects.toThrow(/outside the Central browser-control contract/u);
    await expect(centralFetch(OPERATOR_CONSOLE_SESSION_URL, {
      method: 'GET',
      headers: {
        authorization: 'Bearer must-not-cross-this-boundary',
        host: new URL(canonicalOrigin).host
      }
    })).rejects.toThrow(/unsupported Central request header authorization/u);
  });

  it('proxies only a verified browser session through the appearance routes', async () => {
    const appearanceToken = 'p'.repeat(43);
    const handler = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-topomare-appearance-proxy')).toBe(appearanceToken);
      expect(headers.get('cookie')).toContain(`__Host-topomare-session=${sessionToken}`);
      expect(headers.has('x-topomare-user-id')).toBe(false);
      expect(init?.body).toBe(JSON.stringify({ theme: "light" }));
      return Response.json({ theme: 'light', density: 'compact', extraPresentationField: true });
    });
    const appearance = new OperatorAppearanceService({} as never, {
      centralSessionUrl: OPERATOR_CONSOLE_SESSION_URL, proxyToken: appearanceToken, fetch: handler
    });
    const server = testServer(testConfig(), async () => projectionResponse(canonicalOrigin), Date.now, undefined, undefined, appearance);
    const path = '/api/v1/operator-console/appearance';
    const headers = { ...authenticatedHeaders(canonicalOrigin), 'content-type': 'application/json' };
    try {
      expect((await server.inject({ method: 'PATCH', url: `${path}/desktop`, headers: { host: headers.host, origin: canonicalOrigin }, payload: { theme: "light" } })).statusCode).toBe(401);
      expect((await server.inject({ method: 'PATCH', url: `${path}/phone`, headers, payload: { density: 'compact' } })).statusCode).toBe(400);
      expect((await server.inject({ method: 'PATCH', url: `${path}/desktop`, headers, payload: { userId: 'other', theme: "light" } })).statusCode).toBe(400);
      expect((await server.inject({ method: 'PATCH', url: `${path}/desktop`, headers, payload: { theme: 'a'.repeat(600) } })).statusCode).toBe(413);
      expect(handler).not.toHaveBeenCalled();
      const saved = await server.inject({ method: 'PATCH', url: `${path}/desktop`,
        headers: { ...headers, 'x-topomare-appearance-proxy': 'browser-value', 'x-topomare-user-id': 'other' }, payload: { theme: "light" } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ theme: 'light', density: 'compact' });
      expect(handler).toHaveBeenCalledOnce();
      expect(new URL(String(handler.mock.calls[0]?.[0])).pathname).toBe('/v1/auth/appearance/desktop');
      await expect(createOperatorConsoleCentralFetch()(OPERATOR_CONSOLE_SESSION_URL, { headers: {
        'x-topomare-appearance-proxy': appearanceToken
      } })).rejects.toThrow(/unsupported Central request header/u);
    } finally { await server.close(); }
  });

  it('uses the one exact internal control URL over a real HTTP wire', async () => {
    const observed: Array<{
      method: string | undefined;
      url: string | undefined;
      host: string | undefined;
      cookie: string | undefined;
      origin: string | undefined;
      csrf: string | undefined;
    }> = [];
    const central = createServer((request, response) => {
      observed.push({
        method: request.method,
        url: request.url,
        host: request.headers.host,
        cookie: request.headers.cookie,
        origin: request.headers.origin,
        csrf: request.headers['x-topomare-csrf'] as string | undefined
      });
      const target = new URL(request.url ?? '/', 'http://wire.invalid');
      if (target.pathname === '/v1/auth/login') {
        response.writeHead(302, {
          location: 'https://auth.topomare.de/realms/topomare/protocol/openid-connect/auth',
          'set-cookie': `__Host-topomare-login=${'l'.repeat(43)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
        });
        response.end();
        return;
      }
      if (target.pathname === '/v1/auth/callback') {
        response.writeHead(302, {
          location: '/runtime',
          'set-cookie': [
            '__Host-topomare-login=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
            `__Host-topomare-session=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200`,
            `__Host-topomare-csrf=${csrfToken}; Path=/; Secure; SameSite=Lax; Max-Age=43200`
          ]
        });
        response.end();
        return;
      }
      if (target.pathname === '/v1/integrations/operator-console/session') {
        const origin = request.headers.host === new URL(canonicalOrigin).host
          ? canonicalOrigin
          : canonicalOrigin;
        const body = JSON.stringify(projectionPayload(origin));
        response.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        });
        response.end(body);
        return;
      }
      if (target.pathname === '/v1/auth/logout') {
        response.writeHead(204, {
          'set-cookie': [
            '__Host-topomare-session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
            '__Host-topomare-csrf=; Path=/; Secure; SameSite=Lax; Max-Age=0'
          ]
        });
        response.end();
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      central.once('error', reject);
      central.listen(0, '127.0.0.1', resolve);
    });
    const address = central.address() as AddressInfo;
    const wireAgent = new Agent({ keepAlive: false });
    wireAgent.createConnection = () => connect({ host: '127.0.0.1', port: address.port });
    const wireFetch = createOperatorConsoleCentralFetch({ agent: wireAgent });
    const server = testServer(testConfig(), wireFetch);
    const host = new URL(canonicalOrigin).host;

    try {
      const login = await server.inject({
        method: 'GET',
        url: '/api/v1/auth/login?returnTo=%2Fruntime',
        headers: { host, origin: canonicalOrigin, 'sec-fetch-site': 'same-origin' }
      });
      const callback = await server.inject({
        method: 'GET',
        url: '/api/v1/auth/callback?state=state-1&code=code-1',
        headers: {
          host,
          cookie: `__Host-topomare-login=${'l'.repeat(43)}`,
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document'
        }
      });
      const session = await server.inject({
        method: 'GET',
        url: '/api/v1/operator-console/session',
        headers: authenticatedHeaders(canonicalOrigin)
      });
      const logout = await server.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: authenticatedHeaders(canonicalOrigin)
      });

      expect(observed.map(({ method, url }) => `${method} ${url}`)).toEqual([
        'GET /v1/auth/login?returnTo=%2Fruntime',
        'GET /v1/auth/callback?state=state-1&code=code-1',
        'GET /v1/integrations/operator-console/session',
        'POST /v1/auth/logout'
      ]);
      expect(observed.every((request) => request.host === host)).toBe(true);
      expect(observed[0]).toMatchObject({ cookie: undefined, origin: undefined, csrf: undefined });
      expect(observed[1]?.cookie).toBe(`__Host-topomare-login=${'l'.repeat(43)}`);
      expect(observed[2]?.cookie).toBe(`__Host-topomare-session=${sessionToken}`);
      expect(observed[3]).toMatchObject({
        cookie: `__Host-topomare-session=${sessionToken}; __Host-topomare-csrf=${csrfToken}`,
        origin: canonicalOrigin,
        csrf: csrfToken
      });
      expect([login.statusCode, callback.statusCode, session.statusCode, logout.statusCode])
        .toEqual([302, 302, 200, 204]);
      expect(session.json()).toMatchObject({
        origin: canonicalOrigin,
        topomareUserId: ownerUserId
      });
    } finally {
      await server.close();
      wireAgent.destroy();
      central.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        central.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('forwards only the host-bound session and accepts the exact strict projection', async () => {
    const config = testConfig();
    const projectionFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('host')).toBe('waap.topomare.de');
      expect(headers.get('cookie')).toBe(`__Host-topomare-session=${sessionToken}`);
      expect(headers.get('cookie')).not.toContain('topomare-csrf');
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
      return projectionResponse(canonicalOrigin);
    });
    const server = testServer(config, projectionFetch as typeof fetch);

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/session',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      schemaVersion: 1,
      applicationKey: 'operator-console',
      origin: canonicalOrigin,
      topomareUserId: ownerUserId,
      provider: 'topomare-session',
      operatorId: ownerUserId,
      displayName: 'Topomare owner',
      authorizationKind: 'owner',
      accountStatus: 'ACTIVE',
      permissions: { launch: true, full: true }
    });
    expect(projectionFetch).toHaveBeenCalledTimes(1);
  });

  it('accepts a centrally authorized machine-E2E projection without treating it as the human owner', async () => {
    const machineUserId = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2b';
    const projectionFetch = vi.fn(async () => new Response(JSON.stringify({
      ...projectionPayload(canonicalOrigin),
      topomareUserId: machineUserId,
      authorizationKind: 'machine-e2e'
    }), {
      status: 200,
      headers: { 'cache-control': 'no-store', 'content-type': 'application/json' }
    }));
    const server = testServer(testConfig(), projectionFetch as typeof fetch);

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/session',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      topomareUserId: machineUserId,
      authorizationKind: 'machine-e2e'
    });
  });

  it('uses the signed-in operator for composer drafts and requires CSRF for preview requests', async () => {
    const config = testConfig();
    const read = vi.fn(async () => ({ stored: null }));
    const save = vi.fn(async () => ({ accepted: true }));
    const inbox = vi.fn(async () => ({ items: [] }));
    const server = createOperatorConsoleServer({
      config, auth: new OperatorConsoleAuth(config, async () => projectionResponse(canonicalOrigin)),
      registry: { registerRoutes: vi.fn() } as never,
      controlCatalog: { getActionDescriptor: vi.fn() } as never,
      accountRuntimes: {} as never,
      operations: { operatorComposerDraft: read, saveOperatorComposerDraft: save, executeOperatorConsoleAction: inbox } as never
    });
    try {
      const draftPath = '/api/v1/whatsapp/composer-draft';
      const previewPath = '/api/v1/whatsapp/link-preview';
      const headers = authenticatedHeaders(canonicalOrigin);
      const { 'x-topomare-csrf': _csrf, ...withoutCsrf } = headers;
      const target = { runtimeBindingId: 'binding', chatId: 'group@g.us' };
      const query = new URLSearchParams(target).toString();
      const payload = { ...target, updatedAt: Date.now(), draft: null };
      expect((await server.inject({ url: draftPath + '?' + query, headers: { host: headers.host } })).statusCode).toBe(401);
      expect((await server.inject({ method: 'PUT', url: draftPath, headers: withoutCsrf, payload })).statusCode).toBe(403);
      expect(read).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      const result = await server.inject({ url: draftPath + '?' + query, headers });
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.json()).toEqual({ stored: null });
      expect(read).toHaveBeenCalledWith(target, ownerUserId);
      expect((await server.inject({ method: 'PUT', url: draftPath, headers, payload })).statusCode).toBe(200);
      expect(save).toHaveBeenCalledWith(payload, ownerUserId);
      const inboxPayload = { crewId: 'crew' };
      await server.inject({ method: 'POST', url: '/api/v1/operator-console/actions/crew.inbox', headers, payload: inboxPayload });
      expect(inbox).toHaveBeenCalledWith('crew.inbox', inboxPayload, ownerUserId);
      const preview = { url: 'https://127.0.0.1/' };
      expect((await server.inject({ method: 'POST', url: previewPath, headers: withoutCsrf, payload: preview })).statusCode).toBe(403);
      expect((await server.inject({ method: 'POST', url: previewPath, headers, payload: preview })).json()).toEqual({ preview: null });
    } finally { await server.close(); }
  });

  it('requires an operator session and CSRF token to change scope personality', async () => {
    const config = testConfig();
    const state = vi.fn(async () => ({ groups: [] }));
    const evidence = vi.fn(async () => ({ entries: [], total: 0, next: null }));
    const preview = vi.fn(async () => ({ examples: [] }));
    const update = vi.fn(async () => ({ mode: 'REVIEW' }));
    const server = createOperatorConsoleServer({
      config, auth: new OperatorConsoleAuth(config, async () => projectionResponse(canonicalOrigin)),
      accountRuntimes: {} as never, operations: { assistantPersonality: { state, update, preview, evidence } } as never,
      registry: { registerRoutes: vi.fn() } as never
    });
    const url = '/api/v1/plugins/official.nl-assistant/scope-1/personality?runtimeBindingId=runtime-1';
    const headers = authenticatedHeaders(canonicalOrigin);
    const { 'x-topomare-csrf': _, ...withoutCsrf } = headers;
    const payload = { expected: null, unitId: 'scope-1', botIdentityId: 'bot', mode: 'REVIEW' };
    try {
      expect((await server.inject({ url, headers: { host: headers.host! } })).statusCode).toBe(401);
      expect((await server.inject({ url, headers })).statusCode).toBe(200);
      const evidenceUrl = url + '&practice=worked_example&profileId=current';
      expect((await server.inject({ url: evidenceUrl, headers: { host: headers.host! } })).statusCode).toBe(401);
      const page = await server.inject({ url: evidenceUrl, headers });
      expect(page.statusCode).toBe(200);
      expect(page.headers['cache-control']).toContain('no-store');
      expect(evidence).toHaveBeenCalledWith({ runtimeBindingId: 'runtime-1', unitId: 'scope-1' },
        expect.objectContaining({ practice: 'worked_example', profileId: 'current' }));
      expect((await server.inject({ method: 'PATCH', url, headers: withoutCsrf, payload })).statusCode).toBe(403);
      expect((await server.inject({ method: 'PATCH', url, headers, payload })).statusCode).toBe(200);
      expect((await server.inject({ method: 'POST', url, headers: withoutCsrf, payload })).statusCode).toBe(403);
      expect((await server.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(200);
      expect(preview).toHaveBeenCalledWith({ runtimeBindingId: 'runtime-1', unitId: 'scope-1' }, payload);
      expect(update).toHaveBeenCalledOnce();
      expect(update).toHaveBeenCalledWith({ runtimeBindingId: 'runtime-1', unitId: 'scope-1' }, payload, ownerUserId);
    } finally { await server.close(); }
  });

  it('confines the browser reader to GET role and plugin catalog projections', async () => {
    const projectionFetch = vi.fn(async () => new Response(JSON.stringify({
      ...projectionPayload(canonicalOrigin), authorizationKind: 'machine-e2e',
      topomareUserId: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2c', permissions: { launch: true, full: false }
    }), { status: 200, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' } }));
    const page = (path: string) => ({ id: path, path, title: path, navLabel: path, apiPath: '/api/v1/permissions', renderer: 'permissions', order: 1 });
    const fixture = {
      manifest: { generatedAt: '', product: { name: 'waap', version: '1' }, frontend: { buildId: null, stale: false },
        remote: { enabled: true, mode: 'private' }, modules: [
          { id: 'access', title: 'Access', description: '', navOrder: 1, permissions: ['operator_console.read', 'permission.inspect'],
            pages: [page('/bot/access'), page('/secret')], actions: [{ id: 'delete' }] },
          { id: 'plugins', title: 'Plugins', description: '', navOrder: 2, permissions: ['plugin.inspect', 'plugin.remove'],
            pages: [page('/plugins/waaps')], actions: [{ id: 'remove' }] }
        ] },
      runtimeContext: { bots: [{ runtimeBindingId: 'runtime-1', label: 'Bot', running: true,
        whatsAppAccountId: 'secret-account', envFile: '/private/env' }], counts: { total: 1, running: 1 } },
      roles: { roles: [{ name: 'official.community-admin:group-admin', label: 'Group Admin' }],
        permissionCatalog: [{ action: 'plugin.community-admin.moderate' }], assignments: [], overrides: [] },
      pluginStore: { plugins: [{ pluginId: 'official.poll-assistant', name: 'Poll Assistant', version: '1',
        installed: true, category: 'Polling', installedPath: '/private/plugins', sourceUri: 'private-source' }] }
    };
    const server = testServer({ ...testConfig(), machineReadRuntimeBindingId: 'runtime-1' }, projectionFetch as typeof fetch,
      Date.now, undefined, fixture);
    const headers = authenticatedHeaders(canonicalOrigin);
    const manifest = await server.inject({ url: '/api/v1/operator-console/manifest', headers });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.json().modules.flatMap((module: { pages: Array<{ path: string }> }) => module.pages.map((item) => item.path)))
      .toEqual(['/bot/access', '/plugins/waaps']);
    expect(manifest.json().modules.every((module: { actions: unknown[] }) => module.actions.length === 0)).toBe(true);
    const runtime = await server.inject({ url: '/api/v1/runtime-context', headers });
    expect(runtime.json().bots).toEqual([{ runtimeBindingId: 'runtime-1', label: 'Bot', running: true }]);
    expect((await server.inject({ url: '/api/v1/permissions', headers })).statusCode).toBe(403);
    const roles = await server.inject({ url: '/api/v1/permissions?runtimeBindingId=runtime-1', headers });
    expect(roles.json().roles[0].label).toBe('Group Admin');
    const plugins = await server.inject({ url: '/api/v1/plugin-store', headers });
    expect(plugins.json().plugins).toEqual([{ pluginId: 'official.poll-assistant', name: 'Poll Assistant',
      version: '1', installed: true, category: 'Polling' }]);
    for (const path of ['/api/v1/plugins/update-policy', '/api/v1/plugins/update-all']) {
      expect((await server.inject({ method: 'POST', url: path, headers })).statusCode).toBe(403);
    }
    const personalityUrl = '/api/v1/plugins/official.nl-assistant/scope-1/personality?runtimeBindingId=runtime-1';
    expect((await server.inject({ url: personalityUrl, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: 'PATCH', url: personalityUrl, headers, payload: {} })).statusCode).toBe(403);
    expect((await server.inject({ method: 'POST', url: '/api/v1/test-mutation', headers })).statusCode).toBe(403);
    expect((await server.inject({ url: '/api/settings', headers })).statusCode).toBe(403);
    expect((await server.inject({ url: '/api/v1/test-calendar.ics', headers })).statusCode).toBe(403);
    expect((await server.inject({ url: '/api/v1/permissions?runtimeBindingId=other', headers })).statusCode).toBe(403);
    await server.close();
  });

  it('revalidates each request and rejects revocation immediately without a cached projection', async () => {
    const projectionFetch = vi.fn(async () => projectionResponse(canonicalOrigin));
    const server = testServer(testConfig(), projectionFetch as typeof fetch);
    const request = { method: 'GET' as const, url: '/api/settings', headers: authenticatedHeaders(canonicalOrigin) };
    const responses = await Promise.all([server.inject(request), server.inject(request), server.inject(request)]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200]);
    expect(projectionFetch).toHaveBeenCalledTimes(3);
    projectionFetch.mockImplementation(async () => new Response('{"error":"session_signed_out"}', { status: 401 }));
    const revoked = await server.inject(request);
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json()).toMatchObject({ code: 'session_signed_out' });
    expect(projectionFetch).toHaveBeenCalledTimes(4);
    await server.close();
  });

  it('never serves an expired projection when Central becomes unavailable', async () => {
    let now = 20_000;
    const projectionFetch = vi.fn()
      .mockResolvedValueOnce(projectionResponse(canonicalOrigin))
      .mockRejectedValueOnce(new Error('central offline'));
    const server = testServer(testConfig(), projectionFetch as typeof fetch, () => now);

    const initial = await server.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    now += 1_001;
    const unavailable = await server.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    await server.close();

    expect(initial.statusCode).toBe(200);
    expect(unavailable.statusCode).toBe(503);
    expect(projectionFetch).toHaveBeenCalledTimes(2);
  });

  it('coalesces identical control reads and bounds value-read concurrency', async () => {
    const descriptors = Array.from({ length: 12 }, (_value, index) => ({ id: `control-${index}`, ui: { widget: 'text' } }));
    let activeReads = 0;
    let maximumActiveReads = 0;
    const listedControlValue = vi.fn(async (descriptor: { id: string }) => {
      activeReads += 1;
      maximumActiveReads = Math.max(maximumActiveReads, activeReads);
      await new Promise<void>((resolve) => setImmediate(resolve));
      activeReads -= 1;
      return { descriptor, value: descriptor.id };
    });
    const controlCatalog = {
      listControls: vi.fn(async () => descriptors),
      listedControlValue,
      createReadSession: vi.fn(() => listedControlValue),
      catalog: vi.fn(async () => ({})),
      search: vi.fn(async () => ({})),
      getActionDescriptor: vi.fn()
    };
    const server = testServer(
      testConfig(),
      vi.fn(async () => projectionResponse(canonicalOrigin)) as typeof fetch,
      Date.now,
      controlCatalog as never
    );
    const request = {
      method: 'GET' as const,
      url: '/api/v1/operator-console/controls?runtimeBindingId=runtime-1&profileId=scope-1',
      headers: authenticatedHeaders(canonicalOrigin)
    };

    const responses = await Promise.all([server.inject(request), server.inject(request)]);
    const cached = await server.inject(request);
    await server.close();

    expect([...responses, cached].map((response) => response.statusCode)).toEqual([200, 200, 200]);
    expect(controlCatalog.listControls).toHaveBeenCalledTimes(1);
    expect(controlCatalog.createReadSession).toHaveBeenCalledExactlyOnceWith({ runtimeBindingId: 'runtime-1', profileId: 'scope-1' });
    expect(listedControlValue).toHaveBeenCalledTimes(descriptors.length);
    expect(maximumActiveReads).toBe(4);
  });

  it('allows another scope to load while one control read is slow, with bounded request concurrency', async () => {
    const releases = new Map<string, () => void>();
    let active = 0;
    let maximum = 0;
    const controlCatalog = {
      listControls: vi.fn(async () => [{ id: 'control', ui: { widget: 'text' } }]),
      createReadSession: vi.fn((query: { profileId: string }) => async (descriptor: unknown) => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise<void>((resolve) => releases.set(query.profileId, resolve));
        active -= 1;
        return { descriptor, value: query.profileId };
      }),
      catalog: vi.fn(async () => ({})), search: vi.fn(async () => ({})), getActionDescriptor: vi.fn()
    };
    const server = testServer(testConfig(), vi.fn(async () => projectionResponse(canonicalOrigin)) as typeof fetch,
      Date.now, controlCatalog as never);
    const get = (profileId: string) => server.inject({ method: 'GET',
      url: '/api/v1/operator-console/controls?runtimeBindingId=runtime-1&profileId=' + profileId,
      headers: authenticatedHeaders(canonicalOrigin) }).then((response) => response);
    const slow = get('slow');
    await vi.waitFor(() => expect(releases.has('slow')).toBe(true));
    const fast = get('fast');
    const queued = get('queued');
    try {
      await vi.waitFor(() => expect(releases.has('fast')).toBe(true));
      expect(releases.has('queued')).toBe(false);
      releases.get('fast')!();
      expect((await fast).statusCode).toBe(200);
      await vi.waitFor(() => expect(releases.has('queued')).toBe(true));
      expect(maximum).toBe(2);
      releases.get('queued')!();
      expect((await queued).statusCode).toBe(200);
      releases.get('slow')!();
      expect((await slow).statusCode).toBe(200);
    } finally {
      for (const release of releases.values()) release();
      await server.close();
    }
  });

  it('reads only the selected plugin controls and keeps their cache separate', async () => {
    const descriptors = [
      { id: 'plugin.vendor.alpha.option', ui: { widget: 'text' }, plane: 'plugin-profile-config', storage: { kind: 'plugin-profile-config', pluginId: 'vendor.alpha' } },
      { id: 'plugin.vendor.alpha.panel', ui: { widget: 'text' }, plane: 'plugin-profile-config', storage: { kind: 'internal' } },
      { id: 'plugin.vendor.beta.option', ui: { widget: 'text' }, plane: 'plugin-profile-config', storage: { kind: 'plugin-profile-config', pluginId: 'vendor.beta' } },
      { id: 'bootstrap.option', ui: { widget: 'text' }, plane: 'compose-bootstrap', storage: { kind: 'compose-env' } }
    ];
    const readControl = vi.fn(async (descriptor) => ({ descriptor }));
    const controlCatalog = {
      listControls: vi.fn(async () => descriptors), createReadSession: vi.fn(() => readControl),
      catalog: vi.fn(async () => ({})), search: vi.fn(async () => ({})), getActionDescriptor: vi.fn()
    };
    const server = testServer(testConfig(), vi.fn(async () => projectionResponse(canonicalOrigin)) as typeof fetch,
      Date.now, controlCatalog as never);
    const get = (pluginId: string) => server.inject({ method: 'GET',
      url: '/api/v1/operator-console/controls?runtimeBindingId=runtime-1&profileId=scope-1&pluginId=' + pluginId,
      headers: authenticatedHeaders(canonicalOrigin) });
    try {
      const alpha = await get('vendor.alpha');
      const beta = await get('vendor.beta');
      const cachedAlpha = await get('vendor.alpha');
      expect([alpha.statusCode, beta.statusCode, cachedAlpha.statusCode]).toEqual([200, 200, 200]);
      expect(alpha.json().controls.map((control: { descriptor: { id: string } }) => control.descriptor.id))
        .toEqual(['plugin.vendor.alpha.option', 'plugin.vendor.alpha.panel']);
      expect(beta.json().controls.map((control: { descriptor: { id: string } }) => control.descriptor.id))
        .toEqual(['plugin.vendor.beta.option']);
      expect(cachedAlpha.json()).toEqual(alpha.json());
      expect(readControl).toHaveBeenCalledTimes(3);
      expect(controlCatalog.listControls).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it('rejects the retired alternate even when legacy bypass variables are present', async () => {
    const config = loadOperatorConsoleConfig({
      repoRoot: process.cwd(),
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1',
        TOPOMARE_OPERATOR_CONSOLE_ORIGIN: canonicalOrigin,
        TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: tailscaleOrigin,
        TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_TRUSTED_NETWORK_BYPASS: 'true',
        TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: ownerUserId,
        TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL
      } as NodeJS.ProcessEnv
    });
    const centralFetch = vi.fn();
    const server = testServer(config, centralFetch as typeof fetch);

    const tailscaleSession = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/session',
      headers: { host: new URL(tailscaleOrigin).host }
    });
    const tailscaleMutation = await server.inject({
      method: 'POST',
      url: '/api/v1/test-mutation',
      headers: {
        host: new URL(tailscaleOrigin).host,
        origin: tailscaleOrigin,
        'sec-fetch-site': 'same-origin'
      }
    });
    const canonicalSession = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/session',
      headers: { host: new URL(canonicalOrigin).host }
    });
    await server.close();

    expect(tailscaleSession.statusCode).toBe(400);

    expect(tailscaleMutation.statusCode).toBe(400);
    expect(canonicalSession.statusCode).toBe(401);
    expect(centralFetch).not.toHaveBeenCalled();
  });

  it.each([canonicalOrigin])(
    'brokers the complete central browser flow on %s without a domain gateway',
    async (origin) => {
      const host = new URL(origin).host;
      const centralFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        expect(headers.get('host')).toBe(host);
        expect(headers.get('authorization')).toBeNull();

        if (url.pathname === '/v1/auth/login') {
          expect(init?.redirect).toBe('manual');
          expect(url.searchParams.get('returnTo')).toBe('/runtime');
          expect(headers.get('cookie')).toBeNull();
          expect(headers.get('origin')).toBeNull();
          expect(headers.get('x-topomare-csrf')).toBeNull();
          return responseWithCookies(302, 'https://accounts.topomare.de/authorize', [
            `__Host-topomare-login=${'l'.repeat(43)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
          ]);
        }
        if (url.pathname === '/v1/auth/callback') {
          expect(init?.redirect).toBe('manual');
          expect(url.searchParams.get('state')).toBe('state-1');
          expect(url.searchParams.get('code')).toBe('code-1');
          expect(headers.get('cookie')).toBe(`__Host-topomare-login=${'l'.repeat(43)}`);
          expect(headers.get('origin')).toBeNull();
          expect(headers.get('x-topomare-csrf')).toBeNull();
          return responseWithCookies(302, '/runtime', [
            '__Host-topomare-login=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
            `__Host-topomare-session=${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200`,
            `__Host-topomare-csrf=${csrfToken}; Path=/; Secure; SameSite=Lax; Max-Age=43200`
          ]);
        }
        if (url.pathname === '/v1/integrations/operator-console/session') {
          expect(init?.redirect).toBe('error');
          expect(headers.get('cookie')).toBe(`__Host-topomare-session=${sessionToken}`);
          return projectionResponse(origin);
        }
        if (url.pathname === '/v1/auth/logout') {
          expect(init?.redirect).toBe('manual');
          expect(headers.get('origin')).toBe(origin);
          expect(headers.get('x-topomare-csrf')).toBe(csrfToken);
          expect(headers.get('cookie')).toBe(
            `__Host-topomare-session=${sessionToken}; __Host-topomare-csrf=${csrfToken}`
          );
          return responseWithCookies(204, null, [
            '__Host-topomare-session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
            '__Host-topomare-csrf=; Path=/; Secure; SameSite=Lax; Max-Age=0'
          ]);
        }
        return new Response('{"error":"not_found"}', { status: 404 });
      });
      const server = testServer(testConfig(), centralFetch as typeof fetch);

      const login = await server.inject({
        method: 'GET',
        url: '/api/v1/auth/login?returnTo=%2Fruntime',
        headers: {
          host,
          origin,
          authorization: 'Bearer must-not-be-forwarded',
          cookie: `unrelated=secret; __Host-topomare-session=${sessionToken}`,
          'sec-fetch-site': 'same-origin'
        }
      });
      expect(login.statusCode).toBe(302);
      expect(login.headers.location).toBe('https://accounts.topomare.de/authorize');
      expect(responseCookieHeaders(login.headers['set-cookie'])).toEqual([
        expect.stringContaining('__Host-topomare-login=')
      ]);

      const callback = await server.inject({
        method: 'GET',
        url: '/api/v1/auth/callback?state=state-1&code=code-1',
        headers: {
          host,
          origin,
          authorization: 'Bearer must-not-be-forwarded',
          cookie: `unrelated=secret; __Host-topomare-login=${'l'.repeat(43)}; __Host-topomare-session=${'x'.repeat(43)}`,
          'x-topomare-csrf': csrfToken,
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document'
        }
      });
      expect(callback.statusCode).toBe(302);
      expect(callback.headers.location).toBe('/runtime');
      expect(responseCookieHeaders(callback.headers['set-cookie'])).toEqual(expect.arrayContaining([
        expect.stringContaining('__Host-topomare-session='),
        expect.stringContaining('__Host-topomare-csrf=')
      ]));

      const session = await server.inject({
        method: 'GET',
        url: '/api/v1/operator-console/session',
        headers: {
          host,
          origin,
          cookie: `__Host-topomare-session=${sessionToken}`
        }
      });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({ origin, topomareUserId: ownerUserId });

      const logout = await server.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: authenticatedHeaders(origin)
      });
      expect(logout.statusCode).toBe(204);
      expect(responseCookieHeaders(logout.headers['set-cookie'])).toEqual(expect.arrayContaining([
        expect.stringContaining('__Host-topomare-session='),
        expect.stringContaining('__Host-topomare-csrf=')
      ]));

      await server.close();
      expect(centralFetch).toHaveBeenCalledTimes(4);
    }
  );

  it('permits only a top-level GET navigation as the callback Fetch Metadata exception', async () => {
    const centralFetch = vi.fn(async () => responseWithCookies(302, '/runtime', []));
    const server = testServer(testConfig(), centralFetch as typeof fetch);

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/auth/callback?state=state-1&code=code-1',
      headers: {
        host: 'waap.topomare.de',
        cookie: `__Host-topomare-login=${'l'.repeat(43)}`,
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty'
      }
    });
    await server.close();

    expect(response.statusCode).toBe(403);
    expect(centralFetch).not.toHaveBeenCalled();
  });

  it('allows a top-level navigation from the landing page to reach static console routing', async () => {
    const centralFetch = vi.fn();
    const server = testServer(testConfig(), centralFetch as typeof fetch);

    const response = await server.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'waap.topomare.de',
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document'
      }
    });
    await server.close();

    expect(response.statusCode).not.toBe(403);
    expect(centralFetch).not.toHaveBeenCalled();
  });

  it('requires local CSRF before forwarding logout and does not expose wrong auth methods', async () => {
    const centralFetch = vi.fn(async () => projectionResponse(canonicalOrigin));
    const server = testServer(testConfig(), centralFetch as typeof fetch);

    const logout = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        host: 'waap.topomare.de',
        origin: canonicalOrigin,
        cookie: `__Host-topomare-session=${sessionToken}`
      }
    });
    const wrongMethod = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login?returnTo=%2F',
      headers: {
        host: 'waap.topomare.de',
        origin: canonicalOrigin
      }
    });
    await server.close();

    expect(logout.statusCode).toBe(403);
    expect(wrongMethod.statusCode).toBe(401);
    expect(centralFetch).not.toHaveBeenCalled();
  });

  it.each([
    `unrelated=value; Path=/; Secure`,
    `__Host-topomare-session=${sessionToken}; Domain=topomare.de; Path=/; Secure`,
    `__Host-topomare-session=${sessionToken}; Path=/console; Secure`,
    `__Host-topomare-session=${sessionToken}; Path=/`,
    `__Host-topomare-session=${sessionToken}; Path=/; Secure; SameSite=None`,
    `__Host-topomare-session=${sessionToken}; Path=/; Secure; SameSite=Lax; SameSite=None`,
    `__Host-topomare-session=${sessionToken}; Path=/; Path=/console; Secure; SameSite=Lax`
  ])('fails closed when central auth returns the unsafe cookie %s', async (cookie) => {
    const centralFetch = vi.fn(async () => responseWithCookies(
      302,
      'https://accounts.topomare.de/authorize',
      [cookie]
    ));
    const server = testServer(testConfig(), centralFetch as typeof fetch);

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/auth/login?returnTo=%2F',
      headers: {
        host: 'waap.topomare.de',
        origin: canonicalOrigin,
        'sec-fetch-site': 'same-origin'
      }
    });
    await server.close();

    expect(response.statusCode).toBe(503);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it.each([
    '/api/settings',
    '/api/v1/health',
    '/api/v1/operator-console/manifest',
    '/api/v1/test-calendar.ics'
  ])('protects %s without an anonymous or query-token path', async (url) => {
    const server = testServer(testConfig(), vi.fn(async () => projectionResponse(canonicalOrigin)) as typeof fetch);
    const response = await server.inject({
      method: 'GET',
      url: `${url}?token=former-admin-token`,
      headers: { host: 'waap.topomare.de' }
    });
    await server.close();

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'Authentication required.' });
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('requires exact host, origin, and central CSRF on mutations', async () => {
    const config = testConfig();
    const server = testServer(config, vi.fn(async () => projectionResponse(canonicalOrigin)) as typeof fetch);
    const request = (headers: Record<string, string>) => server.inject({
      method: 'POST',
      url: '/api/v1/test-mutation',
      headers,
      payload: {}
    });

    expect((await request({
      ...authenticatedHeaders(canonicalOrigin),
      origin: 'https://waap.topomare.de.evil.example'
    })).statusCode).toBe(403);
    expect((await request({
      ...authenticatedHeaders(canonicalOrigin),
      origin: ''
    })).statusCode).toBe(403);
    expect((await request({
      ...authenticatedHeaders(canonicalOrigin),
      'x-topomare-csrf': 'x'.repeat(43)
    })).statusCode).toBe(403);
    expect((await request(authenticatedHeaders(canonicalOrigin))).statusCode).toBe(200);
    expect((await request(authenticatedHeaders(tailscaleOrigin))).statusCode).toBe(400);
    expect((await request({
      ...authenticatedHeaders(canonicalOrigin),
      host: 'waap.topomare.de.evil.example'
    })).statusCode).toBe(400);
    await server.close();
  });

  it.each([
    {
      label: 'wrong owner',
      payload: { topomareUserId: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2b' }
    },
    {
      label: 'wrong origin',
      payload: { origin: tailscaleOrigin }
    },
    {
      label: 'missing permission',
      payload: { permissions: { launch: true, full: false } }
    },
    {
      label: 'extra field',
      payload: { legacyAdmin: true }
    }
  ])('fails closed for a $label projection', async ({ payload }) => {
    const base = projectionPayload(canonicalOrigin);
    const server = testServer(testConfig(), vi.fn(async () => new Response(
      JSON.stringify({ ...base, ...payload }),
      { status: 200, headers: { 'cache-control': 'no-store' } }
    )) as typeof fetch);

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/session',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    await server.close();

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'Operator-console authorization is unavailable.' });
  });

  it('denies both central rejection and central unavailability without fallback', async () => {
    const denied = testServer(
      testConfig(),
      vi.fn(async () => new Response('{"error":"denied"}', { status: 401 })) as typeof fetch
    );
    const unavailable = testServer(
      testConfig(),
      vi.fn(async () => { throw new Error('central offline'); }) as typeof fetch
    );
    const upstreamFailure = testServer(
      testConfig(),
      vi.fn(async () => new Response('{"error":"failed"}', { status: 500 })) as typeof fetch
    );

    const deniedResponse = await denied.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    const unavailableResponse = await unavailable.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    const upstreamFailureResponse = await upstreamFailure.inject({
      method: 'GET',
      url: '/api/settings',
      headers: authenticatedHeaders(canonicalOrigin)
    });
    await denied.close();
    await unavailable.close();
    await upstreamFailure.close();

    expect(deniedResponse.statusCode).toBe(401);
    expect(unavailableResponse.statusCode).toBe(503);
    expect(upstreamFailureResponse.statusCode).toBe(503);
  });
});

function testConfig() {
  return loadOperatorConsoleConfig({
    repoRoot: process.cwd(),
    env: {
      OPERATOR_CONSOLE_HOST: '127.0.0.1',
      TOPOMARE_OPERATOR_CONSOLE_ORIGIN: canonicalOrigin,
      TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: tailscaleOrigin,
      TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: ownerUserId,
      TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL
    } as NodeJS.ProcessEnv
  });
}

function testServer(
  config: ReturnType<typeof testConfig>,
  projectionFetch: typeof fetch,
  now: () => number = Date.now,
  controlCatalog: NonNullable<Parameters<typeof createOperatorConsoleServer>[0]['controlCatalog']> = {
    catalog: vi.fn(async () => ({})),
    search: vi.fn(async () => ({})),
    listControls: vi.fn(async () => []),
    createReadSession: vi.fn(() => vi.fn()),
    controlValue: vi.fn(),
    getActionDescriptor: vi.fn()
  } as never,
  machineFixture?: { manifest: unknown; runtimeContext: unknown; roles: unknown; pluginStore: unknown },
  appearance?: OperatorAppearanceService
) {
  return createOperatorConsoleServer({
    config,
    auth: new OperatorConsoleAuth(config, projectionFetch, now),
    appearance,
    accountRuntimes: { launcherState: vi.fn(async () => ({ ok: true })),
      runtimeContext: vi.fn(async () => machineFixture?.runtimeContext) } as never,
    operations: { machineReadRoles: vi.fn(async () => machineFixture?.roles),
      pluginStoreOverview: vi.fn(async () => machineFixture?.pluginStore) } as never,
    registry: {
      manifest: vi.fn(() => machineFixture?.manifest ?? ({ product: { name: 'waap' }, modules: [] })),
      registerRoutes: (server: { get: Function; post: Function }) => {
        server.get('/api/v1/test-calendar.ics', async () => 'calendar');
        server.post('/api/v1/test-mutation', async () => ({ ok: true }));
      }
    } as never,
    controlCatalog,
    pluginPages: { moduleManifests: vi.fn(async () => []) }
  });
}

function authenticatedHeaders(origin: string) {
  return {
    host: new URL(origin).host,
    origin,
    cookie: `__Host-topomare-session=${sessionToken}; __Host-topomare-csrf=${csrfToken}`,
    'x-topomare-csrf': csrfToken
  };
}

function projectionPayload(origin: string) {
  return {
    schemaVersion: 1,
    applicationKey: 'operator-console',
    origin,
    topomareUserId: ownerUserId,
    authorizationKind: 'owner',
    accountStatus: 'ACTIVE',
    permissions: { launch: true, full: true }
  };
}

function projectionResponse(origin: string): Response {
  return new Response(JSON.stringify(projectionPayload(origin)), {
    status: 200,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json'
    }
  });
}

function responseWithCookies(status: number, location: string | null, cookies: string[]): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (location) {
    headers.set('location', location);
  }
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie);
  }
  return new Response(null, { status, headers });
}

function responseCookieHeaders(value: string | string[] | undefined): string[] {
  if (!value) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}
