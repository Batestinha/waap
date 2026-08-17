import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleAuth } from '../src/platform/operatorConsole/auth';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';

const canonicalOrigin = 'https://wabpconsole.topomare.de';
const tailscaleOrigin = 'https://wa-bot-operator-console.example.ts.net';
const ownerUserId = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const sessionToken = 's'.repeat(43);
const csrfToken = 'c'.repeat(43);

describe('operator-console central authorization boundary', () => {
  it('forwards only the host-bound session and accepts the exact strict projection', async () => {
    const config = testConfig();
    const projectionFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('host')).toBe('wabpconsole.topomare.de');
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
      accountStatus: 'ACTIVE',
      permissions: { launch: true, full: true }
    });
    expect(projectionFetch).toHaveBeenCalledTimes(1);
  });

  it.each([canonicalOrigin, tailscaleOrigin])(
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
        host: 'wabpconsole.topomare.de',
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
        host: 'wabpconsole.topomare.de',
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
        host: 'wabpconsole.topomare.de',
        origin: canonicalOrigin,
        cookie: `__Host-topomare-session=${sessionToken}`
      }
    });
    const wrongMethod = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login?returnTo=%2F',
      headers: {
        host: 'wabpconsole.topomare.de',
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
        host: 'wabpconsole.topomare.de',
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
      headers: { host: 'wabpconsole.topomare.de' }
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
      origin: 'https://wabpconsole.topomare.de.evil.example'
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
    expect((await request(authenticatedHeaders(tailscaleOrigin))).statusCode).toBe(503);
    expect((await request({
      ...authenticatedHeaders(canonicalOrigin),
      host: 'wabpconsole.topomare.de.evil.example'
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
      TOPOMARE_OPERATOR_CONSOLE_SESSION_URL:
        'https://topomare-api.example.invalid/v1/integrations/operator-console/session'
    } as NodeJS.ProcessEnv
  });
}

function testServer(config: ReturnType<typeof testConfig>, projectionFetch: typeof fetch) {
  return createOperatorConsoleServer({
    config,
    auth: new OperatorConsoleAuth(config, projectionFetch),
    accountRuntimes: { launcherState: vi.fn(async () => ({ ok: true })) } as never,
    operations: {} as never,
    registry: {
      manifest: vi.fn(() => ({ product: { name: 'WABP' }, modules: [] })),
      registerRoutes: (server: { get: Function; post: Function }) => {
        server.get('/api/v1/test-calendar.ics', async () => 'calendar');
        server.post('/api/v1/test-mutation', async () => ({ ok: true }));
      }
    } as never,
    controlCatalog: {
      catalog: vi.fn(async () => ({})),
      search: vi.fn(async () => ({})),
      listControls: vi.fn(async () => []),
      getActionDescriptor: vi.fn()
    } as never,
    pluginPages: { moduleManifests: vi.fn(async () => []) }
  });
}

function authenticatedHeaders(origin: string): Record<string, string> {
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
