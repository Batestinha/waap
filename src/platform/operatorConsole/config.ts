import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { OperatorConsoleConfig } from './types';
import { parseBoolean, parsePort, parsePositiveInt } from './envFile';

const operatorConsoleEnvSchema = z.object({
  OPERATOR_CONSOLE_HOST: z.string().optional(),
  OPERATOR_CONSOLE_PORT: z.string().optional(),
  OPERATOR_CONSOLE_PUBLIC_ORIGIN: z.string().optional(),
  OPERATOR_CONSOLE_ADMIN_TOKEN: z.string().optional(),
  OPERATOR_CONSOLE_SESSION_SECRET: z.string().optional(),
  OPERATOR_CONSOLE_ALLOWED_ORIGINS: z.string().optional(),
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
  const env = operatorConsoleEnvSchema.parse(rawEnv);
  const host = env.OPERATOR_CONSOLE_HOST || '127.0.0.1';
  const port = parsePort(env.OPERATOR_CONSOLE_PORT, 3100);
  const allowBroadBind = parseBoolean(env.OPERATOR_CONSOLE_ALLOW_BROAD_BIND, false);
  assertAllowedBind({ host, allowBroadBind });

  const publicOrigin = env.OPERATOR_CONSOLE_PUBLIC_ORIGIN || `http://${hostForUrl(host)}:${port}`;
  const allowedOrigins = unique([
    publicOrigin,
    ...(env.OPERATOR_CONSOLE_ALLOWED_ORIGINS || '').split(',').map((entry) => entry.trim()).filter(Boolean)
  ]);
  const adminToken = env.OPERATOR_CONSOLE_ADMIN_TOKEN?.trim() || undefined;
  if (!isLoopbackHost(host) && !adminToken) {
    throw new Error('OPERATOR_CONSOLE_ADMIN_TOKEN is required when binding operator console outside loopback.');
  }

  return {
    host,
    port,
    publicOrigin,
    remoteEnabled: true,
    requireAuth: true,
    adminToken,
    sessionSecret: env.OPERATOR_CONSOLE_SESSION_SECRET?.trim() || randomBytes(32).toString('base64url'),
    allowedOrigins,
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

function hostForUrl(host: string): string {
  if (host === '0.0.0.0') {
    return '127.0.0.1';
  }
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
