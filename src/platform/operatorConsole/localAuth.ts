import { platformName } from './brand';
import { createHash, randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  OPERATOR_CONSOLE_APPLICATION_KEY,
  OperatorConsoleAuthenticationError,
  LOCAL_OPERATOR_CONSOLE_OWNER,
  type OperatorConsoleAuthDescriptor,
  type OperatorConsoleAuthProvider,
  type OperatorConsoleBrowserAuthRoute,
  type OperatorConsoleOwner,
  type OperatorConsolePrincipal
} from './authProvider';
import { readCookie } from './auth';
import {
  LOCAL_SESSION_ABSOLUTE_MS,
  LocalAccountStore,
  normalizeUsername,
  safeEqualStrings,
  tokenDigest,
  validateNewCredentials,
  type LocalSessionRecord
} from './localAccounts';
import type { OperatorConsoleConfig } from './types';

export const LOCAL_CSRF_HEADER = 'x-wabp-csrf' as const;
const SECURE_SESSION_COOKIE = '__Host-wabp-session';
const SECURE_CSRF_COOKIE = '__Host-wabp-csrf';
const PLAIN_SESSION_COOKIE = 'wabp-session';
const PLAIN_CSRF_COOKIE = 'wabp-csrf';

const opaqueTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const credentialsSchema = z.object({
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(4096)
}).strict();
const setupSchema = credentialsSchema.extend({ setupCode: z.string().min(1).max(64) }).strict();
const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(4096),
  newPassword: z.string().min(1).max(4096)
}).strict();

/** Failed sign-ins allowed per client address and per username in one window. */
const LOGIN_FAILURE_LIMIT = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const SETUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

interface LocalRoute { method: 'GET' | 'POST'; path: string; route: OperatorConsoleBrowserAuthRoute }

const LOCAL_ROUTES: LocalRoute[] = [
  { method: 'GET', path: '/api/v1/auth/provider', route: plainRoute('provider') },
  { method: 'GET', path: '/api/v1/auth/login', route: plainRoute('login') },
  { method: 'GET', path: '/api/v1/auth/hub', route: plainRoute('hub') },
  { method: 'POST', path: '/api/v1/auth/local/login', route: plainRoute('local-login') },
  { method: 'POST', path: '/api/v1/auth/local/setup', route: plainRoute('local-setup') },
  { method: 'POST', path: '/api/v1/auth/logout', route: { kind: 'logout', requiresCsrf: true, signsOut: true, allowCrossSiteNavigation: false } },
  { method: 'POST', path: '/api/v1/auth/logout/workspace', route: { kind: 'workspace-logout', requiresCsrf: true, signsOut: true, allowCrossSiteNavigation: false } }
];

function plainRoute(kind: string): OperatorConsoleBrowserAuthRoute {
  return { kind, requiresCsrf: false, signsOut: false, allowCrossSiteNavigation: false };
}

/**
 * Built-in console sign-in: accounts and sessions live in waap's own database,
 * so a fresh installation needs no external identity service. The first owner
 * is created once, with a setup code printed to the console log, which keeps
 * anyone else who can reach the port from claiming the installation first.
 */
export class LocalOperatorConsoleAuth implements OperatorConsoleAuthProvider {
  readonly kind: 'local' | 'oidc' = 'local';
  readonly owner: OperatorConsoleOwner = LOCAL_OPERATOR_CONSOLE_OWNER;
  private setupCode: string | null = null;
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  protected readonly sessions = new WeakMap<FastifyRequest, LocalSessionRecord>();
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(
    protected readonly config: OperatorConsoleConfig,
    protected readonly store: LocalAccountStore,
    protected readonly log: (line: string) => void = (line) => console.log(line),
    protected readonly now: () => number = Date.now
  ) {}

  /** Prints the setup code when no account exists yet and starts session pruning. */
  async init(): Promise<void> {
    await this.ensureSetupCode();
    this.startSessionPruning();
  }

  /** Hourly removal of sessions that can no longer be used. */
  protected startSessionPruning(): void {
    this.pruneTimer ??= setInterval(() => { void this.store.pruneSessions().catch(() => undefined); }, 60 * 60 * 1000);
    this.pruneTimer.unref();
  }

  close(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
  }

  async describe(): Promise<OperatorConsoleAuthDescriptor> {
    return {
      provider: this.kind,
      productLabel: platformName,
      hub: false,
      setupRequired: await this.ensureSetupCode()
    };
  }

  originForHost(hostHeader: string | undefined): string | null {
    if (!hostHeader || hostHeader !== hostHeader.trim() || hostHeader.includes(',')) return null;
    const normalized = hostHeader.toLowerCase();
    return this.config.allowedOrigins.find((origin) => new URL(origin).host.toLowerCase() === normalized) ?? null;
  }

  browserAuthRoute(request: FastifyRequest): OperatorConsoleBrowserAuthRoute | null {
    const pathname = request.url.split('?', 1)[0];
    return LOCAL_ROUTES.find((entry) => entry.method === request.method && entry.path === pathname)?.route ?? null;
  }

  viewerSessionKey(request: FastifyRequest): string {
    return createHash('sha256').update(this.readSessionToken(request) ?? '').digest('hex');
  }

  async authenticateRequest(request: FastifyRequest): Promise<OperatorConsolePrincipal> {
    const origin = this.originForHost(request.headers.host);
    const token = this.readSessionToken(request);
    if (!origin || !token) throw new OperatorConsoleAuthenticationError(401, 'Authentication required.');
    let session: LocalSessionRecord | null;
    try {
      session = await this.store.resolveSession(token);
    } catch {
      throw new OperatorConsoleAuthenticationError(503, 'Operator-console authorization is unavailable.');
    }
    if (!session) throw new OperatorConsoleAuthenticationError(401, 'Authentication required.', 'session_signed_out');
    this.sessions.set(request, session);
    return {
      schemaVersion: 1,
      applicationKey: OPERATOR_CONSOLE_APPLICATION_KEY,
      origin,
      provider: this.kind,
      ...this.principalIdentity(session),
      authorizationKind: 'owner',
      accountStatus: 'ACTIVE',
      permissions: { launch: true, full: session.account.role === 'owner' }
    };
  }

  requireCsrf(request: FastifyRequest): void {
    const secure = this.isSecureRequest(request);
    const cookie = opaqueTokenSchema.safeParse(readCookie(request.headers.cookie, secure ? SECURE_CSRF_COOKIE : PLAIN_CSRF_COOKIE));
    const rawHeader = request.headers[LOCAL_CSRF_HEADER];
    const header = opaqueTokenSchema.safeParse(Array.isArray(rawHeader) ? undefined : rawHeader);
    const session = this.sessions.get(request);
    if (
      !cookie.success || !header.success || !safeEqualStrings(cookie.data, header.data)
      || (session && !safeEqualStrings(tokenDigest(header.data), session.csrfTokenHash))
    ) {
      throw Object.assign(new Error('CSRF validation failed.'), { statusCode: 403 });
    }
  }

  registerRoutes(server: FastifyInstance): void {
    server.get('/api/v1/auth/provider', async () => this.describe());
    server.get('/api/v1/auth/hub', async (_request, reply) => reply.redirect('/'));
    server.get('/api/v1/auth/login', async (request, reply) => {
      const query = z.object({ returnTo: z.string().max(2048).optional() }).passthrough().safeParse(request.query);
      const returnTo = safeReturnTo(query.success ? query.data.returnTo : undefined);
      return reply.redirect(`/login?${new URLSearchParams({ returnTo })}`);
    });
    server.post('/api/v1/auth/local/setup', async (request, reply) => {
      const body = setupSchema.parse(request.body);
      this.consumeAttempt(request, '');
      const code = await this.ensureSetupCode() ? this.setupCode : null;
      if (!code || !safeEqualStrings(normalizeSetupCode(body.setupCode), code)) {
        return reply.code(403).send({ error: 'That setup code is not valid. Use the code printed in the console log.' });
      }
      const username = normalizeUsername(body.username);
      const problem = validateNewCredentials(username, body.password);
      if (problem) return reply.code(400).send({ error: problem });
      const account = await this.store.createFirstOwner(username, body.password);
      if (!account) return reply.code(409).send({ error: 'This console already has an owner. Sign in instead.' });
      this.setupCode = null;
      this.clearAttempts(request, username);
      this.log(`[operator-console] Created the console owner "${account.username}".`);
      return this.startSession(request, reply, account.id);
    });
    server.post('/api/v1/auth/local/login', async (request, reply) => {
      const body = credentialsSchema.parse(request.body);
      const username = normalizeUsername(body.username);
      this.consumeAttempt(request, username);
      const account = await this.store.verifyCredentials(username, body.password);
      if (!account) return reply.code(401).send({ error: 'Wrong username or password.' });
      this.clearAttempts(request, username);
      return this.startSession(request, reply, account.id);
    });
    const signOut = async (request: FastifyRequest, reply: FastifyReply, body: unknown) => {
      const token = this.readSessionToken(request);
      if (token) await this.store.revokeSession(token);
      this.clearCookies(request, reply);
      return body === undefined ? reply.code(204).send() : reply.send(body);
    };
    server.post('/api/v1/auth/logout', (request, reply) => signOut(request, reply, undefined));
    server.post('/api/v1/auth/logout/workspace', (request, reply) =>
      signOut(request, reply, { logoutUrl: '/login?signedOut=1' }));
    // Authenticated: reached through the console's API hook (session + CSRF).
    server.post('/api/v1/auth/local/password', async (request, reply) => {
      const session = this.sessions.get(request);
      if (!session) return reply.code(401).send({ error: 'Authentication required.' });
      const body = passwordChangeSchema.parse(request.body);
      const problem = validateNewCredentials(session.account.username, body.newPassword);
      if (problem) return reply.code(400).send({ error: problem });
      this.consumeAttempt(request, session.account.username);
      if (!await this.store.verifyCredentials(session.account.username, body.currentPassword)) {
        return reply.code(403).send({ error: 'The current password is wrong.' });
      }
      await this.store.setPassword(session.account.id, body.newPassword);
      this.log(`[operator-console] Changed the password of "${session.account.username}"; its other sessions were signed out.`);
      return this.startSession(request, reply, session.account.id);
    });
  }

  /** Who the session's account is, as the console and its audits see it. */
  protected principalIdentity(session: LocalSessionRecord): { operatorId: string; displayName: string } {
    return { operatorId: `local:${session.account.id}`, displayName: session.account.username };
  }

  protected async startSession(request: FastifyRequest, reply: FastifyReply, accountId: string): Promise<FastifyReply> {
    await this.setSessionCookies(request, reply, accountId);
    return reply.send({ ok: true });
  }

  /** Issues a session for the account and sets its session and CSRF cookies on the reply. */
  protected async setSessionCookies(request: FastifyRequest, reply: FastifyReply, accountId: string): Promise<void> {
    const issued = await this.store.issueSession(accountId, request.headers['user-agent']);
    const secure = this.isSecureRequest(request);
    const maxAge = Math.floor(LOCAL_SESSION_ABSOLUTE_MS / 1000);
    reply.header('Set-Cookie', [
      cookie(secure ? SECURE_SESSION_COOKIE : PLAIN_SESSION_COOKIE, issued.sessionToken, { httpOnly: true, secure, maxAge }),
      cookie(secure ? SECURE_CSRF_COOKIE : PLAIN_CSRF_COOKIE, issued.csrfToken, { httpOnly: false, secure, maxAge })
    ]);
  }

  protected clearCookies(request: FastifyRequest, reply: FastifyReply): void {
    const secure = this.isSecureRequest(request);
    reply.header('Set-Cookie', [
      cookie(secure ? SECURE_SESSION_COOKIE : PLAIN_SESSION_COOKIE, '', { httpOnly: true, secure, maxAge: 0 }),
      cookie(secure ? SECURE_CSRF_COOKIE : PLAIN_CSRF_COOKIE, '', { httpOnly: false, secure, maxAge: 0 })
    ]);
  }

  protected readSessionToken(request: FastifyRequest): string | null {
    const name = this.isSecureRequest(request) ? SECURE_SESSION_COOKIE : PLAIN_SESSION_COOKIE;
    const parsed = opaqueTokenSchema.safeParse(readCookie(request.headers.cookie, name));
    return parsed.success ? parsed.data : null;
  }

  /** The browser-facing scheme is the configured origin's, not the (possibly proxied) socket's. */
  protected isSecureRequest(request: FastifyRequest): boolean {
    const origin = this.originForHost(request.headers.host);
    return origin !== null && origin.startsWith('https://');
  }

  /** Counts a sign-in attempt; refuses once the address or the username failed too often. */
  protected consumeAttempt(request: FastifyRequest, username: string): void {
    const now = this.now();
    for (const key of [`ip:${request.ip}`, ...(username ? [`user:${username}`] : [])]) {
      const entry = this.failures.get(key);
      const current = entry && entry.resetAt > now ? entry : { count: 0, resetAt: now + LOGIN_FAILURE_WINDOW_MS };
      if (current.count >= LOGIN_FAILURE_LIMIT) {
        throw new OperatorConsoleAuthenticationError(429, 'Too many sign-in attempts. Wait a few minutes and try again.');
      }
      current.count += 1;
      this.failures.set(key, current);
    }
    if (this.failures.size > 10_000) {
      for (const [key, entry] of this.failures) if (entry.resetAt <= now) this.failures.delete(key);
    }
  }

  protected clearAttempts(request: FastifyRequest, username: string): void {
    this.failures.delete(`ip:${request.ip}`);
    this.failures.delete(`user:${username}`);
  }

  /** True while no account exists; creates and logs a setup code the first time. */
  private async ensureSetupCode(): Promise<boolean> {
    if (await this.store.accountCount() > 0) {
      this.setupCode = null;
      return false;
    }
    if (!this.setupCode) {
      this.setupCode = generateSetupCode();
      this.log([
        '[operator-console] No console owner exists yet.',
        `[operator-console] Open ${this.config.publicOrigin}/login and create one with this setup code: ${this.setupCode}`,
        '[operator-console] The code changes every time the console restarts until an owner exists.'
      ].join('\n'));
    }
    return true;
  }
}

function generateSetupCode(): string {
  let code = '';
  for (let index = 0; index < 12; index += 1) {
    if (index && index % 4 === 0) code += '-';
    code += SETUP_CODE_ALPHABET[randomInt(SETUP_CODE_ALPHABET.length)];
  }
  return code;
}

function normalizeSetupCode(value: string): string {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return compact.replace(/(.{4})(?=.)/g, '$1-');
}

export function safeReturnTo(value: string | undefined): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '/';
}

export function cookie(name: string, value: string, options: { httpOnly: boolean; secure: boolean; maxAge: number }): string {
  return [
    `${name}=${value}`,
    'Path=/',
    `Max-Age=${options.maxAge}`,
    'SameSite=Lax',
    ...(options.httpOnly ? ['HttpOnly'] : []),
    ...(options.secure ? ['Secure'] : [])
  ].join('; ');
}
