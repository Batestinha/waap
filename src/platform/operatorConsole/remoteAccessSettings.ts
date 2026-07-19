import type { OperatorConsoleConfig, RemoteAccessConfigView } from './types';
import { assertAllowedBind } from './config';
import { parsePort } from './envFile';

export const REMOTE_ACCESS_ENV_KEYS = [
  'OPERATOR_CONSOLE_HOST',
  'OPERATOR_CONSOLE_PORT',
  'OPERATOR_CONSOLE_PUBLIC_ORIGIN',
  'OPERATOR_CONSOLE_ADMIN_TOKEN',
  'OPERATOR_CONSOLE_ADMIN_TOKEN_FILE',
  'OPERATOR_CONSOLE_ADMIN_TOKEN_FILE_HOST',
  'OPERATOR_CONSOLE_ALLOWED_ORIGINS',
  'OPERATOR_CONSOLE_ALLOW_BROAD_BIND'
] as const;

export interface NormalizedRemoteAccessSettings {
  settings: RemoteAccessConfigView;
  adminTokenUpdate?: string | undefined;
}

export function remoteAccessViewFromConfig(config: OperatorConsoleConfig): RemoteAccessConfigView {
  const allowedOrigins = config.allowedOrigins.filter((origin) => origin !== config.publicOrigin);
  return {
    host: config.host,
    port: config.port,
    publicOrigin: config.publicOrigin,
    remoteEnabled: config.remoteEnabled,
    requireAuth: config.requireAuth,
    adminTokenConfigured: Boolean(config.adminToken),
    allowedOrigins: allowedOrigins.join(', '),
    effectiveAllowedOrigins: config.allowedOrigins,
    allowBroadBind: config.allowBroadBind,
    startOnBoot: config.startOnBoot
  };
}

export function remoteAccessViewFromEnvMap(envMap: Record<string, string>, startOnBoot = true): RemoteAccessConfigView {
  const host = envMap.OPERATOR_CONSOLE_HOST || '127.0.0.1';
  const port = parsePort(envMap.OPERATOR_CONSOLE_PORT, 3100);
  const publicOrigin = envMap.OPERATOR_CONSOLE_PUBLIC_ORIGIN || defaultPublicOrigin(host, port);
  const allowedOrigins = normalizeOriginsListForView(envMap.OPERATOR_CONSOLE_ALLOWED_ORIGINS || '');
  return {
    host,
    port,
    publicOrigin,
    remoteEnabled: true,
    requireAuth: true,
    adminTokenConfigured: Boolean(envMap.OPERATOR_CONSOLE_ADMIN_TOKEN?.trim() || envMap.OPERATOR_CONSOLE_ADMIN_TOKEN_FILE?.trim()),
    allowedOrigins,
    effectiveAllowedOrigins: unique([publicOrigin, ...originsFromList(allowedOrigins)]),
    allowBroadBind: booleanValue(envMap.OPERATOR_CONSOLE_ALLOW_BROAD_BIND, false),
    startOnBoot
  };
}

export function normalizeRemoteAccessSettings(
  input: unknown,
  currentEnvMap: Record<string, string>,
  currentStartOnBoot = true
): NormalizedRemoteAccessSettings {
  if (!input || typeof input !== 'object') {
    throw new Error('Remote access settings must be an object.');
  }
  const value = input as Record<string, unknown>;
  const current = remoteAccessViewFromEnvMap(currentEnvMap, currentStartOnBoot);
  const host = stringValue(value.operatorConsoleHost, current.host).trim();
  if (!host) {
    throw new Error('OPERATOR_CONSOLE_HOST is required.');
  }

  const port = parsePort(value.operatorConsolePort, 0);
  if (!port) {
    throw new Error('A valid OPERATOR_CONSOLE_PORT is required.');
  }

  const remoteEnabled = true;
  const requireAuth = true;
  const allowBroadBind = booleanValue(value.operatorConsoleAllowBroadBind, current.allowBroadBind);
  assertAllowedBind({ host, allowBroadBind });

  const publicOrigin = normalizeOrigin(
    stringValue(value.operatorConsolePublicOrigin, '').trim() || defaultPublicOrigin(host, port),
    'OPERATOR_CONSOLE_PUBLIC_ORIGIN'
  );
  const allowedOrigins = normalizeOriginsList(stringValue(value.operatorConsoleAllowedOrigins, current.allowedOrigins));
  const startOnBoot = booleanValue(value.operatorConsoleStartOnBoot, current.startOnBoot);

  const existingToken = currentEnvMap.OPERATOR_CONSOLE_ADMIN_TOKEN?.trim() || '';
  const existingTokenFile = currentEnvMap.OPERATOR_CONSOLE_ADMIN_TOKEN_FILE?.trim() || '';
  const tokenInput = stringValue(value.operatorConsoleAdminToken, '').trim();
  const clearToken = booleanValue(value.clearOperatorConsoleAdminToken, false);
  const nextToken = clearToken ? '' : tokenInput || existingToken;
  if (remoteEnabled && requireAuth && !nextToken && !existingTokenFile) {
    throw new Error('OPERATOR_CONSOLE_ADMIN_TOKEN or OPERATOR_CONSOLE_ADMIN_TOKEN_FILE is required when remote access and authentication are enabled.');
  }

  return {
    settings: {
      host,
      port,
      publicOrigin,
      remoteEnabled,
      requireAuth,
      adminTokenConfigured: Boolean(nextToken || existingTokenFile),
      allowedOrigins,
      effectiveAllowedOrigins: unique([publicOrigin, ...originsFromList(allowedOrigins)]),
      allowBroadBind,
      startOnBoot
    },
    adminTokenUpdate: clearToken ? '' : tokenInput || undefined
  };
}

export function remoteAccessSettingsToEnvUpdates(
  normalized: NormalizedRemoteAccessSettings
): Record<string, string> {
  const updates: Record<string, string> = {
    OPERATOR_CONSOLE_HOST: normalized.settings.host,
    OPERATOR_CONSOLE_PORT: String(normalized.settings.port),
    OPERATOR_CONSOLE_PUBLIC_ORIGIN: normalized.settings.publicOrigin,
    OPERATOR_CONSOLE_ALLOWED_ORIGINS: normalized.settings.allowedOrigins,
    OPERATOR_CONSOLE_ALLOW_BROAD_BIND: String(normalized.settings.allowBroadBind)
  };
  if (normalized.adminTokenUpdate !== undefined) {
    updates.OPERATOR_CONSOLE_ADMIN_TOKEN = normalized.adminTokenUpdate;
  }
  return updates;
}

export function remoteAccessRestartRequired(
  effective: RemoteAccessConfigView,
  saved: RemoteAccessConfigView
): boolean {
  return (
    effective.host !== saved.host ||
    effective.port !== saved.port ||
    effective.publicOrigin !== saved.publicOrigin ||
    effective.remoteEnabled !== saved.remoteEnabled ||
    effective.requireAuth !== saved.requireAuth ||
    effective.adminTokenConfigured !== saved.adminTokenConfigured ||
    effective.allowedOrigins !== saved.allowedOrigins ||
    effective.allowBroadBind !== saved.allowBroadBind
  );
}

function stringValue(value: unknown, fallback: string): string {
  if (value === undefined || value === null) {
    return fallback;
  }
  return String(value);
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function normalizeOrigin(value: string, label: string): string {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('unsupported protocol');
    }
    return url.origin;
  } catch {
    throw new Error(`${label} must be a valid HTTP or HTTPS origin.`);
  }
}

function normalizeOriginsList(value: string): string {
  return unique(
    value
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => normalizeOrigin(entry, 'OPERATOR_CONSOLE_ALLOWED_ORIGINS'))
  ).join(', ');
}

function normalizeOriginsListForView(value: string): string {
  return unique(
    value
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean)
  ).join(', ');
}

function originsFromList(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function defaultPublicOrigin(host: string, port: number): string {
  return `http://${hostForUrl(host)}:${port}`;
}

function hostForUrl(host: string): string {
  if (host === '0.0.0.0') {
    return '127.0.0.1';
  }
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
