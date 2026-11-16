import { closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import type { AccountRuntimeMetadata, AccountRuntimeSettings, ComposeInfraMode, CreateAccountRuntimeInput } from './types';
import { isPrimaryEligibleTransportProviderId, normalizeTransportProviderId } from '../transport/providerRegistry';

export const DEFAULT_BOT_ENV_FILE = '.env';
export const DEFAULT_WHATSAPP_ACCOUNT_ID = 'operator-console';

export const SHARED_RUNTIME_DEPLOYMENT_KEYS = [
  'BOT_INTERNAL_ADMIN_TOKEN',
  'BOT_INTERNAL_ADMIN_TOKEN_FILE',
  'PIWIGO_WABP_NETWORK',
  'WABP_BOT_NETWORK_ALIAS',
  'WABP_POSTGRES_NETWORK_ALIAS',
  'WABP_REDIS_NETWORK_ALIAS',
  'PIWIGO_WABP_CONFIG_DIR',
  'PIWIGO_WABP_CONFIG_GID'
] as const;

/** Per-binding only: never reconcile these values from the console's shared env. */
export const TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS = [
  'TOPOMARE_MFA_WHATSAPP_CONFIG_GID',
  'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE',
  'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE',
  'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE',
  'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE',
  'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE',
  'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE',
  'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS',
  'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS'
] as const;

const OPERATOR_CONSOLE_MFA_ENV_SHADOWS = {
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: '',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE: '',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE: '',
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
  TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: '5',
  TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60',
  TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: '600',
  TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: '2500'
} as const satisfies Record<(typeof TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS)[number], string>;

export const EDITABLE_ENV_KEYS = [
  'BOT_ENV_FILE',
  'COMPOSE_INFRA_MODE',
  'DATABASE_URL',
  'REDIS_URL',
  'WHATSAPP_SESSION_ID',
  'RUNTIME_BINDING_ID',
  'WHATSAPP_ACCOUNT_ID',
  'APP_PORT',
  'ACCOUNT_RUNTIME_HOST_PORT',
  'APP_BASE_URL',
  'WA_AUTH_STRATEGY',
  'WA_LOCAL_AUTH_PATH',
  'WA_LINK_METHOD',
  'WA_PAIRING_PHONE_NUMBER',
  'WA_PAIRING_CODE_SHOW_NOTIFICATION',
  'WA_PAIRING_CODE_INTERVAL_MS',
  'WA_PRIMARY_TRANSPORT_PROVIDER',
  'WA_WHATSMEOW_DAEMON_URL',
  'WA_WHATSMEOW_DAEMON_COMMAND',
  'WA_WHATSMEOW_STORE_DSN',
  'WA_BAILEYS_AUTH_PATH',
  'WA_WEB_FEATURE_IDLE_TIMEOUT_MS',
  'WA_BAILEYS_PASSKEY_SIGNER_MODULE',
  ...TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS,
  ...SHARED_RUNTIME_DEPLOYMENT_KEYS
] as const;

export function selectedBotEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BOT_ENV_FILE?.trim() || DEFAULT_BOT_ENV_FILE;
}

export function resolveEnvPath(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(repoRoot, selectedBotEnvFile(env));
}

export function loadSelectedEnv(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { excludedKeys?: readonly string[] } = {}
): {
  env: NodeJS.ProcessEnv;
  envFile: string;
  envPath: string;
} {
  const envFile = selectedBotEnvFile(env);
  const envPath = resolveEnvPath(repoRoot, env);
  const loadedEnv: NodeJS.ProcessEnv = {};
  dotenv.config({
    path: envPath,
    processEnv: loadedEnv,
    quiet: true
  });
  const excludedKeys = new Set(options.excludedKeys ?? []);
  for (const [key, value] of Object.entries(loadedEnv)) {
    if (!excludedKeys.has(key) && env[key] === undefined) {
      env[key] = value;
    }
  }
  return { env, envFile, envPath };
}

/**
 * Load the selected managed-runtime descriptor without making the operator
 * console process an MFA receiver. Runtime launch configuration is read from
 * the descriptor explicitly by OperatorConsoleAccountRuntimeService.
 */
export function loadOperatorConsoleSelectedEnv(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env
): ReturnType<typeof loadSelectedEnv> {
  for (const key of TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS) {
    delete env[key];
  }
  const loaded = loadSelectedEnv(repoRoot, env, {
    excludedKeys: TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS
  });
  Object.assign(env, OPERATOR_CONSOLE_MFA_ENV_SHADOWS);
  return loaded;
}

export function listBotEnvFiles(repoRoot: string): string[] {
  const files = new Set<string>();
  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name.endsWith('.example') || entry.name.endsWith('.tmp')) {
      continue;
    }
    if (entry.name.startsWith('.env.')) {
      files.add(entry.name);
    }
  }
  return [...files].sort((left, right) => left.localeCompare(right));
}

export function listKnownEnvFiles(repoRoot: string): string[] {
  return [DEFAULT_BOT_ENV_FILE, ...listBotEnvFiles(repoRoot)];
}

export function readEnvText(envPath: string, exampleEnvPath: string): string {
  if (existsSync(envPath)) {
    return readFileSync(envPath, 'utf8');
  }
  if (existsSync(exampleEnvPath)) {
    return readFileSync(exampleEnvPath, 'utf8');
  }
  return '';
}

export function readEnvMap(envPath: string, exampleEnvPath: string): Record<string, string> {
  return readEnvMapFromText(readEnvText(envPath, exampleEnvPath));
}

export function readEnvMapFromText(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || !match[1] || match[2] === undefined) {
      continue;
    }
    map[match[1]] = unquoteEnvValue(match[2]);
  }
  return map;
}

export function writeEnvFile(
  envPath: string,
  sourceText: string,
  updates: Record<string, string>,
  editableKeys: readonly string[] = EDITABLE_ENV_KEYS
): void {
  const sourceLines = sourceText ? sourceText.split(/\r?\n/) : [];
  const seen = new Set<string>();
  const lines = sourceLines.map((line) => {
    const match = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*)=(.*)$/);
    if (!match || !match[2] || !Object.hasOwn(updates, match[2])) {
      return line;
    }
    const key = match[2];
    seen.add(key);
    return `${match[1] ?? ''}${key}${match[3] ?? ''}=${quoteEnvValue(updates[key] ?? '')}`;
  });

  for (const key of editableKeys) {
    if (Object.hasOwn(updates, key) && !seen.has(key)) {
      lines.push(`${key}=${quoteEnvValue(updates[key] ?? '')}`);
    }
  }

  // The production lifecycle broker requires private descriptors. Set the
  // mode on both creation and update without following a replacement symlink.
  const descriptor = openSync(envPath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error('Runtime descriptor must be a regular file with one link.');
    }
    fchmodSync(descriptor, 0o600);
    ftruncateSync(descriptor, 0);
    writeFileSync(descriptor, `${lines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
  } finally {
    closeSync(descriptor);
  }
}

export function resolveAccountRuntimeMetadata(input: {
  repoRoot: string;
  env?: NodeJS.ProcessEnv | undefined;
  envMap?: Record<string, string> | undefined;
}): AccountRuntimeMetadata {
  const env = input.env ?? process.env;
  const envMap = input.envMap ?? {};
  const whatsAppAccountId = envMap.WHATSAPP_ACCOUNT_ID || env.WHATSAPP_ACCOUNT_ID || '';
  const runtimeBindingId = envMap.RUNTIME_BINDING_ID || env.RUNTIME_BINDING_ID || '';
  const whatsAppSessionId = envMap.WHATSAPP_SESSION_ID || env.WHATSAPP_SESSION_ID || '';
  const safeBindingId = safeFileComponent(runtimeBindingId || whatsAppAccountId || selectedBotEnvFile(env));
  const safeAccountId = safeFileComponent(whatsAppAccountId || runtimeBindingId || selectedBotEnvFile(env));
  const appPort = parsePort(envMap.APP_PORT ?? env.APP_PORT, 3000);
  return {
    envFile: selectedBotEnvFile(env),
    envPath: resolveEnvPath(input.repoRoot, env),
    composeInfraMode: normalizeComposeInfraMode(envMap.COMPOSE_INFRA_MODE ?? env.COMPOSE_INFRA_MODE),
    whatsAppSessionId,
    runtimeBindingId,
    whatsAppAccountId,
    safeBindingId,
    safeAccountId,
    appPort,
    appBaseUrl: envMap.APP_BASE_URL || env.APP_BASE_URL || `http://localhost:${appPort}`,
    logPath:
      env.RUNTIME_LOG_PATH ||
      envMap.RUNTIME_LOG_PATH ||
      path.posix.join('/app/logs', `${safeBindingId}-account.log`),
    pidPath: path.posix.join('/app/tmp', `${safeBindingId}.pid`)
  };
}

export function loadAccountRuntimeSettings(envMap: Record<string, string>, envPath: string): AccountRuntimeSettings {
  return {
    enableWhatsappRuntime: true,
    startOnOperatorConsoleBoot: parseBoolean(envMap.START_ON_OPERATOR_CONSOLE_BOOT, false),
    waPrimaryTransportProvider: normalizePrimaryTransportProvider(envMap.WA_PRIMARY_TRANSPORT_PROVIDER),
    waLinkMethod: envMap.WA_LINK_METHOD === 'pairing_code' ? 'pairing_code' : 'qr',
    waPairingPhoneNumber: envMap.WA_PAIRING_PHONE_NUMBER || '',
    waPairingCodeShowNotification: parseBoolean(envMap.WA_PAIRING_CODE_SHOW_NOTIFICATION, true),
    waPairingCodeIntervalMs: parsePositiveInt(envMap.WA_PAIRING_CODE_INTERVAL_MS, 180000),
    envExists: existsSync(envPath)
  };
}

export function normalizeCreateAccountRuntimeInput(input: unknown): CreateAccountRuntimeInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Create runtime input must be an object.');
  }
  const value = input as Record<string, unknown>;
  const settings = normalizeSettings(value.settings);
  const whatsAppAccountId = String(value.whatsAppAccountId || '').trim();
  const whatsAppSessionId = String(value.whatsAppSessionId || whatsAppAccountId).trim();
  const runtimeBindingId = String(value.runtimeBindingId || `${whatsAppSessionId}-${whatsAppAccountId}`).trim();
  const whatsAppSessionDisplayName = optionalDisplayName(value.whatsAppSessionDisplayName);
  const runtimeBindingDisplayName = optionalDisplayName(value.runtimeBindingDisplayName);
  const whatsAppAccountDisplayName = optionalDisplayName(value.whatsAppAccountDisplayName);
  if (!whatsAppAccountId) {
    throw new Error('WhatsApp account ID is required.');
  }
  if (!whatsAppSessionId) {
    throw new Error('WhatsApp session ID is required.');
  }
  if (!runtimeBindingId) {
    throw new Error('Runtime binding ID is required.');
  }
  const appPort = parsePort(value.appPort, 0);
  if (!appPort) {
    throw new Error('A valid app port is required.');
  }
  const safeBindingId = safeFileComponent(runtimeBindingId);
  return {
    whatsAppSessionId,
    ...(whatsAppSessionDisplayName !== undefined ? { whatsAppSessionDisplayName } : {}),
    runtimeBindingId,
    ...(runtimeBindingDisplayName !== undefined ? { runtimeBindingDisplayName } : {}),
    whatsAppAccountId,
    ...(whatsAppAccountDisplayName !== undefined ? { whatsAppAccountDisplayName } : {}),
    envFile: value.envFile ? String(value.envFile).trim() : `.env.${safeBindingId}`,
    appPort,
    appBaseUrl: String(value.appBaseUrl || `http://${accountRuntimeNetworkAlias(runtimeBindingId)}:${appPort}`).trim(),
    waLocalAuthPath: String(value.waLocalAuthPath || whatsappSessionLocalAuthPath(whatsAppSessionId)).trim(),
    settings
  };
}

export function accountRuntimeNetworkAlias(runtimeBindingId: string): string {
  const component = runtimeBindingId.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!component) throw new Error('Runtime binding ID must produce a network alias.');
  return `wabp-${component}-bot`;
}

export function optionalDisplayName(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = String(value).trim();
  return trimmed || undefined;
}

export function normalizeSettings(input: unknown): Omit<AccountRuntimeSettings, 'envExists'> {
  const value = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const settings = {
    enableWhatsappRuntime: true,
    startOnOperatorConsoleBoot: value.startOnOperatorConsoleBoot === true,
    waPrimaryTransportProvider: normalizePrimaryTransportProvider(value.waPrimaryTransportProvider),
    waLinkMethod: value.waLinkMethod === 'pairing_code' ? 'pairing_code' as const : 'qr' as const,
    waPairingPhoneNumber: String(value.waPairingPhoneNumber || '').trim(),
    waPairingCodeShowNotification: value.waPairingCodeShowNotification !== false,
    waPairingCodeIntervalMs: parsePositiveInt(value.waPairingCodeIntervalMs, 180000)
  };
  validatePairingSettings(settings);
  return settings;
}

export function settingsToEnvUpdates(settings: Omit<AccountRuntimeSettings, 'envExists'>): Record<string, string> {
  return {
    WA_PRIMARY_TRANSPORT_PROVIDER: settings.waPrimaryTransportProvider,
    WA_LINK_METHOD: settings.waLinkMethod,
    WA_PAIRING_PHONE_NUMBER: settings.waPairingPhoneNumber,
    WA_PAIRING_CODE_SHOW_NOTIFICATION: String(settings.waPairingCodeShowNotification),
    WA_PAIRING_CODE_INTERVAL_MS: String(settings.waPairingCodeIntervalMs)
  };
}

export function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function parsePositiveInt(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parsePort(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

export function normalizeComposeInfraMode(value: unknown): ComposeInfraMode {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'local') {
    return 'local';
  }
  if (normalized === 'external') {
    return 'external';
  }
  throw new Error('COMPOSE_INFRA_MODE must be either "local" or "external".');
}

export function safeFileComponent(value: unknown): string {
  const safe = String(value || DEFAULT_WHATSAPP_ACCOUNT_ID)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || DEFAULT_WHATSAPP_ACCOUNT_ID;
}

export function quoteEnvValue(value: unknown): string {
  const raw = String(value ?? '');
  if (!raw || /^[A-Za-z0-9_./:@-]+$/.test(raw)) {
    return raw;
  }
  return JSON.stringify(raw);
}

export function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function validatePairingSettings(settings: Omit<AccountRuntimeSettings, 'envExists'>): void {
  if (settings.waPairingPhoneNumber && !normalizePhoneNumber(settings.waPairingPhoneNumber)) {
    throw new Error('WA_PAIRING_PHONE_NUMBER must include at least one digit.');
  }
}

function normalizePhoneNumber(raw: string): string {
  return raw.replace(/\D/g, '');
}

function normalizePrimaryTransportProvider(value: unknown): string {
  const providerId = normalizeTransportProviderId(value);
  if (!isPrimaryEligibleTransportProviderId(providerId)) {
    throw new Error(`Unsupported primary WhatsApp transport provider: ${providerId}.`);
  }
  return providerId;
}

export function whatsappSessionLocalAuthPath(whatsAppSessionId: string): string {
  return `/app/data/wwebjs_auth/sessions/${safeFileComponent(whatsAppSessionId)}`;
}

export function whatsappSessionBaileysAuthPath(whatsAppSessionId: string): string {
  return `/app/data/baileys_auth/sessions/${safeFileComponent(whatsAppSessionId)}`;
}
