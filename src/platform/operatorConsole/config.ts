import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { OperatorConsoleConfig } from './types';
import { parseBoolean, parsePort, parsePositiveInt } from './envFile';

const operatorConsoleEnvSchema = z.object({
  OPERATOR_CONSOLE_HOST: z.string().optional(),
  OPERATOR_CONSOLE_PORT: z.string().optional(),
  OPERATOR_CONSOLE_PUBLIC_ORIGIN: z.string().optional(),
  OPERATOR_CONSOLE_REMOTE_ENABLED: z.string().optional(),
  OPERATOR_CONSOLE_AUTH_REQUIRED: z.string().optional(),
  OPERATOR_CONSOLE_ADMIN_TOKEN: z.string().optional(),
  OPERATOR_CONSOLE_SESSION_SECRET: z.string().optional(),
  OPERATOR_CONSOLE_ALLOWED_ORIGINS: z.string().optional(),
  OPERATOR_CONSOLE_ALLOW_BROAD_BIND: z.string().optional(),
  OPERATOR_CONSOLE_OPEN_BROWSER: z.string().optional(),
  OPERATOR_CONSOLE_START_ON_BOOT: z.string().optional(),
  OPERATOR_CONSOLE_MAX_BODY_BYTES: z.string().optional(),
  OPERATOR_CONSOLE_LOG_LIMIT: z.string().optional(),
  OPERATOR_CONSOLE_GRACEFUL_STOP_MS: z.string().optional(),
  OPERATOR_CONSOLE_TERMINATE_STOP_MS: z.string().optional(),
  OPERATOR_CONSOLE_KILL_STOP_MS: z.string().optional(),
  PANEL_HOST: z.string().optional(),
  PANEL_PORT: z.string().optional(),
  PANEL_PUBLIC_ORIGIN: z.string().optional(),
  PANEL_REMOTE_ENABLED: z.string().optional(),
  PANEL_AUTH_REQUIRED: z.string().optional(),
  PANEL_ADMIN_TOKEN: z.string().optional(),
  PANEL_SESSION_SECRET: z.string().optional(),
  PANEL_ALLOWED_ORIGINS: z.string().optional(),
  PANEL_ALLOW_BROAD_BIND: z.string().optional(),
  PANEL_OPEN_BROWSER: z.string().optional(),
  PANEL_START_ON_BOOT: z.string().optional()
});

export function loadOperatorConsoleConfig(input: {
  repoRoot: string;
  env?: NodeJS.ProcessEnv | undefined;
}): OperatorConsoleConfig {
  const rawEnv = input.env ?? process.env;
  const env = operatorConsoleEnvSchema.parse(rawEnv);
  const host = envValue(env, 'OPERATOR_CONSOLE_HOST', 'PANEL_HOST') || '127.0.0.1';
  const port = parsePort(envValue(env, 'OPERATOR_CONSOLE_PORT', 'PANEL_PORT'), 3100);
  const remoteEnabled = parseBoolean(envValue(env, 'OPERATOR_CONSOLE_REMOTE_ENABLED', 'PANEL_REMOTE_ENABLED'), false);
  const allowBroadBind = parseBoolean(envValue(env, 'OPERATOR_CONSOLE_ALLOW_BROAD_BIND', 'PANEL_ALLOW_BROAD_BIND'), false);
  assertAllowedBind({ host, remoteEnabled, allowBroadBind });

  const publicOrigin = envValue(env, 'OPERATOR_CONSOLE_PUBLIC_ORIGIN', 'PANEL_PUBLIC_ORIGIN') || `http://${hostForUrl(host)}:${port}`;
  const allowedOrigins = unique([
    publicOrigin,
    ...(envValue(env, 'OPERATOR_CONSOLE_ALLOWED_ORIGINS', 'PANEL_ALLOWED_ORIGINS') || '').split(',').map((entry) => entry.trim()).filter(Boolean)
  ]);
  const requireAuth = parseBoolean(envValue(env, 'OPERATOR_CONSOLE_AUTH_REQUIRED', 'PANEL_AUTH_REQUIRED'), true);
  const adminToken = envValue(env, 'OPERATOR_CONSOLE_ADMIN_TOKEN', 'PANEL_ADMIN_TOKEN')?.trim() || undefined;
  if (remoteEnabled && requireAuth && !adminToken) {
    throw new Error('OPERATOR_CONSOLE_ADMIN_TOKEN is required when OPERATOR_CONSOLE_REMOTE_ENABLED=true.');
  }

  return {
    host,
    port,
    publicOrigin,
    remoteEnabled,
    requireAuth,
    adminToken,
    sessionSecret: envValue(env, 'OPERATOR_CONSOLE_SESSION_SECRET', 'PANEL_SESSION_SECRET')?.trim() || randomBytes(32).toString('base64url'),
    allowedOrigins,
    openBrowser: parseBoolean(envValue(env, 'OPERATOR_CONSOLE_OPEN_BROWSER', 'PANEL_OPEN_BROWSER'), process.env.NO_OPEN !== '1'),
    allowBroadBind,
    startOnBoot: parseBoolean(envValue(env, 'OPERATOR_CONSOLE_START_ON_BOOT', 'PANEL_START_ON_BOOT'), false),
    maxBodyBytes: parsePositiveInt(envValue(rawEnv, 'OPERATOR_CONSOLE_MAX_BODY_BYTES', 'PANEL_MAX_BODY_BYTES'), 64 * 1024),
    repoRoot: input.repoRoot,
    exampleEnvPath: path.join(input.repoRoot, '.env.docker.example'),
    logLimit: parsePositiveInt(envValue(rawEnv, 'OPERATOR_CONSOLE_LOG_LIMIT', 'PANEL_LOG_LIMIT'), 500),
    stopTimeoutMs: {
      graceful: parsePositiveInt(envValue(rawEnv, 'OPERATOR_CONSOLE_GRACEFUL_STOP_MS', 'PANEL_GRACEFUL_STOP_MS'), 5000),
      terminate: parsePositiveInt(envValue(rawEnv, 'OPERATOR_CONSOLE_TERMINATE_STOP_MS', 'PANEL_TERMINATE_STOP_MS'), 2500),
      kill: parsePositiveInt(envValue(rawEnv, 'OPERATOR_CONSOLE_KILL_STOP_MS', 'PANEL_KILL_STOP_MS'), 1000)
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
  remoteEnabled: boolean;
  allowBroadBind?: boolean | undefined;
}): void {
  if (isLoopbackHost(input.host)) {
    return;
  }
  if (!input.remoteEnabled) {
    throw new Error(
      `Refusing to bind operator console to ${input.host}. Set OPERATOR_CONSOLE_REMOTE_ENABLED=true for private remote access.`
    );
  }
  const allowBroadBind = input.allowBroadBind ?? parseBoolean(envValue(process.env, 'OPERATOR_CONSOLE_ALLOW_BROAD_BIND', 'PANEL_ALLOW_BROAD_BIND'), false);
  if (isBroadHost(input.host) && !allowBroadBind) {
    throw new Error(
      'Refusing to bind operator console to all interfaces. Use a private interface address, or set OPERATOR_CONSOLE_ALLOW_BROAD_BIND=true behind a VPN/firewall.'
    );
  }
}

function envValue(env: Record<string, string | undefined>, primary: string, legacy: string): string | undefined {
  return env[primary] ?? env[legacy];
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
