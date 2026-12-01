import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { cookie, LocalOperatorConsoleAuth, safeReturnTo } from './localAuth';
import type { LocalAccountStore, LocalSessionRecord } from './localAccounts';
import type { OperatorConsoleAuthDescriptor, OperatorConsoleBrowserAuthRoute } from './authProvider';
import { OidcClient, type OidcIdTokenClaims } from '../identity/oidcClient';
import type { OperatorConsoleConfig } from './types';

/** Who may operate the console after signing in at the provider. Any matching rule admits; none set admits nobody. */
export interface OidcOperatorPolicy {
  subjects: string[];
  emails: string[];
  groups: string[];
}

const PENDING_COOKIE = 'wabp-oidc-state';
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 1000;

interface PendingSignIn { nonce: string; codeVerifier: string; returnTo: string; redirectUri: string; expiresAt: number }

const OIDC_ROUTES: Array<{ method: 'GET' | 'POST'; path: string; route: OperatorConsoleBrowserAuthRoute }> = [
  { method: 'GET', path: '/api/v1/auth/provider', route: { kind: 'provider', requiresCsrf: false, signsOut: false, allowCrossSiteNavigation: false } },
  { method: 'GET', path: '/api/v1/auth/login', route: { kind: 'login', requiresCsrf: false, signsOut: false, allowCrossSiteNavigation: false } },
  // The provider sends the browser back here with a top-level navigation from its own site.
  { method: 'GET', path: '/api/v1/auth/callback', route: { kind: 'callback', requiresCsrf: false, signsOut: false, allowCrossSiteNavigation: true } },
  { method: 'POST', path: '/api/v1/auth/logout', route: { kind: 'logout', requiresCsrf: true, signsOut: true, allowCrossSiteNavigation: false } },
  { method: 'POST', path: '/api/v1/auth/logout/workspace', route: { kind: 'workspace-logout', requiresCsrf: true, signsOut: true, allowCrossSiteNavigation: false } }
];

/**
 * Console sign-in through any OpenID Connect provider. The provider proves who the person is; the operator
 * policy decides whether they may operate this console. Sessions, CSRF and sign-out are the built-in
 * provider's, so a provider outage never ends a session that is already signed in.
 */
export class OidcOperatorConsoleAuth extends LocalOperatorConsoleAuth {
  override readonly kind = 'oidc' as const;
  private readonly pending = new Map<string, PendingSignIn>();

  constructor(
    config: OperatorConsoleConfig,
    store: LocalAccountStore,
    private readonly client: OidcClient,
    private readonly policy: OidcOperatorPolicy,
    private readonly label: string,
    log?: (line: string) => void,
    now?: () => number
  ) {
    super(config, store, log, now);
    if (!policy.subjects.length && !policy.emails.length && !policy.groups.length) {
      throw new Error('OIDC console sign-in needs at least one of WABP_CONSOLE_OIDC_ALLOWED_SUBJECTS, _ALLOWED_EMAILS or _ALLOWED_GROUPS.');
    }
  }

  override async init(): Promise<void> {
    // No setup code: operators come from the provider.
    this.startSessionPruning();
  }

  override async describe(): Promise<OperatorConsoleAuthDescriptor> {
    return { provider: 'oidc', productLabel: this.label, hub: false };
  }

  override browserAuthRoute(request: FastifyRequest): OperatorConsoleBrowserAuthRoute | null {
    const pathname = request.url.split('?', 1)[0];
    return OIDC_ROUTES.find((entry) => entry.method === request.method && entry.path === pathname)?.route ?? null;
  }

  protected override principalIdentity(session: LocalSessionRecord): { operatorId: string; displayName: string } {
    // The provider's subject: federated links of this issuer name the same person by it.
    return {
      operatorId: session.account.externalSubject ?? `local:${session.account.id}`,
      displayName: session.account.displayName || session.account.username
    };
  }

  override registerRoutes(server: FastifyInstance): void {
    server.get('/api/v1/auth/provider', async () => this.describe());
    server.get('/api/v1/auth/login', async (request, reply) => {
      const origin = this.originForHost(request.headers.host);
      if (!origin) return reply.code(400).send({ error: 'Untrusted request host.' });
      const query = z.object({ returnTo: z.string().max(2048).optional() }).passthrough().safeParse(request.query);
      const redirectUri = `${origin}/api/v1/auth/callback`;
      const authorization = await this.client.authorizationRequest(redirectUri);
      this.prunePending();
      this.pending.set(authorization.state, {
        nonce: authorization.nonce, codeVerifier: authorization.codeVerifier, redirectUri,
        returnTo: safeReturnTo(query.success ? query.data.returnTo : undefined), expiresAt: this.now() + PENDING_TTL_MS
      });
      reply.header('Set-Cookie', cookie(PENDING_COOKIE, authorization.state,
        { httpOnly: true, secure: this.isSecureRequest(request), maxAge: PENDING_TTL_MS / 1000 }));
      return reply.redirect(authorization.url);
    });
    server.get('/api/v1/auth/callback', async (request, reply) => this.callback(request, reply));
    const signOut = async (request: FastifyRequest, reply: FastifyReply, providerLogout: boolean) => {
      const token = this.readSessionToken(request);
      if (token) await this.store.revokeSession(token);
      this.clearCookies(request, reply);
      if (!providerLogout) return reply.code(204).send();
      const origin = this.originForHost(request.headers.host) ?? this.config.publicOrigin;
      const signedOut = `${origin}/login?signedOut=1`;
      return reply.send({ logoutUrl: await this.client.endSessionUrl(signedOut) ?? '/login?signedOut=1' });
    };
    server.post('/api/v1/auth/logout', (request, reply) => signOut(request, reply, false));
    server.post('/api/v1/auth/logout/workspace', (request, reply) => signOut(request, reply, true));
  }

  private async callback(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = z.object({ code: z.string().min(1).max(4096).optional(), state: z.string().min(1).max(256).optional(),
      error: z.string().max(200).optional() }).passthrough().safeParse(request.query);
    const fail = (reason: string) => {
      this.log(`[operator-console] OIDC sign-in refused: ${reason}`);
      return reply.redirect(`/login?${new URLSearchParams({ error: 'signin_failed' })}`);
    };
    if (!query.success || !query.data.state) return fail('malformed callback');
    const stateCookie = request.headers.cookie?.split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${PENDING_COOKIE}=`))?.slice(PENDING_COOKIE.length + 1);
    const pending = this.pending.get(query.data.state);
    this.pending.delete(query.data.state);
    if (!pending || stateCookie !== query.data.state || pending.expiresAt < this.now()) return fail('unknown, expired or foreign sign-in state');
    if (query.data.error || !query.data.code) return fail(`provider returned ${query.data.error ?? 'no code'}`);
    let claims: OidcIdTokenClaims;
    try {
      claims = await this.client.completeAuthorization({ code: query.data.code, redirectUri: pending.redirectUri,
        codeVerifier: pending.codeVerifier, nonce: pending.nonce });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (!operatorAllowed(claims, this.policy)) return fail(`subject ${claims.sub} is not an allowed operator`);
    const account = await this.store.upsertExternalAccount({ issuer: this.client.issuer, subject: claims.sub,
      displayName: claims.name ?? claims.preferred_username ?? claims.email ?? claims.sub });
    if (account.disabledAt) return fail(`account ${account.username} is disabled`);
    await this.setSessionCookies(request, reply, account.id);
    reply.header('Set-Cookie', [
      ...([] as string[]).concat((reply.getHeader('Set-Cookie') as string[] | string | undefined) ?? []),
      cookie(PENDING_COOKIE, '', { httpOnly: true, secure: this.isSecureRequest(request), maxAge: 0 })
    ]);
    this.log(`[operator-console] ${account.displayName ?? account.username} signed in through ${this.client.issuer}.`);
    return reply.redirect(pending.returnTo);
  }

  private prunePending(): void {
    const now = this.now();
    for (const [state, entry] of this.pending) if (entry.expiresAt < now) this.pending.delete(state);
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
  }
}

export function operatorAllowed(claims: OidcIdTokenClaims, policy: OidcOperatorPolicy): boolean {
  if (policy.subjects.includes(claims.sub)) return true;
  if (claims.email && claims.email_verified === true && policy.emails.includes(claims.email.toLowerCase())) return true;
  return Boolean(claims.groups?.some((group) => policy.groups.includes(group)));
}
