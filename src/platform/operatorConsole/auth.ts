import { createHash, timingSafeEqual } from 'node:crypto';
import { Agent, request as httpRequest, type RequestOptions } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  OPERATOR_CONSOLE_SESSION_URL,
  TOPOMARE_BROWSER_CONTROL_ORIGIN
} from './config';
import type { OperatorConsoleConfig } from './types';
import {
  OPERATOR_CONSOLE_APPLICATION_KEY,
  OperatorConsoleAuthenticationError,
  type OperatorConsoleAuthDescriptor,
  type OperatorConsoleAuthProvider,
  type OperatorConsoleBrowserAuthRoute,
  type OperatorConsoleOwner,
  type OperatorConsolePrincipal
} from './authProvider';

export {
  OPERATOR_CONSOLE_APPLICATION_KEY,
  OperatorConsoleAuthenticationError,
  type OperatorConsolePrincipal
} from './authProvider';

export const TOPOMARE_SESSION_COOKIE = '__Host-topomare-session' as const;
export const TOPOMARE_CSRF_COOKIE = '__Host-topomare-csrf' as const;
export const TOPOMARE_LOGIN_COOKIE = '__Host-topomare-login' as const;
export const TOPOMARE_CSRF_HEADER = 'x-topomare-csrf' as const;

const opaqueTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const operatorConsoleSessionSchema = z.object({
  schemaVersion: z.literal(1),
  applicationKey: z.literal(OPERATOR_CONSOLE_APPLICATION_KEY),
  origin: z.string().url(),
  topomareUserId: z.string().uuid(),
  authorizationKind: z.enum(['owner', 'machine-e2e']),
  accountStatus: z.literal('ACTIVE'),
  permissions: z.object({
    launch: z.literal(true),
    full: z.boolean()
  }).strict()
}).strict();

export type OperatorConsoleAuthBrokerKind = 'login' | 'callback' | 'logout' | 'workspace-logout' | 'hub';

export interface OperatorConsoleAuthBrokerResponse {
  statusCode: number;
  body: Buffer;
  contentType: string | null;
  location: string | null;
  setCookies: string[];
}

export interface OperatorConsoleCentralFetchOptions {
  agent?: Agent | undefined;
}

const CENTRAL_RESPONSE_TRANSPORT_MAX_BYTES = 64 * 1024;
const CENTRAL_REQUEST_HEADERS = new Set([
  'accept',
  'cookie',
  'host',
  'origin',
  TOPOMARE_CSRF_HEADER
]);
const CENTRAL_ROUTE_METHODS = new Map<string, 'GET' | 'POST' | 'PATCH'>([
  ['/v1/integrations/operator-console/session', 'GET'],
  ['/v1/auth/appearance', 'GET'],
  ['/v1/auth/operator-profile', 'GET'],
  ['/v1/auth/appearance/phone', 'PATCH'],
  ['/v1/auth/appearance/desktop', 'PATCH'],
  ['/v1/auth/login', 'GET'],
  ['/v1/auth/callback', 'GET'],
  ['/v1/auth/logout', 'POST'],
  ['/v1/auth/logout/workspace', 'POST'],
  ['/v1/auth/hub', 'GET']
]);

/**
 * Exact internal HTTP transport for the Central browser-control network.
 * Node fetch derives Host from the URL and cannot carry the browser host that
 * selects Central's application policy, so this bounded transport uses
 * node:http and retains the explicitly reviewed Host header.
 */
export function createOperatorConsoleCentralFetch(
  options: OperatorConsoleCentralFetchOptions = {}
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const inputRequest = input instanceof Request ? input : null;
    const target = new URL(inputRequest?.url ?? String(input));
    const method = (init?.method ?? inputRequest?.method ?? 'GET').toUpperCase();
    const expectedMethod = CENTRAL_ROUTE_METHODS.get(target.pathname);
    const operatorProfile = target.pathname === '/v1/auth/operator-profile';
    const proxyRoute = operatorProfile || target.pathname === '/v1/auth/appearance' || expectedMethod === 'PATCH';
    const maxResponseBytes = operatorProfile ? 352_000 : CENTRAL_RESPONSE_TRANSPORT_MAX_BYTES;
    if (
      target.origin !== TOPOMARE_BROWSER_CONTROL_ORIGIN ||
      target.username ||
      target.password ||
      target.hash ||
      expectedMethod === undefined ||
      method !== expectedMethod ||
      ((target.pathname === '/v1/integrations/operator-console/session' ||
        target.pathname === '/v1/auth/logout' || target.pathname === '/v1/auth/logout/workspace' || target.pathname === '/v1/auth/hub' || proxyRoute) && target.search)
    ) {
      throw new Error(
        `Refusing a request outside the Central browser-control contract rooted at ${OPERATOR_CONSOLE_SESSION_URL}.`
      );
    }
    const body = method === 'PATCH' && typeof init?.body === 'string' ? init.body : undefined;
    if ((inputRequest !== null && inputRequest.body !== null) ||
        (method === 'PATCH' ? !body || Buffer.byteLength(body) > 512 : init?.body != null)) {
      throw new Error('Invalid Central browser-control request body.');
    }

    const headers = new Headers(inputRequest?.headers);
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    const requestHeaders: Record<string, string> = {};
    headers.forEach((value, name) => {
      const proxyHeader = proxyRoute && (name === 'x-topomare-appearance-proxy' || (method === 'PATCH' && name === 'content-type'));
      if (!CENTRAL_REQUEST_HEADERS.has(name) && !proxyHeader) {
        throw new Error(`Refusing unsupported Central request header ${name}.`);
      }
      requestHeaders[name] = value;
    });

    if (body && requestHeaders['content-type'] !== 'application/json') throw new Error('Central appearance requires JSON.');
    if (body) requestHeaders['content-length'] = String(Buffer.byteLength(body));
    if (proxyRoute && !requestHeaders['x-topomare-appearance-proxy']) throw new Error('Central appearance proxy credential is required.');
    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const requestOptions: RequestOptions = {
        method,
        headers: requestHeaders,
        signal: init?.signal ?? undefined,
        ...(options.agent ? { agent: options.agent } : {})
      };
      const request = httpRequest(target, requestOptions, (response) => {
        response.once('error', fail);
        response.once('aborted', () => fail(
          new Error('Central authentication response ended before completion.')
        ));
        const declaredLength = Number(response.headers['content-length']);
        if (
          Number.isFinite(declaredLength) &&
          declaredLength > maxResponseBytes
        ) {
          const error = new Error('Central authentication response is too large.');
          response.destroy(error);
          fail(error);
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        response.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxResponseBytes) {
            response.destroy(new Error('Central authentication response is too large.'));
            return;
          }
          chunks.push(chunk);
        });
        response.once('end', () => {
          if (settled) return;
          try {
            const responseHeaders = new Headers();
            for (const name of ['cache-control', 'content-length', 'content-type', 'location']) {
              const value = response.headers[name];
              if (typeof value === 'string') responseHeaders.set(name, value);
            }
            for (const cookie of response.headers['set-cookie'] ?? []) {
              responseHeaders.append('set-cookie', cookie);
            }
            const body = totalBytes === 0 ? null : Buffer.concat(chunks, totalBytes);
            const status = response.statusCode ?? 502;
            const result = new Response(body, { status, headers: responseHeaders });
            settled = true;
            resolve(result);
          } catch (error) {
            fail(error);
          }
        });
      });
      request.once('error', fail);
      request.end(body);
    });
  }) as typeof fetch;
}

const operatorConsoleCentralAgent = new Agent({
  keepAlive: true,
  maxSockets: 4,
  maxFreeSockets: 2
});
const operatorConsoleCentralFetch = createOperatorConsoleCentralFetch({
  agent: operatorConsoleCentralAgent
});

/** The Topomare Central session-projection provider. */
export class OperatorConsoleAuth implements OperatorConsoleAuthProvider {
  readonly kind = 'topomare-session' as const;
  readonly owner: OperatorConsoleOwner;
  private readonly ownerTopomareUserId: string;
  private readonly sessionProjectionUrl: string;

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly fetchImpl: typeof fetch = operatorConsoleCentralFetch,
    _now: () => number = Date.now
  ) {
    if (!config.ownerTopomareUserId || !config.sessionProjectionUrl) {
      throw new Error('The Topomare session provider needs the console owner and the Central session projection URL.');
    }
    this.ownerTopomareUserId = config.ownerTopomareUserId;
    this.sessionProjectionUrl = config.sessionProjectionUrl;
    this.owner = topomareOperatorConsoleOwner(config.ownerTopomareUserId);
  }

  async describe(): Promise<OperatorConsoleAuthDescriptor> {
    return { provider: this.kind, productLabel: 'Topo & Maré', hub: true };
  }

  viewerSessionKey(request: FastifyRequest): string {
    return viewerSessionKey(request);
  }

  browserAuthRoute(request: FastifyRequest): OperatorConsoleBrowserAuthRoute | null {
    const kind = topomareBrowserAuthRouteKind(request);
    if (!kind) return null;
    const signsOut = kind === 'logout' || kind === 'workspace-logout';
    return { kind, requiresCsrf: signsOut, signsOut, allowCrossSiteNavigation: kind === 'callback' };
  }

  registerRoutes(server: FastifyInstance): void {
    const routes: Array<[method: 'GET' | 'POST', path: string, kind: OperatorConsoleAuthBrokerKind,
      centralPath: Parameters<OperatorConsoleAuth['brokerBrowserAuthRequest']>[1]['centralPath']]> = [
      ['GET', '/api/v1/auth/login', 'login', '/v1/auth/login'],
      ['GET', '/api/v1/auth/callback', 'callback', '/v1/auth/callback'],
      ['POST', '/api/v1/auth/logout', 'logout', '/v1/auth/logout'],
      ['GET', '/api/v1/auth/hub', 'hub', '/v1/auth/hub'],
      ['POST', '/api/v1/auth/logout/workspace', 'workspace-logout', '/v1/auth/logout/workspace']
    ];
    for (const [method, url, kind, centralPath] of routes) {
      server.route({ method, url, handler: async (request, reply) =>
        sendBrowserAuthBrokerResponse(reply, await this.brokerBrowserAuthRequest(request, { kind, centralPath })) });
    }
    server.get('/api/v1/auth/provider', async () => this.describe());
  }

  async authenticateRequest(request: FastifyRequest): Promise<OperatorConsolePrincipal> {
    const origin = this.originForHost(request.headers.host);
    if (!origin) {
      throw new OperatorConsoleAuthenticationError(401, 'Authentication required.');
    }
    const sessionToken = opaqueTokenSchema.safeParse(
      readCookie(request.headers.cookie, TOPOMARE_SESSION_COOKIE)
    );
    if (!sessionToken.success) {
      throw new OperatorConsoleAuthenticationError(401, 'Authentication required.');
    }

    // A completed projection is never reused for a subsequent request: shared
    // logout can arrive at Platform through another application at any time.
    return this.fetchCentralProjection(origin, sessionToken.data);
  }

  private async fetchCentralProjection(
    origin: string,
    sessionToken: string
  ): Promise<OperatorConsolePrincipal> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.sessionProjectionUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          cookie: `${TOPOMARE_SESSION_COOKIE}=${sessionToken}`,
          host: new URL(origin).host
        },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.sessionProjectionTimeoutMs)
      });
    } catch {
      throw new OperatorConsoleAuthenticationError(
        503,
        'Operator-console authorization is unavailable.'
      );
    }

    if (response.status === 401 || response.status === 403) {
      const body = await readBoundedJson(response, 8 * 1024).catch(() => null) as { error?: string; code?: string } | null;
      const code = body?.code === 'session_signed_out' || body?.error === 'session_signed_out' ? 'session_signed_out' : undefined;
      throw new OperatorConsoleAuthenticationError(response.status, response.status === 403 ? 'Access denied.' : 'Authentication required.', code);
    }
    if (response.status !== 200) {
      throw new OperatorConsoleAuthenticationError(
        503,
        'Operator-console authorization is unavailable.'
      );
    }
    if (!hasNoStoreDirective(response.headers.get('cache-control'))) {
      throw new OperatorConsoleAuthenticationError(
        503,
        'Operator-console authorization is unavailable.'
      );
    }

    try {
      const body = await readBoundedJson(response, 8 * 1024);
      const principal = operatorConsoleSessionSchema.parse(body);
      if (
        principal.origin !== origin ||
        (principal.authorizationKind === 'owner' &&
          (principal.topomareUserId !== this.ownerTopomareUserId || !principal.permissions.full)) ||
        (principal.authorizationKind === 'machine-e2e' && principal.topomareUserId === this.ownerTopomareUserId)
      ) {
        throw new Error('central session projection does not match the authorized console principal and origin');
      }
      return {
        ...principal,
        provider: this.kind,
        operatorId: principal.topomareUserId,
        displayName: principal.authorizationKind === 'owner' ? this.owner.displayName : 'Machine browser'
      };
    } catch {
      throw new OperatorConsoleAuthenticationError(
        503,
        'Operator-console authorization is unavailable.'
      );
    }
  }

  async brokerBrowserAuthRequest(
    request: FastifyRequest,
    input: {
      kind: OperatorConsoleAuthBrokerKind;
      centralPath: '/v1/auth/login' | '/v1/auth/callback' | '/v1/auth/logout' | '/v1/auth/logout/workspace' | '/v1/auth/hub';
    }
  ): Promise<OperatorConsoleAuthBrokerResponse> {
    const origin = this.originForHost(request.headers.host);
    if (!origin) {
      throw new OperatorConsoleAuthenticationError(503, 'Topomare authentication is unavailable.');
    }
    const target = new URL(this.sessionProjectionUrl);
    target.pathname = input.centralPath;
    target.search = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
    target.hash = '';

    const headers = new Headers({
      accept: 'text/html, application/json',
      host: new URL(origin).host
    });
    const cookie = browserAuthCookieHeader(request.headers.cookie, input.kind);
    if (cookie) {
      headers.set('cookie', cookie);
    }
    if (input.kind === 'logout' || input.kind === 'workspace-logout') {
      if (request.headers.origin) {
        headers.set('origin', request.headers.origin);
      }
      const csrfHeader = request.headers[TOPOMARE_CSRF_HEADER];
      if (typeof csrfHeader === 'string') {
        headers.set(TOPOMARE_CSRF_HEADER, csrfHeader);
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(target, {
        method: request.method,
        headers,
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.config.authBrokerTimeoutMs)
      });
    } catch {
      throw new OperatorConsoleAuthenticationError(503, 'Topomare authentication is unavailable.');
    }

    try {
      const result = {
        statusCode: response.status,
        body: await readBoundedBody(response, 64 * 1024),
        contentType: response.headers.get('content-type'),
        location: response.headers.get('location'),
        setCookies: strictBrokerSetCookies(response.headers)
      } satisfies OperatorConsoleAuthBrokerResponse;
      assertBrokerResponseContract(input.kind, result);
      return result;
    } catch {
      throw new OperatorConsoleAuthenticationError(503, 'Topomare authentication is unavailable.');
    }
  }

  requireCsrf(request: FastifyRequest): void {
    const cookieToken = opaqueTokenSchema.safeParse(
      readCookie(request.headers.cookie, TOPOMARE_CSRF_COOKIE)
    );
    const header = request.headers[TOPOMARE_CSRF_HEADER];
    const headerToken = opaqueTokenSchema.safeParse(
      Array.isArray(header) ? undefined : header
    );
    if (
      !cookieToken.success ||
      !headerToken.success ||
      !safeEqual(cookieToken.data, headerToken.data)
    ) {
      throw Object.assign(new Error('CSRF validation failed.'), { statusCode: 403 });
    }
  }

  originForHost(hostHeader: string | undefined): string | null {
    if (!hostHeader || hostHeader !== hostHeader.trim() || hostHeader.includes(',')) {
      return null;
    }
    const normalized = hostHeader.toLowerCase();
    return this.config.allowedOrigins.find(
      (origin) => new URL(origin).host.toLowerCase() === normalized
    ) ?? null;
  }
}

export function operatorConsoleActorWid(topomareUserId: string): string {
  return `topomare-${z.string().uuid().parse(topomareUserId)}@system`;
}

export function topomareOperatorConsoleOwner(topomareUserId: string): OperatorConsoleOwner {
  return {
    provider: 'topomare-session',
    actorWid: operatorConsoleActorWid(topomareUserId),
    displayName: 'Topomare owner',
    auditSubject: { topomareUserId },
    topomareUserId
  };
}

function topomareBrowserAuthRouteKind(request: FastifyRequest): OperatorConsoleAuthBrokerKind | 'provider' | null {
  const pathname = request.url.split('?', 1)[0];
  if (request.method === 'GET' && pathname === '/api/v1/auth/provider') return 'provider';
  if (request.method === 'GET' && pathname === '/api/v1/auth/hub') return 'hub';
  if (request.method === 'POST' && pathname === '/api/v1/auth/logout/workspace') return 'workspace-logout';
  if (request.method === 'GET' && pathname === '/api/v1/auth/login') return 'login';
  if (request.method === 'GET' && pathname === '/api/v1/auth/callback') return 'callback';
  if (request.method === 'POST' && pathname === '/api/v1/auth/logout') return 'logout';
  return null;
}

function sendBrowserAuthBrokerResponse(
  reply: FastifyReply,
  response: OperatorConsoleAuthBrokerResponse
): FastifyReply {
  reply.code(response.statusCode);
  if (response.contentType) {
    reply.header('Content-Type', response.contentType);
  }
  if (response.location) {
    reply.header('Location', response.location);
  }
  if (response.setCookies.length > 0) {
    reply.header('Set-Cookie', response.setCookies);
  }
  return response.body.length > 0 ? reply.send(response.body) : reply.send();
}

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const entry of cookieHeader.split(';')) {
    const separator = entry.indexOf('=');
    if (separator <= 0 || entry.slice(0, separator).trim() !== name) {
      continue;
    }
    const value = entry.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return null;
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function hasNoStoreDirective(value: string | null): boolean {
  return Boolean(value?.split(',').some((directive) => directive.trim().toLowerCase() === 'no-store'));
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  return JSON.parse((await readBoundedBody(response, maxBytes)).toString('utf8')) as unknown;
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error('central authentication response is too large');
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error('central authentication response is too large');
      }
      chunks.push(Buffer.from(chunk.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

function browserAuthCookieHeader(
  cookieHeader: string | undefined,
  kind: OperatorConsoleAuthBrokerKind
): string {
  const names = kind === 'callback'
    ? [TOPOMARE_LOGIN_COOKIE]
    : kind === 'logout' || kind === 'workspace-logout'
      ? [TOPOMARE_SESSION_COOKIE, TOPOMARE_CSRF_COOKIE]
      : [];
  return names.flatMap((name) => {
    const value = opaqueTokenSchema.safeParse(readCookie(cookieHeader, name));
    return value.success ? [`${name}=${value.data}`] : [];
  }).join('; ');
}

function strictBrokerSetCookies(headers: Headers): string[] {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const combinedValue = headers.get('set-cookie');
  const values = getSetCookie
    ? getSetCookie.call(headers)
    : combinedValue === null
      ? []
      : combinedValue.includes(',')
        ? (() => { throw new Error('central authentication cookies cannot be separated safely'); })()
        : [combinedValue];
  const allowedNames = new Set<string>([
    TOPOMARE_LOGIN_COOKIE,
    TOPOMARE_SESSION_COOKIE,
    TOPOMARE_CSRF_COOKIE
  ]);
  const seenNames = new Set<string>();
  for (const value of values) {
    const name = parseBrokerCookie(value).name;
    if (
      !allowedNames.has(name) ||
      seenNames.has(name)
    ) {
      throw new Error('central authentication returned an unsafe cookie');
    }
    assertSafeBrokerCookieAttributes(value);
    seenNames.add(name);
  }
  return values;
}

function assertSafeBrokerCookieAttributes(raw: string): void {
  const attributes = new Map<string, string | null>();
  for (const rawAttribute of raw.split(';').slice(1)) {
    const attribute = rawAttribute.trim();
    const separator = attribute.indexOf('=');
    const name = (separator === -1 ? attribute : attribute.slice(0, separator)).trim().toLowerCase();
    const value = separator === -1 ? null : attribute.slice(separator + 1).trim();
    if (!name || attributes.has(name)) {
      throw new Error('central authentication returned duplicate or malformed cookie attributes');
    }
    attributes.set(name, value);
  }

  if (
    attributes.has('domain') ||
    attributes.get('path') !== '/' ||
    attributes.get('secure') !== null ||
    attributes.get('samesite')?.toLowerCase() !== 'lax'
  ) {
    throw new Error('central authentication returned an unsafe cookie');
  }
  for (const [name, value] of attributes) {
    if (name === 'path' || name === 'samesite') {
      continue;
    }
    if (name === 'secure' || name === 'httponly') {
      if (value !== null) {
        throw new Error('central authentication returned a malformed cookie flag');
      }
      continue;
    }
    if (name === 'max-age') {
      if (!value || !/^-?\d+$/.test(value)) {
        throw new Error('central authentication returned a malformed cookie lifetime');
      }
      continue;
    }
    if (name === 'expires') {
      if (!value || !Number.isFinite(Date.parse(value))) {
        throw new Error('central authentication returned a malformed cookie expiry');
      }
      continue;
    }
    throw new Error('central authentication returned an unsupported cookie attribute');
  }
}

function assertBrokerResponseContract(
  kind: OperatorConsoleAuthBrokerKind,
  response: OperatorConsoleAuthBrokerResponse
): void {
  const expectedSuccessStatus = kind === 'logout' ? 204 : kind === 'workspace-logout' ? 200 : 302;
  if (response.statusCode < 400 && response.statusCode !== expectedSuccessStatus) {
    throw new Error('central authentication returned an unexpected success response');
  }
  if (response.statusCode >= 400) {
    return;
  }

  if (kind === 'workspace-logout') {
    const body = z.object({ logoutUrl: z.string().url() }).strict().parse(JSON.parse(response.body.toString('utf8')));
    const url = new URL(body.logoutUrl);
    if (!isSafeExternalLoginLocation(body.logoutUrl) || !url.pathname.endsWith('/protocol/openid-connect/logout') ||
        !url.searchParams.has('client_id') || url.searchParams.has('id_token_hint') || response.setCookies.length) {
      throw new Error('central workspace logout response is invalid');
    }
    return;
  }
  if (kind === 'hub') {
    if (!isSafeExternalLoginLocation(response.location) || new URL(response.location!).pathname !== '/' || response.setCookies.length) {
      throw new Error('central Hub redirect is invalid');
    }
    return;
  }
  const cookies = new Map(response.setCookies.map((value) => {
    const parsed = parseBrokerCookie(value);
    return [parsed.name, parsed] as const;
  }));
  if (kind === 'login') {
    const login = cookies.get(TOPOMARE_LOGIN_COOKIE);
    if (
      response.setCookies.length !== 1 ||
      !login ||
      !opaqueTokenSchema.safeParse(login.value).success ||
      !hasCookieAttribute(login.raw, 'httponly') ||
      !isSafeExternalLoginLocation(response.location)
    ) {
      throw new Error('central login response is incomplete');
    }
    return;
  }

  const session = cookies.get(TOPOMARE_SESSION_COOKIE);
  const csrf = cookies.get(TOPOMARE_CSRF_COOKIE);
  if (kind === 'callback') {
    const login = cookies.get(TOPOMARE_LOGIN_COOKIE);
    if (
      response.setCookies.length !== 3 ||
      !response.location?.startsWith('/') ||
      response.location.startsWith('//') ||
      response.location.includes('\\') ||
      !login ||
      login.value !== '' ||
      !hasCookieAttribute(login.raw, 'httponly') ||
      !session ||
      !opaqueTokenSchema.safeParse(session.value).success ||
      !hasCookieAttribute(session.raw, 'httponly') ||
      !csrf ||
      !opaqueTokenSchema.safeParse(csrf.value).success ||
      hasCookieAttribute(csrf.raw, 'httponly')
    ) {
      throw new Error('central callback response is incomplete');
    }
    return;
  }

  if (
    response.setCookies.length !== 2 ||
    !session ||
    session.value !== '' ||
    !hasCookieAttribute(session.raw, 'httponly') ||
    !csrf ||
    csrf.value !== '' ||
    hasCookieAttribute(csrf.raw, 'httponly')
  ) {
    throw new Error('central logout did not clear its session cookies');
  }
}

function parseBrokerCookie(raw: string): { name: string; value: string; raw: string } {
  const pair = raw.split(';', 1)[0] ?? '';
  const separator = pair.indexOf('=');
  if (separator <= 0) {
    throw new Error('central authentication returned a malformed cookie');
  }
  return {
    name: pair.slice(0, separator).trim(),
    value: pair.slice(separator + 1).trim(),
    raw
  };
}

function hasCookieAttribute(raw: string, attribute: string): boolean {
  return new RegExp(`(?:^|;)\\s*${attribute}(?:;|$)`, 'i').test(raw);
}

function isSafeExternalLoginLocation(value: string | null): boolean {
  if (!value) {
    return false;
  }
  try {
    const location = new URL(value);
    return location.protocol === 'https:' && !location.username && !location.password;
  } catch {
    return false;
  }
}

export function viewerSessionKey(request: FastifyRequest): string {
  return createHash('sha256').update(readCookie(request.headers.cookie, TOPOMARE_SESSION_COOKIE) ?? '').digest('hex');
}
