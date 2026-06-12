import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { ControlPanelConfig } from './types';
import { parseBoolean, parsePort, parsePositiveInt } from './envFile';

const panelEnvSchema = z.object({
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
  PANEL_START_ON_BOOT: z.string().optional(),
  BOT_SETTINGS_HOST: z.string().optional(),
  BOT_SETTINGS_PORT: z.string().optional()
});

export function loadControlPanelConfig(input: {
  repoRoot: string;
  env?: NodeJS.ProcessEnv | undefined;
}): ControlPanelConfig {
  const env = panelEnvSchema.parse(input.env ?? process.env);
  const host = env.PANEL_HOST || env.BOT_SETTINGS_HOST || '127.0.0.1';
  const port = parsePort(env.PANEL_PORT || env.BOT_SETTINGS_PORT, 3100);
  const remoteEnabled = parseBoolean(env.PANEL_REMOTE_ENABLED, false);
  const allowBroadBind = parseBoolean(env.PANEL_ALLOW_BROAD_BIND, false);
  assertAllowedBind({ host, remoteEnabled, allowBroadBind });

  const publicOrigin = env.PANEL_PUBLIC_ORIGIN || `http://${hostForUrl(host)}:${port}`;
  const allowedOrigins = unique([
    publicOrigin,
    ...(env.PANEL_ALLOWED_ORIGINS || '').split(',').map((entry) => entry.trim()).filter(Boolean)
  ]);
  const requireAuth = parseBoolean(env.PANEL_AUTH_REQUIRED, true);
  const adminToken = env.PANEL_ADMIN_TOKEN?.trim() || undefined;
  if (remoteEnabled && requireAuth && !adminToken) {
    throw new Error('PANEL_ADMIN_TOKEN is required when PANEL_REMOTE_ENABLED=true.');
  }

  return {
    host,
    port,
    publicOrigin,
    remoteEnabled,
    requireAuth,
    adminToken,
    sessionSecret: env.PANEL_SESSION_SECRET?.trim() || randomBytes(32).toString('base64url'),
    allowedOrigins,
    openBrowser: parseBoolean(env.PANEL_OPEN_BROWSER, process.env.NO_OPEN !== '1'),
    allowBroadBind,
    startOnBoot: parseBoolean(env.PANEL_START_ON_BOOT, false),
    maxBodyBytes: parsePositiveInt(process.env.PANEL_MAX_BODY_BYTES, 64 * 1024),
    repoRoot: input.repoRoot,
    exampleEnvPath: path.join(input.repoRoot, '.env.example'),
    logLimit: parsePositiveInt(process.env.PANEL_LOG_LIMIT, 500),
    stopTimeoutMs: {
      graceful: parsePositiveInt(process.env.PANEL_GRACEFUL_STOP_MS, 5000),
      terminate: parsePositiveInt(process.env.PANEL_TERMINATE_STOP_MS, 2500),
      kill: parsePositiveInt(process.env.PANEL_KILL_STOP_MS, 1000)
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
      `Refusing to bind control panel to ${input.host}. Set PANEL_REMOTE_ENABLED=true for private remote access.`
    );
  }
  const allowBroadBind = input.allowBroadBind ?? parseBoolean(process.env.PANEL_ALLOW_BROAD_BIND, false);
  if (isBroadHost(input.host) && !allowBroadBind) {
    throw new Error(
      'Refusing to bind control panel to all interfaces. Use a private interface address, or set PANEL_ALLOW_BROAD_BIND=true behind a VPN/firewall.'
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
