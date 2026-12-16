import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OidcClient } from '../src/platform/identity/oidcClient';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { LocalAccountStore } from '../src/platform/operatorConsole/localAccounts';
import { OidcOperatorConsoleAuth, operatorAllowed } from '../src/platform/operatorConsole/oidcAuth';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';

const ISSUER = 'https://id.example.org/realms/club';
const CLIENT = 'wabp-console';
const NO_TOPOMARE = { TOPOMARE_OPERATOR_CONSOLE_ORIGIN: '', TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '', TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: '' };
const origin = 'http://localhost:3100';
const host = 'localhost:3100';

function provider(now: () => number) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as object), kid: 'k1', use: 'sig', alg: 'RS256' };
  const issued = new Map<string, { sub: string; nonce: string; extra?: Record<string, unknown> }>();
  const idToken = (claims: Record<string, unknown>, key: KeyObject = privateKey) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key).toString('base64url')}`;
  };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/openid-configuration')) {
      return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/certs`, end_session_endpoint: `${ISSUER}/logout` });
    }
    if (url === `${ISSUER}/certs`) return Response.json({ keys: [jwk] });
    if (url === `${ISSUER}/token`) {
      const form = new URLSearchParams(String(init?.body));
      const grant = issued.get(form.get('code') ?? '');
      if (!grant || !form.get('code_verifier')) return new Response('bad', { status: 400 });
      const seconds = Math.floor(now() / 1000);
      return Response.json({ id_token: idToken({ iss: ISSUER, aud: CLIENT, sub: grant.sub, iat: seconds, exp: seconds + 300,
        nonce: grant.nonce, ...grant.extra }) });
    }
    return new Response('not found', { status: 404 });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, issued, idToken };
}

describe('OpenID Connect relying party', () => {
  it('verifies signature, issuer, audience, nonce and lifetime of ID tokens', async () => {
    const now = () => Date.UTC(2026, 11, 2, 12);
    const fake = provider(now);
    const client = new OidcClient({ issuer: ISSUER, clientId: CLIENT, clientSecret: 's' }, fake.fetchImpl, now);
    const seconds = Math.floor(now() / 1000);
    const good = { iss: ISSUER, aud: CLIENT, sub: 'alice', iat: seconds, exp: seconds + 300, nonce: 'n1' };
    await expect(client.verifyIdToken(fake.idToken(good), 'n1')).resolves.toMatchObject({ sub: 'alice' });
    await expect(client.verifyIdToken(fake.idToken(good), 'other')).rejects.toThrow('nonce');
    await expect(client.verifyIdToken(fake.idToken({ ...good, aud: 'someone-else' }), 'n1')).rejects.toThrow('another client');
    await expect(client.verifyIdToken(fake.idToken({ ...good, iss: 'https://evil.example' }), 'n1')).rejects.toThrow('another issuer');
    await expect(client.verifyIdToken(fake.idToken({ ...good, exp: seconds - 3600 }), 'n1')).rejects.toThrow('expired');
    const forged = fake.idToken(good, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);
    await expect(client.verifyIdToken(forged, 'n1')).rejects.toThrow('signature');
    const request = await client.authorizationRequest('http://localhost:3100/api/v1/auth/callback');
    const url = new URL(request.url);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(request.state);
  });

  it('admits operators only by subject, verified email or group', () => {
    const policy = { subjects: ['alice'], emails: ['bob@example.org'], groups: ['wabp-operators'] };
    const base = { iss: ISSUER, aud: CLIENT, iat: 1, exp: 2 };
    expect(operatorAllowed({ ...base, sub: 'alice' }, policy)).toBe(true);
    expect(operatorAllowed({ ...base, sub: 'x', email: 'Bob@Example.org', email_verified: true }, policy)).toBe(true);
    expect(operatorAllowed({ ...base, sub: 'x', email: 'bob@example.org', email_verified: false }, policy)).toBe(false);
    expect(operatorAllowed({ ...base, sub: 'x', groups: ['wabp-operators'] }, policy)).toBe(true);
    expect(operatorAllowed({ ...base, sub: 'x', groups: ['members'] }, policy)).toBe(false);
  });

  it('signs an allowed operator in through the provider and refuses others', async () => {
    const now = () => Date.UTC(2026, 11, 2, 12);
    const fake = provider(now);
    const config = loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: { ...NO_TOPOMARE, OPERATOR_CONSOLE_HOST: '127.0.0.1',
      WABP_CONSOLE_AUTH_PROVIDER: 'oidc', WABP_OIDC_ISSUER: ISSUER, WABP_OIDC_CLIENT_ID: CLIENT, WABP_OIDC_CLIENT_SECRET: 's',
      WABP_CONSOLE_OIDC_ALLOWED_SUBJECTS: 'alice' } as NodeJS.ProcessEnv });
    expect(config.authProvider).toBe('oidc');
    const db = memoryDb();
    const auth = new OidcOperatorConsoleAuth(config, new LocalAccountStore(db as never, now),
      new OidcClient({ issuer: ISSUER, clientId: CLIENT, clientSecret: 's' }, fake.fetchImpl, now),
      { subjects: ['alice'], emails: [], groups: [] }, 'Club ID', () => undefined, now);
    const server = createOperatorConsoleServer({ config, auth,
      accountRuntimes: { launcherState: vi.fn(async () => ({ ok: true })) } as never, operations: {} as never,
      registry: { manifest: vi.fn(() => ({ product: { name: 'waap' }, modules: [] })), registerRoutes: () => undefined } as never,
      controlCatalog: { catalog: vi.fn(), search: vi.fn(), listControls: vi.fn(async () => []), createReadSession: vi.fn(() => vi.fn()),
        controlValue: vi.fn(), getActionDescriptor: vi.fn() } as never,
      pluginPages: { moduleManifests: vi.fn(async () => []) } });

    expect((await server.inject({ url: '/api/v1/auth/provider', headers: { host } })).json()).toEqual({ provider: 'oidc', productLabel: 'Club ID', hub: false });

    const signIn = async (sub: string) => {
      const login = await server.inject({ url: '/api/v1/auth/login?returnTo=%2Fplugins', headers: { host } });
      expect(login.statusCode).toBe(302);
      const location = new URL(String(login.headers.location));
      expect(location.origin + location.pathname).toBe(`${ISSUER}/auth`);
      expect(location.searchParams.get('redirect_uri')).toBe(`${origin}/api/v1/auth/callback`);
      const state = location.searchParams.get('state')!;
      fake.issued.set(`code-${sub}`, { sub, nonce: location.searchParams.get('nonce')! });
      const stateCookie = String(login.headers['set-cookie']).split(';')[0];
      return server.inject({ url: `/api/v1/auth/callback?code=code-${sub}&state=${state}`,
        headers: { host, cookie: stateCookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    };

    const allowed = await signIn('alice');
    expect(allowed.statusCode).toBe(302);
    expect(allowed.headers.location).toBe('/plugins');
    const cookies = ([] as string[]).concat(allowed.headers['set-cookie'] ?? []).map((value) => value.split(';')[0]!).filter((pair) => !pair.endsWith('='));
    const session = await server.inject({ url: '/api/v1/operator-console/session', headers: { host, cookie: cookies.join('; ') } });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ provider: 'oidc', operatorId: 'alice', authorizationKind: 'owner' });

    const refused = await signIn('mallory');
    expect(refused.headers.location).toBe('/login?error=signin_failed');
    expect(String(refused.headers['set-cookie'] ?? '')).not.toContain('wabp-session=');

    const replay = await server.inject({ url: '/api/v1/auth/callback?code=code-alice&state=forged', headers: { host } });
    expect(replay.headers.location).toBe('/login?error=signin_failed');
    await server.close();
  });
});

function memoryDb() {
  type Row = Record<string, unknown>;
  const accounts: Row[] = [];
  const sessions: Row[] = [];
  let id = 0;
  const pick = (row: Row, select?: Row): Row => {
    if (!select) return row;
    const out: Row = {};
    for (const [key, value] of Object.entries(select)) {
      out[key] = key === 'account' ? pick(accounts.find((account) => account.id === row.accountId)!, (value as { select: Row }).select) : row[key];
    }
    return out;
  };
  const match = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);
  const db = {
    operatorConsoleAccount: {
      findFirst: async ({ where, select }: { where: Row; select?: Row }) => { const row = accounts.find((r) => match(r, where)); return row ? pick(row, select) : null; },
      findUnique: async ({ where, select }: { where: Row; select?: Row }) => { const row = accounts.find((r) => match(r, where)); return row ? pick(row, select) : null; },
      create: async ({ data, select }: { data: Row; select?: Row }) => { const row = { id: `a${++id}`, disabledAt: null, ...data }; accounts.push(row); return pick(row, select); },
      update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(accounts.find((r) => match(r, where))!, data),
      count: async () => accounts.length
    },
    operatorConsoleSession: {
      create: async ({ data }: { data: Row }) => { const row = { id: `s${++id}`, revokedAt: null, ...data }; sessions.push(row); return row; },
      findUnique: async ({ where, select }: { where: Row; select?: Row }) => { const row = sessions.find((r) => match(r, where)); return row ? pick(row, select) : null; },
      update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(sessions.find((r) => match(r, where))!, data),
      updateMany: async () => ({ count: 0 }),
      deleteMany: async () => ({ count: 0 })
    },
    $transaction: async (input: unknown) => Array.isArray(input) ? Promise.all(input) : (input as (tx: unknown) => Promise<unknown>)(db)
  };
  return db;
}
