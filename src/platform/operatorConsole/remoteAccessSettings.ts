import type { OperatorConsoleConfig, RemoteAccessConfigView } from './types';
import { assertAllowedBind, WABP_CONSOLE_CANONICAL_ORIGIN } from './config';
import { parsePort } from './envFile';

export const REMOTE_ACCESS_ENV_KEYS = [
  'OPERATOR_CONSOLE_HOST',
  'OPERATOR_CONSOLE_PORT',
  'OPERATOR_CONSOLE_ALLOW_BROAD_BIND'
] as const;

export interface NormalizedRemoteAccessSettings {
  settings: RemoteAccessConfigView;
}

export function remoteAccessViewFromConfig(config: OperatorConsoleConfig): RemoteAccessConfigView {
  return {
    host: config.host,
    port: config.port,
    publicOrigin: config.publicOrigin,
    tailscaleOrigin: config.tailscaleOrigin,
    remoteEnabled: true,
    requireAuth: true,
    allowBroadBind: config.allowBroadBind,
    startOnBoot: config.startOnBoot
  };
}

export function remoteAccessViewFromEnvMap(
  envMap: Record<string, string>,
  startOnBoot = true
): RemoteAccessConfigView {
  return {
    host: envMap.OPERATOR_CONSOLE_HOST || '127.0.0.1',
    port: parsePort(envMap.OPERATOR_CONSOLE_PORT, 3100),
    publicOrigin: envMap.TOPOMARE_OPERATOR_CONSOLE_ORIGIN || WABP_CONSOLE_CANONICAL_ORIGIN,
    tailscaleOrigin: envMap.TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN || '',
    remoteEnabled: true,
    requireAuth: true,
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
  const host = stringValue(value.host, current.host).trim();
  if (!host) {
    throw new Error('OPERATOR_CONSOLE_HOST is required.');
  }
  const port = parsePort(value.port, 0);
  if (!port) {
    throw new Error('A valid OPERATOR_CONSOLE_PORT is required.');
  }
  const allowBroadBind = booleanValue(value.allowBroadBind, current.allowBroadBind);
  assertAllowedBind({ host, allowBroadBind });

  return {
    settings: {
      ...current,
      host,
      port,
      allowBroadBind,
      startOnBoot: booleanValue(value.startOnBoot, current.startOnBoot)
    }
  };
}

export function remoteAccessSettingsToEnvUpdates(
  normalized: NormalizedRemoteAccessSettings
): Record<string, string> {
  return {
    OPERATOR_CONSOLE_HOST: normalized.settings.host,
    OPERATOR_CONSOLE_PORT: String(normalized.settings.port),
    OPERATOR_CONSOLE_ALLOW_BROAD_BIND: String(normalized.settings.allowBroadBind)
  };
}

export function remoteAccessRestartRequired(
  effective: RemoteAccessConfigView,
  saved: RemoteAccessConfigView
): boolean {
  return effective.host !== saved.host ||
    effective.port !== saved.port ||
    effective.allowBroadBind !== saved.allowBroadBind;
}

function stringValue(value: unknown, fallback: string): string {
  return value === undefined || value === null ? fallback : String(value);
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
