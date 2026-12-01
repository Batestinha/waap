import { createHash, createPublicKey, randomBytes, verify as verifySignature, type JsonWebKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';

/**
 * A small OpenID Connect relying party for any standards-compliant provider (Keycloak, Authentik, Authelia,
 * Microsoft Entra ID, Google...): discovery, authorization code with PKCE (S256), and ID-token verification
 * (RS256/ES256 signature from the provider's JWKS, issuer, audience, authorized party, nonce, lifetime).
 */

const MAX_DOCUMENT_BYTES = 262_144;
const METADATA_CACHE_MS = 10 * 60_000;
const CLOCK_TOLERANCE_SECONDS = 60;
const MAX_ID_TOKEN_AGE_SECONDS = 15 * 60;

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  jwks_uri: z.string().url(),
  end_session_endpoint: z.string().url().optional()
}).passthrough();

const jwksSchema = z.object({ keys: z.array(z.record(z.unknown())).min(1).max(64) }).passthrough();
const tokenResponseSchema = z.object({ id_token: z.string().min(1).max(32_768), token_type: z.string().optional() }).passthrough();
const headerSchema = z.object({ alg: z.enum(['RS256', 'ES256']), kid: z.string().min(1).max(256).optional() }).passthrough()
  .superRefine((header, context) => {
    for (const forbidden of ['crit', 'jku', 'jwk', 'x5u'] as const) {
      if (Object.hasOwn(header, forbidden)) context.addIssue({ code: z.ZodIssueCode.custom, message: 'forbidden JWT header' });
    }
  });
const claimsSchema = z.object({
  iss: z.string(),
  sub: z.string().min(1).max(255),
  aud: z.union([z.string(), z.array(z.string()).min(1)]),
  azp: z.string().optional(),
  exp: z.number().int().positive(),
  iat: z.number().int().positive(),
  nbf: z.number().int().positive().optional(),
  nonce: z.string().optional(),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  name: z.string().optional(),
  preferred_username: z.string().optional(),
  groups: z.array(z.string()).optional()
}).passthrough();

export type OidcIdTokenClaims = z.infer<typeof claimsSchema>;
export type OidcDiscovery = z.infer<typeof discoverySchema>;

export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes?: string[] | undefined;
}

export interface OidcAuthorizationRequest {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
}

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcError';
  }
}

export function parseOidcIssuer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new OidcError('The OIDC issuer must be an absolute https URL.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new OidcError('The OIDC issuer must be an absolute https URL without credentials, query or fragment.');
  }
  return url.toString().replace(/\/$/u, '');
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

export class OidcClient {
  readonly issuer: string;
  private discovery: { value: OidcDiscovery; expiresAt: number } | null = null;
  private jwks: { value: z.infer<typeof jwksSchema>; expiresAt: number } | null = null;

  constructor(
    private readonly config: OidcClientConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {
    this.issuer = parseOidcIssuer(config.issuer);
    if (!config.clientId.trim()) throw new OidcError('The OIDC client id is required.');
  }

  async metadata(): Promise<OidcDiscovery> {
    if (this.discovery && this.discovery.expiresAt > this.now()) return this.discovery.value;
    const value = discoverySchema.parse(await this.getJson(`${this.issuer}/.well-known/openid-configuration`));
    if (value.issuer.replace(/\/$/u, '') !== this.issuer) throw new OidcError('The provider reported a different issuer.');
    this.discovery = { value, expiresAt: this.now() + METADATA_CACHE_MS };
    return value;
  }

  /** A fresh authorization request: send the browser to `url`, keep state, nonce and verifier server-side. */
  async authorizationRequest(redirectUri: string): Promise<OidcAuthorizationRequest> {
    const metadata = await this.metadata();
    const state = base64Url(randomBytes(32));
    const nonce = base64Url(randomBytes(32));
    const codeVerifier = base64Url(randomBytes(48));
    const url = new URL(metadata.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', (this.config.scopes?.length ? this.config.scopes : ['openid', 'profile', 'email']).join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', base64Url(createHash('sha256').update(codeVerifier).digest()));
    url.searchParams.set('code_challenge_method', 'S256');
    return { url: url.toString(), state, nonce, codeVerifier };
  }

  /** Exchanges the authorization code and returns the verified ID-token claims. */
  async completeAuthorization(input: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<OidcIdTokenClaims> {
    const metadata = await this.metadata();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      client_id: this.config.clientId
    });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (this.config.clientSecret) {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`).toString('base64')}`;
    }
    const response = await this.fetchImpl(metadata.token_endpoint, {
      method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new OidcError(`The provider refused the authorization code (${response.status}).`);
    const token = tokenResponseSchema.parse(JSON.parse(await boundedText(response)));
    return this.verifyIdToken(token.id_token, input.nonce);
  }

  async verifyIdToken(idToken: string, expectedNonce: string): Promise<OidcIdTokenClaims> {
    const parts = idToken.split('.');
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))) throw new OidcError('Malformed ID token.');
    const header = headerSchema.parse(JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')));
    const claims = claimsSchema.parse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')));
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2]!, 'base64url');
    const valid = (await this.signingKeys(header.kid, header.alg)).some((key) => header.alg === 'RS256'
      ? verifySignature('RSA-SHA256', signed, key, signature)
      : verifySignature('SHA256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature));
    if (!valid) throw new OidcError('The ID token signature is invalid.');
    const nowSeconds = Math.floor(this.now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss.replace(/\/$/u, '') !== this.issuer) throw new OidcError('The ID token comes from another issuer.');
    if (!audiences.includes(this.config.clientId)) throw new OidcError('The ID token is for another client.');
    if (audiences.length > 1 && claims.azp !== this.config.clientId) throw new OidcError('The ID token names another authorized party.');
    if (claims.exp + CLOCK_TOLERANCE_SECONDS < nowSeconds) throw new OidcError('The ID token has expired.');
    if (claims.nbf && claims.nbf - CLOCK_TOLERANCE_SECONDS > nowSeconds) throw new OidcError('The ID token is not valid yet.');
    if (claims.iat - CLOCK_TOLERANCE_SECONDS > nowSeconds || nowSeconds - claims.iat > MAX_ID_TOKEN_AGE_SECONDS) {
      throw new OidcError('The ID token was not issued just now.');
    }
    if (!claims.nonce || claims.nonce !== expectedNonce) throw new OidcError('The ID token nonce does not match this sign-in.');
    return claims;
  }

  /** Provider sign-out URL, when it offers one. */
  async endSessionUrl(postLogoutRedirectUri: string): Promise<string | null> {
    const metadata = await this.metadata().catch(() => null);
    if (!metadata?.end_session_endpoint) return null;
    const url = new URL(metadata.end_session_endpoint);
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
    return url.toString();
  }

  /** Keys that may have signed the token: the one named by kid, or every matching key when it names none. */
  private async signingKeys(kid: string | undefined, alg: 'RS256' | 'ES256'): Promise<KeyObject[]> {
    for (const refresh of [false, true]) {
      const jwks = await this.loadJwks(refresh);
      const candidates = jwks.keys.filter((key) => (kid === undefined || key.kid === kid)
        && (key.use === undefined || key.use === 'sig') && (key.alg === undefined || key.alg === alg)
        && (alg === 'RS256' ? key.kty === 'RSA' : key.kty === 'EC' && key.crv === 'P-256'));
      if (candidates.length) return candidates.map((key) => createPublicKey({ key: key as JsonWebKey, format: 'jwk' }));
    }
    throw new OidcError('No signing key of the provider matches the ID token.');
  }

  private async loadJwks(forceRefresh: boolean): Promise<z.infer<typeof jwksSchema>> {
    if (!forceRefresh && this.jwks && this.jwks.expiresAt > this.now()) return this.jwks.value;
    const value = jwksSchema.parse(await this.getJson((await this.metadata()).jwks_uri));
    this.jwks = { value, expiresAt: this.now() + METADATA_CACHE_MS };
    return value;
  }

  private async getJson(url: string): Promise<unknown> {
    const response = await this.fetchImpl(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new OidcError(`The provider answered ${response.status} for ${new URL(url).pathname}.`);
    return JSON.parse(await boundedText(response));
  }
}

async function boundedText(response: Response): Promise<string> {
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new OidcError('The provider response is too large.');
  return text;
}
