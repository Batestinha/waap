import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { OperatorConsolePrincipal } from '../operatorConsole/authProvider';
import {
  createOperatorConsoleCentralFetch, readCookie, TOPOMARE_CSRF_COOKIE, TOPOMARE_CSRF_HEADER, TOPOMARE_SESSION_COOKIE
} from '../operatorConsole/auth';

const APPEARANCE_PROXY_HEADER = 'x-topomare-appearance-proxy';
const appearanceTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

export const appearanceUnavailable = () => Object.assign(new Error('Appearance synchronization is unavailable.'), { statusCode: 503 });
const centralFetch = createOperatorConsoleCentralFetch();

export function usesCentralAppearance(provider: string | undefined) {
  return provider === 'topomare-session';
}

export async function loadCentralAppearanceToken(provider: string | undefined) {
  const appearanceTokenFile = process.env.TOPOMARE_OPERATOR_APPEARANCE_PROXY_TOKEN_FILE?.trim();
  return usesCentralAppearance(provider) && appearanceTokenFile
    ? appearanceTokenSchema.parse((await readFile(appearanceTokenFile, 'utf8')).trim())
    : undefined;
}

export type AppearanceOptions = {
  issuer?: string | undefined;
  centralSessionUrl?: string | undefined;
  proxyToken?: string | undefined;
  fetch?: typeof fetch | undefined;
};

function centralOperatorRequest(options: AppearanceOptions, principal: OperatorConsolePrincipal, request: FastifyRequest) {
  const { centralSessionUrl, proxyToken } = options;
  if (!centralSessionUrl || !proxyToken || principal.topomareUserId !== principal.operatorId) throw appearanceUnavailable();
  const session = appearanceTokenSchema.safeParse(readCookie(request.headers.cookie, TOPOMARE_SESSION_COOKIE));
  if (!session.success) throw appearanceUnavailable();
  const target = new URL(centralSessionUrl);
  const headers = new Headers({ host: new URL(principal.origin).host, accept: 'application/json',
    [APPEARANCE_PROXY_HEADER]: proxyToken, cookie: `${TOPOMARE_SESSION_COOKIE}=${session.data}` });
  return { target, headers };
}

export async function readCentralOperatorProfile(options: AppearanceOptions, principal: OperatorConsolePrincipal,
  request: FastifyRequest): Promise<{ displayName: string; avatarDataUrl?: string | undefined }> {
  const fallback = { displayName: principal.displayName };
  if (!usesCentralAppearance(principal.provider)) return fallback;
  try {
    const { target, headers } = centralOperatorRequest(options, principal, request);
    target.pathname = '/v1/auth/operator-profile';
    const response = await (options.fetch ?? centralFetch)(target, { method: 'GET', headers, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return fallback;
    return z.object({
      displayName: z.string().trim().min(1).max(240),
      avatarDataUrl: z.string().max(349_600).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/u).optional()
    }).strict().parse(await response.json());
  } catch {
    return fallback;
  }
}

export async function forwardAppearance(
  options: AppearanceOptions, principal: OperatorConsolePrincipal, request: FastifyRequest,
  profile?: 'phone' | 'desktop', patch?: unknown
): Promise<unknown> {
  const { target, headers } = centralOperatorRequest(options, principal, request);
  target.pathname = profile ? `/v1/auth/appearance/${profile}` : '/v1/auth/appearance';
  if (profile) {
    const csrf = appearanceTokenSchema.safeParse(readCookie(request.headers.cookie, TOPOMARE_CSRF_COOKIE));
    const header = request.headers[TOPOMARE_CSRF_HEADER];
    if (!csrf.success || typeof header !== 'string' || request.headers.origin !== principal.origin) {
      throw Object.assign(new Error('CSRF validation failed.'), { statusCode: 403 });
    }
    headers.set('cookie', `${headers.get('cookie')}; ${TOPOMARE_CSRF_COOKIE}=${csrf.data}`);
    headers.set(TOPOMARE_CSRF_HEADER, header);
    headers.set('origin', principal.origin);
    headers.set('content-type', 'application/json');
  }
  let response: Response;
  try {
    response = await (options.fetch ?? centralFetch)(target, { method: profile ? 'PATCH' : 'GET', headers,
      ...(profile ? { body: JSON.stringify(patch) } : {}), signal: AbortSignal.timeout(5_000) });
  } catch { throw appearanceUnavailable(); }
  if (response.status === 401 || response.status === 403) {
    throw Object.assign(new Error('Appearance access denied.'), { statusCode: response.status });
  }
  if (!response.ok) throw appearanceUnavailable();
  return response.json().catch(() => undefined);
}
