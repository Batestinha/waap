import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CHAT_ARCHIVE_WEB_PATH } from '../chatArchive/chatArchiveWebHttp';
import { NATIVE_ARCHIVE_ISSUER } from '../chatArchive/chatArchiveWebConfig';
import {
  ArchiveMemberSessionStore,
  digest,
  isOpaqueToken,
  MEMBER_SESSION_ABSOLUTE_MS,
  NATIVE_ARCHIVE_INSTALLATION_ID,
  nativeArchiveActor,
  redeemArchiveSignInLink,
  sameToken
} from '../chatArchive/nativeArchiveAccess';
import { federatedAccountColumns, federatedAccountWhere } from '../identity/federatedSubjectLink';
import { OidcClient } from '../identity/oidcClient';
import { cookie } from './localAuth';

/**
 * WABP's own member archive site, served by the operator console process on its own port and origin.
 *
 * Members never reach the console: this server has its own cookies and only these routes. It signs members in
 * with one-time links from the bot (and, optionally, an OpenID Connect account they connected), then forwards
 * each archive read to the bot that knows them, exactly as an external archive site would: the bot's archive
 * read service decides what the member may see.
 */

const SESSION_COOKIE = 'wabp-archive-session';
const CSRF_COOKIE = 'wabp-archive-csrf';
const CSRF_HEADER = 'x-wabp-archive-csrf';
const OIDC_STATE_COOKIE = 'wabp-archive-oidc';
const MAX_READ_BODY = 16 * 1024;

export interface BotArchiveTarget { baseUrl: string; token: string }

export interface MemberArchiveSiteOptions {
  db: PrismaClient;
  /** Origins members open the site at (the first is canonical). */
  origins: string[];
  staticRoot: string;
  /** Where the bot of a runtime binding answers, and its internal token; null when unknown. */
  botTarget: (runtimeBindingId: string) => BotArchiveTarget | null;
  oidc?: { client: OidcClient; label: string } | undefined;
  fetchImpl?: typeof fetch | undefined;
  log?: ((line: string) => void) | undefined;
  now?: (() => number) | undefined;
}

interface PendingOidc { nonce: string; codeVerifier: string; redirectUri: string; mode: 'signin' | 'connect'; sessionId?: string | undefined; expiresAt: number }

export function createMemberArchiveSite(options: MemberArchiveSiteOptions): FastifyInstance {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const fetchImpl = options.fetchImpl ?? fetch;
  const sessions = new ArchiveMemberSessionStore(options.db, now);
  const pendingOidc = new Map<string, PendingOidc>();
  const server = fastify({ logger: false, bodyLimit: MAX_READ_BODY });
  const originFor = (request: FastifyRequest): string | null => {
    const host = request.headers.host;
    if (!host || host !== host.trim() || host.includes(',')) return null;
    return options.origins.find((origin) => new URL(origin).host.toLowerCase() === host.toLowerCase()) ?? null;
  };
  const secure = (request: FastifyRequest) => originFor(request)?.startsWith('https://') ?? false;
  const readCookie = (request: FastifyRequest, name: string): string | null => {
    for (const part of (request.headers.cookie ?? '').split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
    }
    return null;
  };
  const currentSession = async (request: FastifyRequest) => {
    const token = readCookie(request, SESSION_COOKIE);
    return token ? sessions.resolve(token) : null;
  };
  const startSession = async (request: FastifyRequest, reply: FastifyReply, input: { identityId: string; runtimeBindingId: string }) => {
    const issued = await sessions.issue(input);
    const maxAge = Math.floor(MEMBER_SESSION_ABSOLUTE_MS / 1000);
    reply.header('Set-Cookie', [
      cookie(SESSION_COOKIE, issued.sessionToken, { httpOnly: true, secure: secure(request), maxAge }),
      cookie(CSRF_COOKIE, issued.csrfToken, { httpOnly: false, secure: secure(request), maxAge })
    ]);
  };

  server.addHook('onRequest', async (request, reply) => {
    if (!originFor(request)) return reply.code(400).send({ error: 'Untrusted request host.' });
    void reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer')
      .header('x-frame-options', 'SAMEORIGIN');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      // State-changing calls come from this site's own pages only.
      if (request.headers.origin !== originFor(request)) return reply.code(403).send({ error: 'Request origin validation failed.' });
    }
  });

  // One-time link from the bot: sign in, then open the chat it points at.
  server.get('/s/:token', async (request, reply) => {
    void reply.header('cache-control', 'no-store');
    const { token } = z.object({ token: z.string() }).parse(request.params);
    const result = await redeemArchiveSignInLink(options.db, token, new Date(now()));
    if (!result.ok) {
      log(`[member-archive] sign-in link refused: ${result.reason}`);
      return reply.redirect(`/?${new URLSearchParams({ signin: result.reason })}`);
    }
    await startSession(request, reply, result);
    const query = z.object({ chatId: z.string().max(160).optional(), workspace: z.string().max(200).optional() }).passthrough()
      .safeParse(request.query);
    const next = new URLSearchParams();
    if (query.success && query.data.chatId) next.set('chatId', query.data.chatId);
    if (query.success && query.data.workspace) next.set('workspace', query.data.workspace);
    return reply.redirect(`/${next.size ? `?${next}` : ''}`);
  });

  server.get('/api/session', async (request, reply) => {
    void reply.header('cache-control', 'no-store');
    const session = await currentSession(request);
    let connected = false;
    if (session && options.oidc) {
      connected = Boolean(await options.db.federatedSubjectLink.findFirst({
        where: { issuer: options.oidc.client.issuer, identityId: session.identityId, revokedAt: null }, select: { identityId: true } }));
    }
    return {
      signedIn: Boolean(session),
      oidc: options.oidc ? { label: options.oidc.label, connected } : null
    };
  });

  server.post('/api/logout', async (request, reply) => {
    const token = readCookie(request, SESSION_COOKIE);
    if (token) await sessions.revoke(token);
    reply.header('Set-Cookie', [
      cookie(SESSION_COOKIE, '', { httpOnly: true, secure: secure(request), maxAge: 0 }),
      cookie(CSRF_COOKIE, '', { httpOnly: false, secure: secure(request), maxAge: 0 })
    ]);
    return reply.code(204).send();
  });

  // The archive browser's reads, forwarded to the member's bot with the member as actor.
  server.post('/api/read', async (request, reply) => {
    void reply.header('cache-control', 'no-store');
    const session = await currentSession(request);
    if (!session) return reply.code(401).send({ error: { code: 'unauthorized', message: 'Sign in again with a link from the bot.' } });
    const csrf = request.headers[CSRF_HEADER];
    if (typeof csrf !== 'string' || !isOpaqueToken(csrf) || !sameToken(digest(csrf), session.csrfTokenHash)) {
      return reply.code(403).send({ error: { code: 'forbidden', message: 'CSRF validation failed.' } });
    }
    const body = z.record(z.unknown()).parse(request.body);
    const target = options.botTarget(session.runtimeBindingId);
    if (!target) return reply.code(503).send({ error: { code: 'service_unavailable', message: 'The archive is temporarily unavailable.' } });
    const binding = await options.db.runtimeBinding.findUnique({ where: { id: session.runtimeBindingId }, select: { whatsAppAccountId: true } });
    const scopes = binding ? await options.db.unit.findMany({ where: { whatsAppAccountId: binding.whatsAppAccountId, kind: { not: 'ACCOUNT' }, chats: { some: {} } },
      select: { id: true }, take: 1024 }) : [];
    const { schemaVersion: _schemaVersion, actor: _actor, ...requested } = body;
    const envelope = {
      schemaVersion: 2,
      request: { ...requested, schemaVersion: 1, actor: nativeArchiveActor(session.identityId) },
      authorization: { installationId: NATIVE_ARCHIVE_INSTALLATION_ID, identityIds: [session.identityId],
        scopeIds: scopes.map((scope) => scope.id), expiresAt: new Date(now() + 60_000).toISOString() }
    };
    let upstream: Response;
    try {
      upstream = await fetchImpl(new URL(CHAT_ARCHIVE_WEB_PATH, target.baseUrl), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
        headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(envelope)
      });
    } catch {
      return reply.code(503).send({ error: { code: 'service_unavailable', message: 'The archive is temporarily unavailable.' } });
    }
    reply.code(upstream.status);
    for (const name of ['content-type', 'content-disposition', 'content-security-policy']) {
      const value = upstream.headers.get(name);
      if (value) reply.header(name, value);
    }
    return reply.send(Buffer.from(await upstream.arrayBuffer()));
  });

  if (options.oidc) {
    const { client } = options.oidc;
    server.get('/auth/oidc/start', async (request, reply) => {
      const origin = originFor(request)!;
      const mode = z.object({ mode: z.enum(['signin', 'connect']).default('signin') }).passthrough().parse(request.query).mode;
      const session = mode === 'connect' ? await currentSession(request) : null;
      if (mode === 'connect' && !session) return reply.redirect('/?signin=required');
      const redirectUri = `${origin}/auth/oidc/callback`;
      const authorization = await client.authorizationRequest(redirectUri);
      for (const [state, entry] of pendingOidc) if (entry.expiresAt < now()) pendingOidc.delete(state);
      if (pendingOidc.size > 1000) pendingOidc.delete(pendingOidc.keys().next().value!);
      pendingOidc.set(authorization.state, { nonce: authorization.nonce, codeVerifier: authorization.codeVerifier, redirectUri,
        mode, sessionId: session?.sessionId, expiresAt: now() + 10 * 60_000 });
      reply.header('Set-Cookie', cookie(OIDC_STATE_COOKIE, authorization.state, { httpOnly: true, secure: secure(request), maxAge: 600 }));
      return reply.redirect(authorization.url);
    });
    server.get('/auth/oidc/callback', async (request, reply) => {
      const query = z.object({ code: z.string().max(4096).optional(), state: z.string().max(256).optional() }).passthrough().safeParse(request.query);
      const state = query.success ? query.data.state : undefined;
      const pending = state ? pendingOidc.get(state) : undefined;
      if (state) pendingOidc.delete(state);
      const refuse = (reason: string, code = 'oidc_failed') => {
        log(`[member-archive] OIDC refused: ${reason}`);
        return reply.redirect(`/?${new URLSearchParams({ signin: code })}`);
      };
      if (!pending || !query.success || !query.data.code || readCookie(request, OIDC_STATE_COOKIE) !== state || pending.expiresAt < now()) {
        return refuse('unknown, expired or foreign state');
      }
      let subject: string;
      try {
        subject = (await client.completeAuthorization({ code: query.data.code, redirectUri: pending.redirectUri,
          codeVerifier: pending.codeVerifier, nonce: pending.nonce })).sub;
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
      if (pending.mode === 'connect') {
        const session = await currentSession(request);
        if (!session || session.sessionId !== pending.sessionId) return refuse('connect without the same signed-in session');
        const existing = await options.db.federatedSubjectLink.findUnique({
          where: { issuer_identityId: { issuer: client.issuer, identityId: session.identityId } } });
        if (existing && (existing.subject !== subject || existing.revokedAt)) return refuse('identity already linked to another account', 'oidc_conflict');
        if (!existing) {
          await options.db.federatedSubjectLink.create({ data: { issuer: client.issuer, subject,
            ...federatedAccountColumns(subject), identityId: session.identityId, verifiedAt: new Date(now()) } });
          log(`[member-archive] connected ${client.issuer} account to identity ${session.identityId}.`);
        }
        return reply.redirect('/?connected=1');
      }
      const link = await options.db.federatedSubjectLink.findFirst({
        where: { issuer: client.issuer, subject, ...federatedAccountWhere(subject), revokedAt: null },
        orderBy: { verifiedAt: 'desc' }, select: { identityId: true } });
      if (!link) return refuse(`no WhatsApp identity is connected to ${subject}`, 'oidc_unlinked');
      // Native links must still be valid: an operator revoking the WhatsApp sign-in revokes this way in too.
      const native = await options.db.federatedSubjectLink.findUnique({
        where: { issuer_identityId: { issuer: NATIVE_ARCHIVE_ISSUER, identityId: link.identityId } }, select: { revokedAt: true } });
      if (!native || native.revokedAt) return refuse('the WhatsApp sign-in of this identity is revoked or missing', 'oidc_unlinked');
      const previous = await options.db.archiveMemberSession.findFirst({ where: { identityId: link.identityId },
        orderBy: { createdAt: 'desc' }, select: { runtimeBindingId: true } });
      if (!previous) return refuse('no bot has signed this identity in yet', 'oidc_unlinked');
      await startSession(request, reply, { identityId: link.identityId, runtimeBindingId: previous.runtimeBindingId });
      const cookies = ([] as string[]).concat((reply.getHeader('Set-Cookie') as string[] | string | undefined) ?? []);
      reply.header('Set-Cookie', [...cookies, cookie(OIDC_STATE_COOKIE, '', { httpOnly: true, secure: secure(request), maxAge: 0 })]);
      return reply.redirect('/');
    });
  }

  // The member app (dist/member-archive-client), with SPA fallback.
  server.get('/*', async (request, reply) => {
    const pathname = decodeURIComponent(request.url.split('?', 1)[0] ?? '/');
    const asset = path.normalize(pathname).replace(/^(\.\.[/\\])+/u, '');
    const file = path.join(options.staticRoot, asset);
    if (file.startsWith(options.staticRoot) && pathname !== '/' && existsSync(file) && statSync(file).isFile()) {
      return reply.header('cache-control', 'public, max-age=31536000, immutable').type(contentType(file)).send(readFileSync(file));
    }
    const index = path.join(options.staticRoot, 'archive.html');
    if (!existsSync(index)) return reply.code(503).send('The member archive site is not built.');
    return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(readFileSync(index));
  });

  const prune = setInterval(() => { void sessions.prune().catch(() => undefined); }, 60 * 60 * 1000);
  prune.unref();
  server.addHook('onClose', async () => clearInterval(prune));
  return server;
}

function contentType(file: string): string {
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  if (file.endsWith('.png')) return 'image/png';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}
