import { z } from 'zod';

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(16_384),
  token_type: z.string().transform((value) => value.toLowerCase()).pipe(z.literal('bearer')),
  expires_in: z.number().int().min(1).max(86_400)
}).passthrough();

export interface ClientCredentialsTokenProvider {
  accessToken(): Promise<string>;
  invalidate(): void;
}

export interface ClientCredentialsTokenProviderOptions {
  issuer: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  timeoutMs?: number | undefined;
}

interface CachedToken {
  value: string;
  usableUntilMs: number;
}

/**
 * Narrow OAuth client-credentials client for Topomare service calls.
 * It deliberately accepts no alternate token URL or grant type.
 */
export class OidcClientCredentialsTokenProvider implements ClientCredentialsTokenProvider {
  readonly #issuer: string;
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #cached: CachedToken | undefined;
  #pending: Promise<string> | undefined;

  constructor(options: ClientCredentialsTokenProviderOptions) {
    this.#issuer = parseCanonicalHttpsIssuer(options.issuer);
    this.#clientId = requiredIdentifier(options.clientId, 'OIDC client id');
    this.#clientSecret = requiredSecret(options.clientSecret);
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = z.number().int().min(1_000).max(60_000).parse(options.timeoutMs ?? 15_000);
  }

  async accessToken(): Promise<string> {
    if (this.#cached && this.#cached.usableUntilMs > this.#now()) {
      return this.#cached.value;
    }
    this.#pending ??= this.#requestToken().finally(() => {
      this.#pending = undefined;
    });
    return await this.#pending;
  }

  invalidate(): void {
    this.#cached = undefined;
  }

  async #requestToken(): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.#clientId,
      client_secret: this.#clientSecret
    });
    let response: Response;
    try {
      response = await this.#fetch(
        `${this.#issuer}/protocol/openid-connect/token`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          signal: controller.signal
        }
      );
    } catch (error) {
      throw new Error('Topomare service token request failed.', { cause: sanitizedCause(error) });
    } finally {
      clearTimeout(timeout);
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > 65_536) {
      throw new Error('Topomare service token response exceeded the size limit.');
    }
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > 65_536) {
      throw new Error('Topomare service token response exceeded the size limit.');
    }
    if (!response.ok) {
      throw new Error(`Topomare service token request was rejected with HTTP ${response.status}.`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('Topomare service token response was not valid JSON.');
    }
    const parsed = tokenResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error('Topomare service token response had an invalid contract.');
    }

    const now = this.#now();
    const lifetimeMs = parsed.data.expires_in * 1_000;
    const refreshSkewMs = Math.min(60_000, Math.max(1_000, Math.floor(lifetimeMs / 5)));
    this.#cached = {
      value: parsed.data.access_token,
      usableUntilMs: now + Math.max(1_000, lifetimeMs - refreshSkewMs)
    };
    return parsed.data.access_token;
  }
}

export function parseCanonicalHttpsIssuer(input: string): string {
  const trimmed = input.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Topomare OIDC issuer must be an exact HTTPS URL.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname === '/' ||
    url.pathname.endsWith('/') ||
    url.toString() !== trimmed
  ) {
    throw new Error('Topomare OIDC issuer must be an exact canonical HTTPS realm URL.');
  }
  return trimmed;
}

function requiredIdentifier(input: string, label: string): string {
  const value = input.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/u.test(value)) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}

function requiredSecret(input: string): string {
  const value = input.trim();
  if (value.length < 16 || value.length > 8_192 || /[\r\n\0]/u.test(value)) {
    throw new Error('Topomare OIDC client secret is invalid.');
  }
  return value;
}

function sanitizedCause(error: unknown): Error {
  const name = error instanceof Error ? error.name : 'Error';
  return new Error(name === 'AbortError' ? 'request timed out' : 'network request failed');
}
