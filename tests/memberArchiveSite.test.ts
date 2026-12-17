import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatArchiveWebConfigFromAppConfig, NATIVE_ARCHIVE_ISSUER, nativeArchiveOrigin } from '../src/platform/chatArchive/chatArchiveWebConfig';
import { internalTokenVerifier } from '../src/platform/chatArchive/chatArchiveWebHttp';
import { mintArchiveSignInLink, redeemArchiveSignInLink, NATIVE_ARCHIVE_INSTALLATION_ID } from '../src/platform/chatArchive/nativeArchiveAccess';
import { OidcClient } from '../src/platform/identity/oidcClient';
import { createMemberArchiveSite } from '../src/platform/operatorConsole/memberArchiveSite';

const SITE = 'http://archive.club.lan:3101';
const HOST = 'archive.club.lan:3101';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function memoryDb() {
  type Row = Record<string, unknown>;
  const tables: Record<'archiveSignInLink' | 'archiveMemberSession' | 'federatedSubjectLink', Row[]> = { archiveSignInLink: [], archiveMemberSession: [], federatedSubjectLink: [] };
  let id = 0;
  const flatten = (where: Row = {}): Row => Object.fromEntries(Object.entries(where).flatMap(([key, value]) =>
    key.includes('_') && value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
      ? Object.entries(value as Row) : [[key, value]]));
  const matches = (row: Row, where: Row = {}): boolean => Object.entries(flatten(where)).every(([key, value]) => {
    if (key === 'OR') return (value as Row[]).some((entry) => matches(row, entry));
    if (value && typeof value === 'object' && !(value instanceof Date) && 'lte' in (value as Row)) {
      const current = row[key] as Date | null;
      return Boolean(current) && current!.getTime() <= ((value as Row).lte as Date).getTime();
    }
    return (row[key] ?? null) === value;
  });
  const delegate = (name: keyof typeof tables) => ({
    create: async ({ data }: { data: Row }) => { const row = { id: `${name}-${++id}`, revokedAt: null, usedAt: null, ...data }; tables[name].push(row); return row; },
    findUnique: async ({ where }: { where: Row }) => tables[name].find((row) => matches(row, where)) ?? null,
    findFirst: async ({ where }: { where: Row }) => [...tables[name]].reverse().find((row) => matches(row, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(tables[name].find((row) => matches(row, where))!, data),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = tables[name].filter((row) => matches(row, where)); rows.forEach((row) => Object.assign(row, data)); return { count: rows.length };
    },
    deleteMany: async () => ({ count: 0 })
  });
  return {
    tables,
    archiveSignInLink: delegate('archiveSignInLink'),
    archiveMemberSession: delegate('archiveMemberSession'),
    federatedSubjectLink: delegate('federatedSubjectLink'),
    runtimeBinding: { findUnique: async () => ({ whatsAppAccountId: 'account-1' }) },
    unit: { findMany: async () => [{ id: 'scope-a' }, { id: 'scope-b' }] },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(undefined)
  };
}

function staticRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'member-site-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'archive.html'), '<!doctype html><title>Chat archive</title>');
  return dir;
}

describe('WABP member archive site', () => {
  it('reads the native mode from WABP_ARCHIVE_PUBLIC_URL, Topomare mode taking precedence', () => {
    expect(chatArchiveWebConfigFromAppConfig({ WABP_ARCHIVE_PUBLIC_URL: 'http://archive.club.lan:3101/' } as never))
      .toEqual({ mode: 'native', issuer: NATIVE_ARCHIVE_ISSUER, clientId: '', allowedScopeIds: [], publicUrl: 'http://archive.club.lan:3101' });
    expect(chatArchiveWebConfigFromAppConfig({} as never)).toBeUndefined();
    expect(() => nativeArchiveOrigin('https://x.example/path')).toThrow();
  });

  it('accepts only the installation token on the bot read route', async () => {
    const verifier = internalTokenVerifier('secret-token');
    await expect(verifier.authenticateAuthorizationHeader('Bearer secret-token')).resolves.toBeTruthy();
    await expect(verifier.authenticateAuthorizationHeader('Bearer other')).rejects.toThrow();
    await expect(internalTokenVerifier('').authenticateAuthorizationHeader('Bearer ')).rejects.toThrow();
  });

  it('uses a sign-in link once, before it expires, unless the member was revoked', async () => {
    const db = memoryDb();
    const now = new Date('2026-12-02T12:00:00Z');
    const url = await mintArchiveSignInLink(db as never, { identityId: 'identity-1', runtimeBindingId: 'bot-1', publicUrl: SITE, scopeId: 'scope-a', chatId: 'chat-9', now });
    const parsed = new URL(url);
    expect(parsed.origin).toBe(SITE);
    expect(parsed.searchParams.get('workspace')).toBe('scope:scope-a');
    const token = parsed.pathname.split('/').at(-1)!;
    expect(db.tables.archiveSignInLink[0]!.tokenHash).not.toBe(token);
    await expect(redeemArchiveSignInLink(db as never, token, new Date(now.getTime() + 16 * 60_000))).resolves.toEqual({ ok: false, reason: 'expired' });
    await expect(redeemArchiveSignInLink(db as never, token, now)).resolves.toEqual({ ok: true, identityId: 'identity-1', runtimeBindingId: 'bot-1' });
    await expect(redeemArchiveSignInLink(db as never, token, now)).resolves.toEqual({ ok: false, reason: 'used' });
    expect(db.tables.federatedSubjectLink[0]).toMatchObject({ issuer: NATIVE_ARCHIVE_ISSUER, subject: 'identity-1', accountId: 'identity-1', identityId: 'identity-1' });
    db.tables.federatedSubjectLink[0]!.revokedAt = now;
    const again = new URL(await mintArchiveSignInLink(db as never, { identityId: 'identity-1', runtimeBindingId: 'bot-1', publicUrl: SITE, now })).pathname.split('/').at(-1)!;
    await expect(redeemArchiveSignInLink(db as never, again, now)).resolves.toEqual({ ok: false, reason: 'revoked' });
  });

  it('signs a member in with a link and forwards reads to their bot with the member as actor', async () => {
    const db = memoryDb();
    const bot = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ catalog: true }));
    const site = createMemberArchiveSite({ db: db as never, origins: [SITE], staticRoot: staticRoot(), log: () => undefined,
      botTarget: (binding) => binding === 'bot-1' ? { baseUrl: 'http://wabp-bot-1:3000', token: 'bot-token' } : null,
      fetchImpl: bot as unknown as typeof fetch });
    const url = new URL(await mintArchiveSignInLink(db as never, { identityId: 'identity-1', runtimeBindingId: 'bot-1', publicUrl: SITE, chatId: 'chat-9' }));

    expect((await site.inject({ url: '/api/session', headers: { host: HOST } })).json()).toEqual({ signedIn: false, oidc: null });
    const signIn = await site.inject({ url: url.pathname + url.search, headers: { host: HOST } });
    expect(signIn.statusCode).toBe(302);
    expect(signIn.headers.location).toBe('/?chatId=chat-9');
    const jar = Object.fromEntries(([] as string[]).concat(signIn.headers['set-cookie'] ?? []).map((value) => value.split(';')[0]!.split('=') as [string, string]));
    const cookie = Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
    expect((await site.inject({ url: '/api/session', headers: { host: HOST, cookie } })).json()).toMatchObject({ signedIn: true });

    const noCsrf = await site.inject({ method: 'POST', url: '/api/read', headers: { host: HOST, origin: SITE, cookie, 'content-type': 'application/json' }, payload: { op: 'catalog' } });
    expect(noCsrf.statusCode).toBe(403);
    const crossSite = await site.inject({ method: 'POST', url: '/api/read', headers: { host: HOST, origin: 'https://evil.example', cookie, 'x-wabp-archive-csrf': jar['wabp-archive-csrf']!, 'content-type': 'application/json' }, payload: { op: 'catalog' } });
    expect(crossSite.statusCode).toBe(403);
    const read = await site.inject({ method: 'POST', url: '/api/read', headers: { host: HOST, origin: SITE, cookie, 'x-wabp-archive-csrf': jar['wabp-archive-csrf']!, 'content-type': 'application/json' },
      payload: { op: 'catalog', actor: { issuer: 'https://forged.example', subject: 'someone-else', accountId: 'x' } } });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ catalog: true });
    const [target, init] = bot.mock.calls[0]!;
    expect(String(target)).toBe('http://wabp-bot-1:3000/v1/internal/topomare-chatarchive/read');
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer bot-token');
    const envelope = JSON.parse(String(init!.body));
    expect(envelope).toMatchObject({ schemaVersion: 2,
      request: { op: 'catalog', schemaVersion: 1, actor: { issuer: NATIVE_ARCHIVE_ISSUER, subject: 'identity-1', accountId: 'identity-1' } },
      authorization: { installationId: NATIVE_ARCHIVE_INSTALLATION_ID, identityIds: ['identity-1'], scopeIds: ['scope-a', 'scope-b'] } });

    const logout = await site.inject({ method: 'POST', url: '/api/logout', headers: { host: HOST, origin: SITE, cookie } });
    expect(logout.statusCode).toBe(204);
    expect((await site.inject({ url: '/api/session', headers: { host: HOST, cookie } })).json()).toMatchObject({ signedIn: false });
    expect((await site.inject({ url: '/anything', headers: { host: HOST } })).body).toContain('Chat archive');
    expect((await site.inject({ url: '/api/session', headers: { host: 'evil.example' } })).statusCode).toBe(400);
    await site.close();
  });

  it('connects an OpenID Connect account to a signed-in member, then signs them in with it', async () => {
    const issuer = 'https://id.club.example/realms/club';
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const nonces = new Map<string, string>();
    const idp = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) return Response.json({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/certs` });
      if (url === `${issuer}/certs`) return Response.json({ keys: [{ ...(publicKey.export({ format: 'jwk' }) as object), kid: 'k', use: 'sig', alg: 'RS256' }] });
      const code = new URLSearchParams(String(init?.body)).get('code')!;
      const seconds = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ iss: issuer, aud: 'archive', sub: 'member-sub', iat: seconds, exp: seconds + 300, nonce: nonces.get(code) })).toString('base64url');
      return Response.json({ id_token: `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}` });
    });
    const db = memoryDb();
    const site = createMemberArchiveSite({ db: db as never, origins: [SITE], staticRoot: staticRoot(), log: () => undefined,
      botTarget: () => null, oidc: { client: new OidcClient({ issuer, clientId: 'archive', clientSecret: 's' }, idp as unknown as typeof fetch), label: 'Club ID' } });
    const oidcRound = async (mode: 'signin' | 'connect', cookie = '') => {
      const start = await site.inject({ url: `/auth/oidc/start?mode=${mode}`, headers: { host: HOST, cookie } });
      const location = new URL(String(start.headers.location));
      const state = location.searchParams.get('state')!;
      nonces.set(`code-${state}`, location.searchParams.get('nonce')!);
      const stateCookie = String(start.headers['set-cookie']).split(';')[0];
      return site.inject({ url: `/auth/oidc/callback?code=code-${state}&state=${state}`, headers: { host: HOST, cookie: [cookie, stateCookie].filter(Boolean).join('; ') } });
    };
    expect((await oidcRound('signin')).headers.location).toBe('/?signin=oidc_unlinked');

    const link = new URL(await mintArchiveSignInLink(db as never, { identityId: 'identity-7', runtimeBindingId: 'bot-1', publicUrl: SITE }));
    const signIn = await site.inject({ url: link.pathname, headers: { host: HOST } });
    const cookie = ([] as string[]).concat(signIn.headers['set-cookie'] ?? []).map((value) => value.split(';')[0]).join('; ');
    expect((await site.inject({ url: '/api/session', headers: { host: HOST, cookie } })).json()).toEqual({ signedIn: true, oidc: { label: 'Club ID', connected: false } });
    expect((await oidcRound('connect', cookie)).headers.location).toBe('/?connected=1');
    expect(db.tables.federatedSubjectLink.find((row) => row.issuer === issuer)).toMatchObject({ subject: 'member-sub', accountId: 'member-sub', identityId: 'identity-7' });

    const signedIn = await oidcRound('signin');
    expect(signedIn.headers.location).toBe('/');
    expect(String(signedIn.headers['set-cookie'])).toContain('wabp-archive-session=');
    await site.close();
  });
});
