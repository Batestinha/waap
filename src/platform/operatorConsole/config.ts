import path from 'node:path';
import { z } from 'zod';
import type { OperatorConsoleConfig } from './types';
import { parseBoolean, parsePort, parsePositiveInt } from './envFile';

export const WABP_CONSOLE_CANONICAL_ORIGIN = 'https://wabpconsole.topomare.de' as const;
export const OPERATOR_CONSOLE_SESSION_PATH = '/v1/integrations/operator-console/session' as const;

const exactHttpsOriginSchema = z.string().url().superRefine((value, context) => {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.origin !== value
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'operator-console origins must be exact HTTPS origins without ports, paths, queries, or fragments'
    });
  }
});

const tailscaleOriginSchema = exactHttpsOriginSchema.superRefine((value, context) => {
  const labels = new URL(value).hostname.toLowerCase().split('.');
  if (
    labels.length < 4 ||
    labels.at(-2) !== 'ts' ||
    labels.at(-1) !== 'net' ||
    labels.slice(0, -2).some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN must be one exact Tailscale HTTPS origin'
    });
  }
});

const sessionProjectionUrlSchema = z.string().url().superRefine((value, context) => {
  const url = new URL(value);
  const loopbackHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (
    (url.protocol !== 'https:' && !loopbackHttp) ||
    url.username ||
    url.password ||
    url.pathname !== OPERATOR_CONSOLE_SESSION_PATH ||
    url.search ||
    url.hash
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: `TOPOMARE_OPERATOR_CONSOLE_SESSION_URL must be an HTTPS URL with the exact ${OPERATOR_CONSOLE_SESSION_PATH} path (loopback HTTP is allowed for development)`
    });
  }
});

const operatorConsoleEnvSchema = z.object({
  OPERATOR_CONSOLE_HOST: z.string().optional(),
  OPERATOR_CONSOLE_PORT: z.string().optional(),
  TOPOMARE_OPERATOR_CONSOLE_ORIGIN: z.literal(WABP_CONSOLE_CANONICAL_ORIGIN),
  TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: tailscaleOriginSchema,
  TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: z.string().uuid(),
  TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: sessionProjectionUrlSchema,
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
    TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN:
      rawEnv.TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN ??
      process.env.TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID:
      rawEnv.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID ??
      process.env.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID,
    TOPOMARE_OPERATOR_CONSOLE_SESSION_URL:
      rawEnv.TOPOMARE_OPERATOR_CONSOLE_SESSION_URL ??
      process.env.TOPOMARE_OPERATOR_CONSOLE_SESSION_URL,
    ...rawEnv
  });
  const host = env.OPERATOR_CONSOLE_HOST || '127.0.0.1';
  const port = parsePort(env.OPERATOR_CONSOLE_PORT, 3100);
  const allowBroadBind = parseBoolean(env.OPERATOR_CONSOLE_ALLOW_BROAD_BIND, false);
  assertAllowedBind({ host, allowBroadBind });

  const publicOrigin = env.TOPOMARE_OPERATOR_CONSOLE_ORIGIN;
  const tailscaleOrigin = env.TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN;
  if (publicOrigin === tailscaleOrigin) {
    throw new Error('The canonical and Tailscale operator-console origins must be distinct.');
  }

  return {
    host,
    port,
    publicOrigin,
    tailscaleOrigin,
    ownerTopomareUserId: env.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID,
    sessionProjectionUrl: env.TOPOMARE_OPERATOR_CONSOLE_SESSION_URL,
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
    allowedOrigins: [publicOrigin, tailscaleOrigin],
    allowBroadBind,
    startOnBoot: true,
    maxBodyBytes: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_MAX_BODY_BYTES, 64 * 1024),
    repoRoot: input.repoRoot,
    exampleEnvPath: path.join(input.repoRoot, '.env.docker.example'),
    logLimit: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_LOG_LIMIT, 500),
    stopTimeoutMs: {
      graceful: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_GRACEFUL_STOP_MS, 5000),
      terminate: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_TERMINATE_STOP_MS, 2500),
      kill: parsePositiveInt(rawEnv.OPERATOR_CONSOLE_KILL_STOP_MS, 1000)
    }
  };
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
