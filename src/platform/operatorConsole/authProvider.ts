import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * Operator-console sign-in is pluggable. The console and its operations only
 * see a normalized principal; how the browser proved who it is belongs to the
 * selected provider:
 * - `local`: accounts stored by waap itself (no external service needed);
 * - `oidc`: any OpenID Connect provider, with an operator allowlist;
 * - `topomare-session`: the Topomare Central session projection, continuously
 *   revalidated on every request.
 */
export type OperatorConsoleAuthProviderKind = 'local' | 'oidc' | 'topomare-session';

export const OPERATOR_CONSOLE_APPLICATION_KEY = 'operator-console' as const;

export interface OperatorConsolePrincipal {
  schemaVersion: 1;
  applicationKey: typeof OPERATOR_CONSOLE_APPLICATION_KEY;
  origin: string;
  /** Which provider authenticated this principal. */
  provider: OperatorConsoleAuthProviderKind;
  /** Stable principal id within the provider (`local:<account id>` or the Topomare user UUID). */
  operatorId: string;
  displayName: string;
  /** Present only for the Topomare provider; kept for its existing readers. */
  topomareUserId?: string | undefined;
  authorizationKind: 'owner' | 'machine-e2e';
  accountStatus: 'ACTIVE';
  permissions: {
    launch: true;
    full: boolean;
  };
}

/** The installation's console owner, as recorded in audits and actor identities. */
export interface OperatorConsoleOwner {
  provider: OperatorConsoleAuthProviderKind;
  /** System actor address used for host writes made from the console. */
  actorWid: string;
  displayName: string;
  /** Extra audit metadata naming the owner (no secrets). */
  auditSubject: Record<string, string>;
  /** Topomare user UUID when the provider is Topomare (federated identity links use it). */
  topomareUserId?: string | undefined;
}

/** What the unauthenticated login page needs to know. */
export interface OperatorConsoleAuthDescriptor {
  provider: OperatorConsoleAuthProviderKind;
  /** Label shown on sign-in/sign-out buttons, e.g. "waap" or "Topo & Maré". */
  productLabel: string;
  /** Whether a link back to an external hub exists. */
  hub: boolean;
  /** Local provider: no administrator exists yet, so the setup form is shown. */
  setupRequired?: boolean | undefined;
}

export interface OperatorConsoleBrowserAuthRoute {
  kind: string;
  /** The route needs the CSRF token (it changes session state for a signed-in browser). */
  requiresCsrf: boolean;
  /** The route signs the browser out; viewer sessions bound to it are closed first. */
  signsOut: boolean;
  /** Top-level navigations from another site may reach it (an OIDC callback). */
  allowCrossSiteNavigation: boolean;
}

export interface OperatorConsoleAuthProvider {
  readonly kind: OperatorConsoleAuthProviderKind;
  readonly owner: OperatorConsoleOwner;
  /** Resolve and authorize the principal of an `/api/` request; throws OperatorConsoleAuthenticationError. */
  authenticateRequest(request: FastifyRequest): Promise<OperatorConsolePrincipal>;
  /** Throws a 403 error unless the request carries this provider's CSRF proof. */
  requireCsrf(request: FastifyRequest): void;
  /** The trusted public origin for a Host header, or null when the host is not served. */
  originForHost(hostHeader: string | undefined): string | null;
  /** Opaque, per-browser-session key binding WhatsApp Web viewers to one sign-in. */
  viewerSessionKey(request: FastifyRequest): string;
  /** Sign-in routes that are reachable without an authenticated session. */
  browserAuthRoute(request: FastifyRequest): OperatorConsoleBrowserAuthRoute | null;
  registerRoutes(server: FastifyInstance): void;
  describe(): Promise<OperatorConsoleAuthDescriptor>;
}

export class OperatorConsoleAuthenticationError extends Error {
  constructor(
    readonly statusCode: 401 | 403 | 429 | 503,
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = 'OperatorConsoleAuthenticationError';
  }
}

export const LOCAL_OPERATOR_CONSOLE_OWNER: OperatorConsoleOwner = Object.freeze({
  provider: 'local',
  actorWid: 'operator-console-owner@system',
  displayName: 'Console owner',
  auditSubject: Object.freeze({ operatorProvider: 'local' }) as Record<string, string>
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Audit metadata naming the acting operator: Topomare principals keep their historical key. */
export function operatorAuditSubject(operatorPrincipalId: string): Record<string, string> {
  return UUID_PATTERN.test(operatorPrincipalId)
    ? { topomareUserId: operatorPrincipalId }
    : { operatorId: operatorPrincipalId };
}
