import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { OperatorConsoleConfig } from './types';
import type { OperatorConsoleAuthProviderKind } from './authProvider';
import { parseBoolean, parsePort, parsePositiveInt } from './envFile';

export const WABP_CONSOLE_CANONICAL_ORIGIN = 'https://wabp.topomare.de' as const;
export const OPERATOR_CONSOLE_SESSION_PATH = '/v1/integrations/operator-console/session' as const;
export const TOPOMARE_BROWSER_CONTROL_ORIGIN = 'http://topomare-central-api:3200' as const;
export const OPERATOR_CONSOLE_SESSION_URL =
  `${TOPOMARE_BROWSER_CONTROL_ORIGIN}${OPERATOR_CONSOLE_SESSION_PATH}` as const;

// The Topomare provider is pinned to its one reviewed deployment.
const topomareSessionEnvSchema = z.object({
  TOPOMARE_OPERATOR_CONSOLE_ORIGIN: z.literal(WABP_CONSOLE_CANONICAL_ORIGIN),
  TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: z.string().uuid(),
  TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: z.literal(OPERATOR_CONSOLE_SESSION_URL)
});

export const DEFAULT_LOCAL_CONSOLE_PORT = 3100;

const operatorConsoleEnvSchema = z.object({
  WABP_RUNTIME_CONFIG_ROOT: z.string().optional(),
  WABP_MACHINE_READ_RUNTIME_BINDING_ID: z.string().trim().max(200).optional(),
  OPERATOR_CONSOLE_HOST: z.string().optional(),
  OPERATOR_CONSOLE_PORT: z.string().optional(),
  WABP_CONSOLE_AUTH_PROVIDER: z.preprocess(
    (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
    z.enum(['local', 'oidc', 'topomare-session']).optional()
  ),
  WABP_CONSOLE_PUBLIC_ORIGINS: z.string().optional(),
  TOPOMARE_OPERATOR_CONSOLE_ORIGIN: z.string().optional(),
  TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: z.string().optional(),
  TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: z.string().optional(),
  TOPOMARE_OPERATOR_CONSOLE_SESSION_TIMEOUT_MS: z.string().optional(),
  TOPOMARE_OPERATOR_CONSOLE_AUTH_BROKER_TIMEOUT_MS: z.string().optional(),
  OPERATOR_CONSOLE_ALLOW_BROAD_BIND: z.string().optional(),
  OPERATOR_CONSOLE_MAX_BODY_BYTES: z.string().optional(),
  OPERATOR_CONSOLE_LOG_LIMIT: z.string().optional(),
  OPERATOR_CONSOLE_GRACEFUL_STOP_MS: z.string().optional(),
  OPERATOR_CONSOLE_TERMINATE_STOP_MS: z.string().optional(),
  OPERATOR_CONSOLE_KILL_STOP_MS: z.string().optional()
});

export function loadOperatorConsoleConfig(input: {
  repoRoot: string;
  env?: NodeJS.ProcessEnv | undefined;
}): OperatorConsoleConfig {
  const rawEnv = input.env ?? process.env;
  const env = operatorConsoleEnvSchema.parse({
    TOPOMARE_OPERATOR_CONSOLE_ORIGIN:
      rawEnv.TOPOMARE_OPERATOR_CONSOLE_ORIGIN ?? process.env.TOPOMARE_OPERATOR_CONSOLE_ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID:
      rawEnv.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID ??
      process.env.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID,
    TOPOMARE_OPERATOR_CONSOLE_SESSION_URL:
      rawEnv.TOPOMARE_OPERATOR_CONSOLE_SESSION_URL ??
      process.env.TOPOMARE_OPERATOR_CONSOLE_SESSION_URL,
    ...rawEnv
  });
  const host = env.OPERATOR_CONSOLE_HOST || '127.0.0.1';
  if (env.WABP_RUNTIME_CONFIG_ROOT && !path.isAbsolute(env.WABP_RUNTIME_CONFIG_ROOT)) {
    throw new Error('WABP_RUNTIME_CONFIG_ROOT must be an absolute path.');
  }
  const runtimeRoot = path.resolve(env.WABP_RUNTIME_CONFIG_ROOT || input.repoRoot);
  const port = parsePort(env.OPERATOR_CONSOLE_PORT, 3100);
  const allowBroadBind = parseBoolean(env.OPERATOR_CONSOLE_ALLOW_BROAD_BIND, false);
  assertAllowedBind({ host, allowBroadBind });

  const authProvider = selectAuthProvider(env);
  const topomare = authProvider === 'topomare-session' ? topomareSessionEnvSchema.parse(env) : null;
  const oidc = authProvider === 'oidc' ? oidcConsoleConfig(rawEnv) : undefined;
  const allowedOrigins = topomare
    ? [topomare.TOPOMARE_OPERATOR_CONSOLE_ORIGIN]
    : localPublicOrigins(env.WABP_CONSOLE_PUBLIC_ORIGINS, port);
  const publicOrigin = allowedOrigins[0]!;
  return {
    machineReadRuntimeBindingId: env.WABP_MACHINE_READ_RUNTIME_BINDING_ID || undefined,
    host,
    port,
    publicOrigin,
    authProvider,
    ...(oidc ? { oidc } : {}),
    ...(topomare ? {
      ownerTopomareUserId: topomare.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID,
      sessionProjectionUrl: topomare.TOPOMARE_OPERATOR_CONSOLE_SESSION_URL
    } : {}),
    sessionProjectionTimeoutMs: parsePositiveInt(
      env.TOPOMARE_OPERATOR_CONSOLE_SESSION_TIMEOUT_MS,
      3_000
    ),
    authBrokerTimeoutMs: parsePositiveInt(
      env.TOPOMARE_OPERATOR_CONSOLE_AUTH_BROKER_TIMEOUT_MS,
      15_000
    ),
    remoteEnabled: true,
    requireAuth: true,
    allowedOrigins,
    allowBroadBind,
    maxBodyBytes: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_MAX_BODY_BYTES, 64 * 1024),
    repoRoot: input.repoRoot,
    runtimeRoot,
    exampleEnvPath: path.join(input.repoRoot, accountEnvTemplate(rawEnv.WABP_ACCOUNT_ENV_TEMPLATE)),
    logLimit: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_LOG_LIMIT, 500),
    stopTimeoutMs: {
      graceful: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_GRACEFUL_STOP_MS, 5000),
      terminate: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_TERMINATE_STOP_MS, 2500),
      kill: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_KILL_STOP_MS, 1000)
    }
  };
}

/**
 * An explicit WABP_CONSOLE_AUTH_PROVIDER wins. Without one, a configured
 * Topomare console owner selects the Topomare provider (existing deployments
 * keep their sign-in); anything else signs in with local accounts.
 */
export function selectAuthProvider(env: {
  WABP_CONSOLE_AUTH_PROVIDER?: OperatorConsoleAuthProviderKind | undefined;
  TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID?: string | undefined;
}): OperatorConsoleAuthProviderKind {
  if (env.WABP_CONSOLE_AUTH_PROVIDER) return env.WABP_CONSOLE_AUTH_PROVIDER;
  return env.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID?.trim() ? 'topomare-session' : 'local';
}

/**
 * Origins the local provider serves: an exact, comma-separated list of
 * scheme://host[:port] values (no paths). Defaults to the loopback addresses on
 * the console port, which is what a fresh `docker compose up` publishes.
 */
export function localPublicOrigins(raw: string | undefined, port: number): string[] {
  const values = (raw ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const origins = values.length
    ? values
    : [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  return [...new Set(origins.map((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`WABP_CONSOLE_PUBLIC_ORIGINS has an invalid origin: ${value}`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password
      || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || value.endsWith('/')) {
      throw new Error(`WABP_CONSOLE_PUBLIC_ORIGINS entries must be bare http(s) origins: ${value}`);
    }
    return url.origin;
  }))];
}

/**
 * OpenID Connect console sign-in. Register `<origin>/api/v1/auth/callback` for every console origin at the
 * provider. The client secret comes from WABP_OIDC_CLIENT_SECRET_FILE (preferred) or WABP_OIDC_CLIENT_SECRET.
 */
export function oidcConsoleConfig(env: NodeJS.ProcessEnv): NonNullable<OperatorConsoleConfig['oidc']> {
  const list = (value: string | undefined) => (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const issuer = env.WABP_OIDC_ISSUER?.trim() ?? '';
  const clientId = env.WABP_OIDC_CLIENT_ID?.trim() ?? '';
  const secretFile = env.WABP_OIDC_CLIENT_SECRET_FILE?.trim();
  const clientSecret = secretFile ? readFileSync(secretFile, 'utf8').trim() : env.WABP_OIDC_CLIENT_SECRET?.trim() ?? '';
  if (!issuer || !clientId) throw new Error('OIDC console sign-in needs WABP_OIDC_ISSUER and WABP_OIDC_CLIENT_ID.');
  const config = {
    issuer,
    clientId,
    clientSecret,
    scopes: list(env.WABP_OIDC_SCOPES).length ? list(env.WABP_OIDC_SCOPES) : ['openid', 'profile', 'email'],
    label: env.WABP_OIDC_LABEL?.trim() || new URL(issuer).hostname,
    allowedSubjects: list(env.WABP_CONSOLE_OIDC_ALLOWED_SUBJECTS),
    allowedEmails: list(env.WABP_CONSOLE_OIDC_ALLOWED_EMAILS).map((email) => email.toLowerCase()),
    allowedGroups: list(env.WABP_CONSOLE_OIDC_ALLOWED_GROUPS)
  };
  if (!config.allowedSubjects.length && !config.allowedEmails.length && !config.allowedGroups.length) {
    throw new Error('OIDC console sign-in needs WABP_CONSOLE_OIDC_ALLOWED_SUBJECTS, _ALLOWED_EMAILS or _ALLOWED_GROUPS.');
  }
  return config;
}

/** New account settings files start from this template in the repository root (default: .env.docker.example). */
export function accountEnvTemplate(raw: string | undefined): string {
  const name = raw?.trim() || '.env.docker.example';
  if (!/^\.env(\.[A-Za-z0-9_-]+)*\.example$/u.test(name)) {
    throw new Error('WABP_ACCOUNT_ENV_TEMPLATE must be a .env*.example file name in the repository root.');
  }
  return name;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]';
}

export function isBroadHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '0.0.0.0' || normalized === '::' || normalized === '[::]';
}

export function assertAllowedBind(input: {
  host: string;
  allowBroadBind?: boolean | undefined;
}): void {
  if (isLoopbackHost(input.host)) {
    return;
  }
  const allowBroadBind = input.allowBroadBind ?? parseBoolean(process.env.OPERATOR_CONSOLE_ALLOW_BROAD_BIND, false);
  if (isBroadHost(input.host) && !allowBroadBind) {
    throw new Error(
      'Refusing to bind operator console to all interfaces. Use a private interface address, or set OPERATOR_CONSOLE_ALLOW_BROAD_BIND=true behind a VPN/firewall.'
    );
  }
}
