import { describe, expect, it, vi } from 'vitest';
import { loadOperatorConsoleConfig, localPublicOrigins, selectAuthProvider } from '../src/platform/operatorConsole/config';
import { LocalAccountStore, hashPassword, verifyPassword } from '../src/platform/operatorConsole/localAccounts';
import { LocalOperatorConsoleAuth } from '../src/platform/operatorConsole/localAuth';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';

// vitest.config.ts sets a Topomare owner for every test; these tests opt out explicitly.
const NO_TOPOMARE = { TOPOMARE_OPERATOR_CONSOLE_ORIGIN: '', TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '', TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: '' };
const origin = 'http://localhost:3100';
const host = 'localhost:3100';

describe('operator-console built-in sign-in', () => {
  it('selects local sign-in unless a Topomare owner or an explicit provider is configured', () => {
    expect(selectAuthProvider({})).toBe('local');
    expect(selectAuthProvider({ TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: ' ' })).toBe('local');
    expect(selectAuthProvider({ TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a' })).toBe('topomare-session');
    expect(selectAuthProvider({ WABP_CONSOLE_AUTH_PROVIDER: 'local', TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: 'x' })).toBe('local');
    const config = loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: { ...NO_TOPOMARE, WABP_CONSOLE_AUTH_PROVIDER: '' } as NodeJS.ProcessEnv });
    expect(config.authProvider).toBe('local');
    expect(config.allowedOrigins).toEqual(['http://localhost:3100', 'http://127.0.0.1:3100']);
    expect(config.ownerTopomareUserId).toBeUndefined();
  });

  it('accepts only bare http(s) origins for the local provider', () => {
    expect(localPublicOrigins('https://wabp.example.ts.net, http://100.64.0.7:3100', 3100))
      .toEqual(['https://wabp.example.ts.net', 'http://100.64.0.7:3100']);
    for (const bad of ['ftp://x', 'https://x/path', 'https://u:p@x', 'https://x?q=1', 'not a url']) {
      expect(() => localPublicOrigins(bad, 3100)).toThrow();
    }
  });

  it('hashes passwords with scrypt and rejects wrong or malformed hashes', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword('correct horse battery staple', stored)).toBe(true);
    expect(await verifyPassword('wrong password!!', stored)).toBe(false);
    expect(await verifyPassword('x', 'plain-text')).toBe(false);
  });

  it('creates the first owner only with the logged setup code, then signs in with a session and CSRF pair', async () => {
    const harness = testHarness();
    const provider = await harness.server.inject({ url: '/api/v1/auth/provider', headers: { host } });
    expect(provider.json()).toEqual({ provider: 'local', productLabel: 'waap', hub: false, setupRequired: true });
    const code = harness.setupCode();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const unauthenticated = await harness.server.inject({ url: '/api/v1/operator-console/session', headers: { host } });
    expect(unauthenticated.statusCode).toBe(401);

    const wrongCode = await harness.post('/api/v1/auth/local/setup', { setupCode: 'AAAA-AAAA-AAAA', username: 'owner', password: 'a long enough password' });
    expect(wrongCode.statusCode).toBe(403);
    const weak = await harness.post('/api/v1/auth/local/setup', { setupCode: code, username: 'owner', password: 'short' });
    expect(weak.statusCode).toBe(400);
    const created = await harness.post('/api/v1/auth/local/setup', { setupCode: code.toLowerCase().replace(/-/g, ' '), username: 'Owner', password: 'a long enough password' });
    expect(created.statusCode).toBe(200);
    const cookies = cookieJar(created.headers['set-cookie']);
    expect(Object.keys(cookies).sort()).toEqual(['wabp-csrf', 'wabp-session']);
    expect(String(created.headers['set-cookie'])).not.toContain('Secure');

    const again = await harness.post('/api/v1/auth/local/setup', { setupCode: code, username: 'other', password: 'a long enough password' });
    expect(again.statusCode).toBe(403);

    const session = await harness.server.inject({ url: '/api/v1/operator-console/session', headers: { host, cookie: cookieHeader(cookies) } });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ provider: 'local', displayName: 'owner', authorizationKind: 'owner', permissions: { full: true } });
    expect(session.json().operatorId).toMatch(/^local:/);

    const noCsrf = await harness.server.inject({ method: 'POST', url: '/api/v1/test-mutation', headers: { host, origin, cookie: cookieHeader(cookies) } });
    expect(noCsrf.statusCode).toBe(403);
    const mutation = await harness.server.inject({ method: 'POST', url: '/api/v1/test-mutation',
      headers: { host, origin, cookie: cookieHeader(cookies), 'x-wabp-csrf': cookies['wabp-csrf']! } });
    expect(mutation.statusCode).toBe(200);

    const logout = await harness.server.inject({ method: 'POST', url: '/api/v1/auth/logout/workspace',
      headers: { host, origin, cookie: cookieHeader(cookies), 'x-wabp-csrf': cookies['wabp-csrf']! } });
    expect(logout.json()).toEqual({ logoutUrl: '/login?signedOut=1' });
    const afterLogout = await harness.server.inject({ url: '/api/v1/operator-console/session', headers: { host, cookie: cookieHeader(cookies) } });
    expect(afterLogout.statusCode).toBe(401);

    const wrong = await harness.post('/api/v1/auth/local/login', { username: 'owner', password: 'not the password' });
    expect(wrong.statusCode).toBe(401);
    const login = await harness.post('/api/v1/auth/local/login', { username: 'OWNER', password: 'a long enough password' });
    expect(login.statusCode).toBe(200);
    await harness.server.close();
  });

  it('signs every session out when the password changes', async () => {
    const harness = testHarness();
    await harness.server.inject({ url: '/api/v1/auth/provider', headers: { host } });
    await harness.post('/api/v1/auth/local/setup', { setupCode: harness.setupCode(), username: 'owner', password: 'a long enough password' });
    const first = cookieJar((await harness.post('/api/v1/auth/local/login', { username: 'owner', password: 'a long enough password' })).headers['set-cookie']);
    const second = cookieJar((await harness.post('/api/v1/auth/local/login', { username: 'owner', password: 'a long enough password' })).headers['set-cookie']);
    harness.advance(1000);
    const changed = await harness.server.inject({ method: 'POST', url: '/api/v1/auth/local/password',
      headers: { host, origin, cookie: cookieHeader(first), 'x-wabp-csrf': first['wabp-csrf']! },
      payload: { currentPassword: 'a long enough password', newPassword: 'another long password' } });
    expect(changed.statusCode).toBe(200);
    const renewed = cookieJar(changed.headers['set-cookie']);
    expect((await harness.server.inject({ url: '/api/v1/operator-console/session', headers: { host, cookie: cookieHeader(second) } })).statusCode).toBe(401);
    expect((await harness.server.inject({ url: '/api/v1/operator-console/session', headers: { host, cookie: cookieHeader(renewed) } })).statusCode).toBe(200);
    await harness.server.close();
  });

  it('throttles repeated sign-in attempts', async () => {
    const harness = testHarness();
    await harness.server.inject({ url: '/api/v1/auth/provider', headers: { host } });
    await harness.post('/api/v1/auth/local/setup', { setupCode: harness.setupCode(), username: 'owner', password: 'a long enough password' });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push((await harness.post('/api/v1/auth/local/login', { username: 'owner', password: 'guess number ' + attempt })).statusCode);
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    await harness.server.close();
  });

  it('uses __Host- Secure cookies on an https origin', async () => {
    const harness = testHarness({ WABP_CONSOLE_PUBLIC_ORIGINS: 'https://wabp.example.ts.net' });
    await harness.server.inject({ url: '/api/v1/auth/provider', headers: { host: 'wabp.example.ts.net' } });
    const created = await harness.server.inject({ method: 'POST', url: '/api/v1/auth/local/setup',
      headers: { host: 'wabp.example.ts.net', origin: 'https://wabp.example.ts.net', 'content-type': 'application/json' },
      payload: { setupCode: harness.setupCode(), username: 'owner', password: 'a long enough password' } });
    expect(created.statusCode).toBe(200);
    const raw = ([] as string[]).concat(created.headers['set-cookie'] ?? []);
    expect(raw.some((value) => value.startsWith('__Host-wabp-session=') && value.includes('Secure') && value.includes('HttpOnly'))).toBe(true);
    expect(raw.some((value) => value.startsWith('__Host-wabp-csrf=') && value.includes('Secure') && !value.includes('HttpOnly'))).toBe(true);
    await harness.server.close();
  });
});

function testHarness(env: Record<string, string> = {}) {
  let now = Date.UTC(2026, 11, 2, 12);
  const lines: string[] = [];
  const config = loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: { ...NO_TOPOMARE, OPERATOR_CONSOLE_HOST: '127.0.0.1', ...env } as NodeJS.ProcessEnv });
  const store = new LocalAccountStore(fakeDb(() => now) as never, () => now);
  const auth = new LocalOperatorConsoleAuth(config, store, (line) => lines.push(line), () => now);
  const server = createOperatorConsoleServer({
    config,
    auth,
    accountRuntimes: { launcherState: vi.fn(async () => ({ ok: true })) } as never,
    operations: {} as never,
    registry: {
      manifest: vi.fn(() => ({ product: { name: 'waap' }, modules: [] })),
      registerRoutes: (instance: { post: Function }) => {
        instance.post('/api/v1/test-mutation', async () => ({ ok: true }));
      }
    } as never,
    controlCatalog: { catalog: vi.fn(), search: vi.fn(), listControls: vi.fn(async () => []), createReadSession: vi.fn(() => vi.fn()),
      controlValue: vi.fn(), getActionDescriptor: vi.fn() } as never,
    pluginPages: { moduleManifests: vi.fn(async () => []) }
  });
  return {
    server,
    advance: (ms: number) => { now += ms; },
    setupCode: () => /setup code: ([A-Z2-9-]{14})/.exec(lines.join('\n'))?.[1] ?? '',
    post: (url: string, payload: unknown) => server.inject({ method: 'POST', url, headers: { host, origin, 'content-type': 'application/json' }, payload: payload as never })
  };
}

function cookieJar(header: string | string[] | undefined): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const value of ([] as string[]).concat(header ?? [])) {
    const [pair] = value.split(';');
    const index = pair!.indexOf('=');
    jar[pair!.slice(0, index)] = pair!.slice(index + 1);
  }
  return jar;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
}

/** Just enough of the two Prisma delegates, in memory. */
function fakeDb(now: () => number) {
  type Row = Record<string, unknown>;
  const accounts: Row[] = [];
  const sessions: Row[] = [];
  let sequence = 0;
  const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((entry) => matches(row, entry));
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && 'lte' in (condition as Row)) {
      const value = row[key] as Date | null;
      return value !== null && value !== undefined && value.getTime() <= ((condition as Row).lte as Date).getTime();
    }
    return row[key] === condition;
  });
  const pick = (row: Row, select?: Row): Row => {
    if (!select) return row;
    const result: Row = {};
    for (const [key, value] of Object.entries(select)) {
      if (key === 'account') result.account = pick(accounts.find((account) => account.id === row.accountId)!, (value as { select: Row }).select);
      else result[key] = row[key];
    }
    return result;
  };
  const db = {
    operatorConsoleAccount: {
      count: async (args?: { where?: Row }) => accounts.filter((row) => matches(row, args?.where)).length,
      create: async ({ data, select }: { data: Row; select?: Row }) => {
        const row = { id: `acc${++sequence}`, role: 'owner', disabledAt: null, passwordChangedAt: new Date(now()), ...data };
        accounts.push(row);
        return pick(row, select);
      },
      findUnique: async ({ where, select }: { where: Row; select?: Row }) => {
        const row = accounts.find((candidate) => matches(candidate, where));
        return row ? pick(row, select) : null;
      },
      update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(accounts.find((row) => matches(row, where))!, data)
    },
    operatorConsoleSession: {
      create: async ({ data }: { data: Row }) => {
        const row = { id: `ses${++sequence}`, revokedAt: null, ...data };
        sessions.push(row);
        return row;
      },
      findUnique: async ({ where, select }: { where: Row; select?: Row }) => {
        const row = sessions.find((candidate) => matches(candidate, where));
        return row ? pick(row, select) : null;
      },
      update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(sessions.find((row) => matches(row, where))!, data),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = sessions.filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      deleteMany: async ({ where }: { where: Row }) => {
        const before = sessions.length;
        for (let index = sessions.length - 1; index >= 0; index -= 1) if (matches(sessions[index]!, where)) sessions.splice(index, 1);
        return { count: before - sessions.length };
      }
    },
    $transaction: async (input: unknown) => Array.isArray(input) ? Promise.all(input) : (input as (tx: unknown) => Promise<unknown>)(db)
  };
  return db;
}
