import type { ControlPanelConfig, RemoteAccessConfigView } from './types';
import { assertAllowedBind } from './config';
import { parseBoolean, parsePort } from './envFile';

export const REMOTE_ACCESS_ENV_KEYS = [
  'PANEL_HOST',
  'PANEL_PORT',
  'PANEL_PUBLIC_ORIGIN',
  'PANEL_REMOTE_ENABLED',
  'PANEL_AUTH_REQUIRED',
  'PANEL_ADMIN_TOKEN',
  'PANEL_ALLOWED_ORIGINS',
  'PANEL_OPEN_BROWSER',
  'PANEL_ALLOW_BROAD_BIND',
  'PANEL_START_ON_BOOT'
] as const;

export interface NormalizedRemoteAccessSettings {
  settings: RemoteAccessConfigView;
  adminTokenUpdate?: string | undefined;
}

export function remoteAccessViewFromConfig(config: ControlPanelConfig): RemoteAccessConfigView {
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
    openBrowser: config.openBrowser,
    allowBroadBind: config.allowBroadBind,
    startOnBoot: config.startOnBoot
  };
}

export function remoteAccessViewFromEnvMap(envMap: Record<string, string>): RemoteAccessConfigView {
  const host = envMap.PANEL_HOST || envMap.BOT_SETTINGS_HOST || '127.0.0.1';
  const port = parsePort(envMap.PANEL_PORT || envMap.BOT_SETTINGS_PORT, 3100);
  const publicOrigin = envMap.PANEL_PUBLIC_ORIGIN || defaultPublicOrigin(host, port);
  const allowedOrigins = normalizeOriginsListForView(envMap.PANEL_ALLOWED_ORIGINS || '');
  return {
    host,
    port,
    publicOrigin,
    remoteEnabled: parseBoolean(envMap.PANEL_REMOTE_ENABLED, false),
    requireAuth: parseBoolean(envMap.PANEL_AUTH_REQUIRED, true),
    adminTokenConfigured: Boolean(envMap.PANEL_ADMIN_TOKEN?.trim()),
    allowedOrigins,
    effectiveAllowedOrigins: unique([publicOrigin, ...originsFromList(allowedOrigins)]),
    openBrowser: parseBoolean(envMap.PANEL_OPEN_BROWSER, true),
    allowBroadBind: parseBoolean(envMap.PANEL_ALLOW_BROAD_BIND, false),
    startOnBoot: parseBoolean(envMap.PANEL_START_ON_BOOT, false)
  };
}

export function normalizeRemoteAccessSettings(
  input: unknown,
  currentEnvMap: Record<string, string>
): NormalizedRemoteAccessSettings {
  if (!input || typeof input !== 'object') {
    throw new Error('Remote access settings must be an object.');
  }
  const value = input as Record<string, unknown>;
  const current = remoteAccessViewFromEnvMap(currentEnvMap);
  const host = stringValue(value.panelHost, current.host).trim();
  if (!host) {
    throw new Error('PANEL_HOST is required.');
  }

  const port = parsePort(value.panelPort, 0);
  if (!port) {
    throw new Error('A valid PANEL_PORT is required.');
  }

  const remoteEnabled = booleanValue(value.panelRemoteEnabled, current.remoteEnabled);
  const requireAuth = booleanValue(value.panelAuthRequired, current.requireAuth);
  const allowBroadBind = booleanValue(value.panelAllowBroadBind, current.allowBroadBind);
  assertAllowedBind({ host, remoteEnabled, allowBroadBind });

  const publicOrigin = normalizeOrigin(
    stringValue(value.panelPublicOrigin, '').trim() || defaultPublicOrigin(host, port),
    'PANEL_PUBLIC_ORIGIN'
  );
  const allowedOrigins = normalizeOriginsList(stringValue(value.panelAllowedOrigins, current.allowedOrigins));
  const openBrowser = booleanValue(value.panelOpenBrowser, current.openBrowser);
  const startOnBoot = booleanValue(value.panelStartOnBoot, current.startOnBoot);

  const existingToken = currentEnvMap.PANEL_ADMIN_TOKEN?.trim() || '';
  const tokenInput = stringValue(value.panelAdminToken, '').trim();
  const clearToken = booleanValue(value.clearPanelAdminToken, false);
  const nextToken = clearToken ? '' : tokenInput || existingToken;
  if (remoteEnabled && requireAuth && !nextToken) {
    throw new Error('PANEL_ADMIN_TOKEN is required when remote access and authentication are enabled.');
  }

  return {
    settings: {
      host,
      port,
      publicOrigin,
      remoteEnabled,
      requireAuth,
      adminTokenConfigured: Boolean(nextToken),
      allowedOrigins,
      effectiveAllowedOrigins: unique([publicOrigin, ...originsFromList(allowedOrigins)]),
      openBrowser,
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
    PANEL_HOST: normalized.settings.host,
    PANEL_PORT: String(normalized.settings.port),
    PANEL_PUBLIC_ORIGIN: normalized.settings.publicOrigin,
    PANEL_REMOTE_ENABLED: String(normalized.settings.remoteEnabled),
    PANEL_AUTH_REQUIRED: String(normalized.settings.requireAuth),
    PANEL_ALLOWED_ORIGINS: normalized.settings.allowedOrigins,
    PANEL_OPEN_BROWSER: String(normalized.settings.openBrowser),
    PANEL_ALLOW_BROAD_BIND: String(normalized.settings.allowBroadBind),
    PANEL_START_ON_BOOT: String(normalized.settings.startOnBoot)
  };
  if (normalized.adminTokenUpdate !== undefined) {
    updates.PANEL_ADMIN_TOKEN = normalized.adminTokenUpdate;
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
    effective.openBrowser !== saved.openBrowser ||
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
      .map((entry) => normalizeOrigin(entry, 'PANEL_ALLOWED_ORIGINS'))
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
