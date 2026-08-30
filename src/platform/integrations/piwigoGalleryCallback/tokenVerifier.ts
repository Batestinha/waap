import {
  constants,
  createPublicKey,
  verify as verifySignature,
  type JsonWebKey,
  type KeyObject
} from 'node:crypto';
import { z } from 'zod';
import type { PiwigoGalleryCallbackOidcConfig } from './config';

const JWT_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_ACCESS_TOKEN_BYTES = 16_384;
const MAX_DISCOVERY_BYTES = 65_536;
const MAX_JWKS_BYTES = 262_144;
const MAX_TOKEN_LIFETIME_SECONDS = 15 * 60;
const CLOCK_TOLERANCE_SECONDS = 30;
const METADATA_CACHE_MS = 5 * 60_000;

const discoverySchema = z.object({
  issuer: z.string(),
  jwks_uri: z.string()
}).passthrough();

const jwksSchema = z.object({
  keys: z.array(z.record(z.unknown())).min(1).max(32)
}).passthrough();

const jwtHeaderSchema = z.object({
  alg: z.literal('RS256'),
  kid: z.string().min(1).max(160),
  typ: z.literal('JWT')
}).passthrough().superRefine((header, context) => {
  for (const forbidden of ['crit', 'jku', 'jwk', 'x5u'] as const) {
    if (Object.hasOwn(header, forbidden)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'forbidden JWT header' });
    }
  }
});

const jwtClaimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  sub: z.string().min(1).max(160),
  typ: z.literal('Bearer'),
  azp: z.string().min(1).max(255).optional(),
  client_id: z.string().min(1).max(255).optional(),
  exp: z.number().int().safe().positive(),
  iat: z.number().int().safe().positive(),
  nbf: z.number().int().safe().positive().optional(),
  jti: z.string().min(1).max(255).optional()
}).passthrough();

export interface PiwigoGalleryCallbackPrincipal {
  issuer: string;
  audience: string;
  clientId: string;
  subject: string;
  tokenId?: string | undefined;
}

export interface PiwigoGalleryCallbackTokenVerifierOptions {
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  timeoutMs?: number | undefined;
}

interface CachedValue<T> {
  value: T;
  expiresAtMs: number;
}

export class PiwigoGalleryCallbackAuthenticationError extends Error {
  constructor() {
    super('Piwigo Gallery callback authentication failed.');
    this.name = 'PiwigoGalleryCallbackAuthenticationError';
  }
}

export class PiwigoGalleryCallbackTokenVerifier {
  readonly #config: PiwigoGalleryCallbackOidcConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #discovery: CachedValue<{ jwksUri: string }> | undefined;
  #jwks: CachedValue<z.infer<typeof jwksSchema>> | undefined;
  #discoveryPending: Promise<{ jwksUri: string }> | undefined;
  #jwksPending: Promise<z.infer<typeof jwksSchema>> | undefined;

  constructor(
    config: PiwigoGalleryCallbackOidcConfig,
    options: PiwigoGalleryCallbackTokenVerifierOptions = {}
  ) {
    this.#config = config;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = z.number().int().min(1_000).max(30_000).parse(options.timeoutMs ?? 10_000);
  }

  async authenticateAuthorizationHeader(header: string | string[] | undefined): Promise<PiwigoGalleryCallbackPrincipal> {
    try {
      if (typeof header !== 'string') throw new Error('missing bearer');
      const match = /^Bearer ([A-Za-z0-9_.-]+)$/u.exec(header);
      if (!match) throw new Error('invalid bearer');
      const token = match[1]!;
      if (Buffer.byteLength(token, 'utf8') > MAX_ACCESS_TOKEN_BYTES) throw new Error('oversized bearer');
      return await this.#verifyToken(token);
    } catch (error) {
      if (error instanceof PiwigoGalleryCallbackAuthenticationError) throw error;
      throw new PiwigoGalleryCallbackAuthenticationError();
    }
  }

  async #verifyToken(token: string): Promise<PiwigoGalleryCallbackPrincipal> {
    const segments = token.split('.');
    if (segments.length !== 3) throw new Error('invalid JWT shape');
    const [encodedHeader, encodedClaims, encodedSignature] = segments as [string, string, string];
    const header = jwtHeaderSchema.parse(parseJwtJson(encodedHeader, 4_096));
    const claims = jwtClaimsSchema.parse(parseJwtJson(encodedClaims, 12_288));
    const signature = decodeBase64Url(encodedSignature, 2_048);
    if (signature.byteLength < 256 || signature.byteLength > 1_024) throw new Error('invalid JWT signature size');

    const key = await this.#verificationKey(header.kid, false);
    const signingInput = Buffer.from(`${encodedHeader}.${encodedClaims}`, 'ascii');
    let verified = verifySignature('RSA-SHA256', signingInput, {
      key,
      padding: constants.RSA_PKCS1_PADDING
    }, signature);
    if (!verified) {
      const refreshedKey = await this.#verificationKey(header.kid, true);
      verified = verifySignature('RSA-SHA256', signingInput, {
        key: refreshedKey,
        padding: constants.RSA_PKCS1_PADDING
      }, signature);
    }
    if (!verified) throw new Error('invalid JWT signature');

    const clientId = this.#assertClaims(claims);
    return {
      issuer: claims.iss,
      audience: this.#config.audience,
      clientId,
      subject: claims.sub,
      ...(claims.jti ? { tokenId: claims.jti } : {})
    };
  }

  #assertClaims(claims: z.infer<typeof jwtClaimsSchema>): string {
    if (claims.iss !== this.#config.issuer) throw new Error('invalid issuer');
    const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
    if (audiences.length !== 1 || audiences[0] !== this.#config.audience) {
      throw new Error('invalid audience');
    }
    if (claims.azp === undefined && claims.client_id === undefined) {
      throw new Error('missing client principal');
    }
    if (claims.azp !== undefined && claims.client_id !== undefined && claims.azp !== claims.client_id) {
      throw new Error('ambiguous client principal');
    }
    const clientId = claims.azp ?? claims.client_id;
    if (clientId !== this.#config.clientId) {
      throw new Error('invalid client principal');
    }
    if (!UUID_PATTERN.test(claims.sub)) throw new Error('invalid service subject');

    const nowSeconds = Math.floor(this.#now() / 1_000);
    if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TOKEN_LIFETIME_SECONDS) {
      throw new Error('invalid token lifetime');
    }
    if (claims.exp <= nowSeconds - CLOCK_TOLERANCE_SECONDS) throw new Error('expired token');
    if (claims.iat > nowSeconds + CLOCK_TOLERANCE_SECONDS) throw new Error('future token');
    if (claims.nbf !== undefined && claims.nbf > nowSeconds + CLOCK_TOLERANCE_SECONDS) {
      throw new Error('inactive token');
    }
    return clientId;
  }

  async #verificationKey(kid: string, forceRefresh: boolean): Promise<KeyObject> {
    const jwks = await this.#loadJwks(forceRefresh);
    const sameKid = jwks.keys.filter((candidate) => candidate.kid === kid);
    if (sameKid.length !== 1) throw new Error('ambiguous signing key');
    const candidate = sameKid[0]!;
    if (
      candidate.kty !== 'RSA'
      || candidate.alg !== 'RS256'
      || candidate.use !== 'sig'
      || typeof candidate.n !== 'string'
      || typeof candidate.e !== 'string'
      || (candidate.key_ops !== undefined
        && (!Array.isArray(candidate.key_ops) || !candidate.key_ops.includes('verify')))
    ) {
      throw new Error('invalid signing key');
    }
    decodeBase64Url(candidate.n, 2_048);
    decodeBase64Url(candidate.e, 16);
    const key = createPublicKey({
      key: {
        kty: 'RSA',
        n: candidate.n,
        e: candidate.e,
        alg: 'RS256',
        use: 'sig',
        kid
      } satisfies JsonWebKey,
      format: 'jwk'
    });
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2_048) {
      throw new Error('weak signing key');
    }
    return key;
  }

  async #loadJwks(forceRefresh: boolean): Promise<z.infer<typeof jwksSchema>> {
    const now = this.#now();
    if (!forceRefresh && this.#jwks && this.#jwks.expiresAtMs > now) return this.#jwks.value;
    if (!forceRefresh && this.#jwksPending) return await this.#jwksPending;
    const load = (async () => {
      const { jwksUri } = await this.#loadDiscovery(forceRefresh);
      const payload = jwksSchema.parse(await this.#fetchJson(jwksUri, MAX_JWKS_BYTES));
      this.#jwks = { value: payload, expiresAtMs: this.#now() + METADATA_CACHE_MS };
      return payload;
    })();
    if (!forceRefresh) this.#jwksPending = load;
    try {
      return await load;
    } finally {
      if (!forceRefresh && this.#jwksPending === load) this.#jwksPending = undefined;
    }
  }

  async #loadDiscovery(forceRefresh: boolean): Promise<{ jwksUri: string }> {
    const now = this.#now();
    if (!forceRefresh && this.#discovery && this.#discovery.expiresAtMs > now) {
      return this.#discovery.value;
    }
    if (!forceRefresh && this.#discoveryPending) return await this.#discoveryPending;
    const load = (async () => {
      const payload = discoverySchema.parse(await this.#fetchJson(
        `${this.#config.issuer}/.well-known/openid-configuration`,
        MAX_DISCOVERY_BYTES
      ));
      if (payload.issuer !== this.#config.issuer) throw new Error('OIDC discovery issuer mismatch');
      const jwksUri = exactSameOriginHttpsUrl(payload.jwks_uri, this.#config.issuer);
      const value = { jwksUri };
      this.#discovery = { value, expiresAtMs: this.#now() + METADATA_CACHE_MS };
      return value;
    })();
    if (!forceRefresh) this.#discoveryPending = load;
    try {
      return await load;
    } finally {
      if (!forceRefresh && this.#discoveryPending === load) this.#discoveryPending = undefined;
    }
  }

  async #fetchJson(url: string, maximumBytes: number): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal
      });
      if (!response.ok || response.redirected) throw new Error('OIDC metadata request failed');
      const declaredLengthHeader = response.headers.get('content-length');
      if (
        declaredLengthHeader !== null
        && (!/^(?:0|[1-9][0-9]*)$/u.test(declaredLengthHeader)
          || Number(declaredLengthHeader) > maximumBytes)
      ) {
        throw new Error('OIDC metadata response too large');
      }
      const text = await readBoundedResponseBody(response, maximumBytes);
      return JSON.parse(text) as unknown;
    } finally {
      clearTimeout(timeout);
    }
  }
}

async function readBoundedResponseBody(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) throw new Error('OIDC metadata response was empty');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('OIDC metadata response too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

function parseJwtJson(segment: string, maximumBytes: number): unknown {
  const decoded = decodeBase64Url(segment, maximumBytes);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)) as unknown;
}

function decodeBase64Url(segment: string, maximumBytes: number): Buffer {
  if (!segment || !JWT_SEGMENT_PATTERN.test(segment)) throw new Error('invalid base64url');
  const decoded = Buffer.from(segment, 'base64url');
  if (decoded.byteLength > maximumBytes || decoded.toString('base64url') !== segment) {
    throw new Error('invalid base64url');
  }
  return decoded;
}

function exactSameOriginHttpsUrl(input: string, issuer: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('invalid JWKS URL');
  }
  if (
    url.protocol !== 'https:'
    || url.username !== ''
    || url.password !== ''
    || url.search !== ''
    || url.hash !== ''
    || url.pathname === '/'
    || url.toString() !== input
    || url.origin !== new URL(issuer).origin
  ) {
    throw new Error('invalid JWKS URL');
  }
  return input;
}
