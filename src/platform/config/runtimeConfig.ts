import { withSecretEncryptionKeyFromFile } from './instanceSecret';
import { chatArchiveWebConfigFromAppConfig } from '../chatArchive/chatArchiveWebConfig';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DEFAULT_WABS_INDEX_URL } from '../pluginRuntime/manager/wabsIndex';
import { loadRuntimeEnv } from './env';
import { withCurrentSettingNames } from './formerSettingNames';
import { commaSeparatedList, optionalUrlString, readStrictDeploymentSecretFile } from './configPrimitives';
import {
  readTopomareDeploymentSecrets,
  TOPOMARE_DEPLOYMENT_ENV_KEYS,
  topomareDeploymentEnvShape,
  type TopomareDeploymentConfig,
  type TopomareDeploymentOptionalKey
} from '../integrations/topomareDeployment/config';
import {
  DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID,
  isRetiredTransportProviderId,
  primaryEligibleTransportProviders
} from '../transport/providerRegistry';

const booleanValue = (defaultValue: boolean) => z
  .preprocess((value) => {
    if (value === undefined || value === '') {
      return defaultValue;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
  }, z.boolean());

const optionalUrlStringWithDefault = (defaultValue: string) => z
  .string()
  .optional()
  .default(defaultValue)
  .refine((value) => value === '' || z.string().url().safeParse(value).success, 'Invalid url');

const optionalCommaSeparatedList = z
  .preprocess((value) => {
    if (value === undefined) {
      return undefined;
    }
    if (Array.isArray(value)) {
      return value;
    }
    return String(value).split(',').map((entry) => entry.trim()).filter(Boolean);
  }, z.array(z.string()).optional());

let retiredPrimaryProviderReported = false;

/**
 * WABP runs on whatsmeow only. A removed provider (Baileys, 12-09) that env files or stored runtime binding config
 * still name reads as the default, once reported, so those accounts keep starting.
 */
const primaryProviderIdString = (defaultValue: string) => z
  .preprocess((value) => {
    if (value === undefined || value === null || value === '') {
      return defaultValue;
    }
    if (typeof value === 'string' && isRetiredTransportProviderId(value.trim())) {
      if (!retiredPrimaryProviderReported) {
        retiredPrimaryProviderReported = true;
        process.emitWarning(
          `WA_PRIMARY_TRANSPORT_PROVIDER=${value.trim()} names a removed provider; using ${defaultValue}.`,
          { code: 'WABP_RETIRED_TRANSPORT_PROVIDER' }
        );
      }
      return defaultValue;
    }
    return value;
  }, z.string().trim().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/, 'Invalid provider id'))
  .refine(
    (providerId) => primaryEligibleTransportProviders().some((provider) => provider.id === providerId),
    `WABP runs on ${DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID} only`
  );

const optionalPort = z.preprocess((value) => (
  value === undefined || value === '' ? undefined : value
), z.coerce.number().int().min(1).max(65_535).optional());

export const appConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  WHATSAPP_SESSION_ID: z.string().optional().default(''),
  RUNTIME_BINDING_ID: z.string().optional().default(''),
  WHATSAPP_ACCOUNT_ID: z.string().min(1).default('operator-console'),
  WA_AUTH_STRATEGY: z.enum(['local', 'remote']).default('local'),
  WA_LOCAL_AUTH_PATH: z.string().optional().default(''),
  WA_LINK_METHOD: z.enum(['pairing_code', 'qr']).default('qr'),
  WA_PAIRING_PHONE_NUMBER: z.string().optional().default(''),
  WA_PAIRING_CODE_SHOW_NOTIFICATION: booleanValue(true),
  WA_PAIRING_CODE_INTERVAL_MS: z.coerce.number().int().positive().default(180000),
  WA_PRIMARY_TRANSPORT_PROVIDER: primaryProviderIdString(DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID),
  WA_WHATSMEOW_DAEMON_URL: z.string().url().default('http://127.0.0.1:32145'),
  WA_WHATSMEOW_DAEMON_COMMAND: z.string().min(1).default('/usr/local/bin/wabp-whatsmeow-daemon'),
  WA_WHATSMEOW_STORE_DSN: z.string().optional().default(''),
  WA_WHATSMEOW_RESET_AUTH_ON_START: booleanValue(false),
  /**
   * Where Baileys kept its community mutation ledger; whatsmeow reads it until the daemon holds one. Blank uses the
   * session's /app/data/baileys_auth/sessions/<session>.
   */
  WA_BAILEYS_AUTH_PATH: z.string().optional().default(''),
  WA_WEB_FEATURE_IDLE_TIMEOUT_MS: z.coerce.number().int().min(0).max(3600000).default(300000),
  WA_WEB_FEATURE_START_TIMEOUT_MS: z.coerce.number().int().min(10000).max(600000).default(120000),
  WA_TRANSPORT_RAW_ERROR_LOG: z.enum(['off', 'redacted', 'raw']).default('off'),
  WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: z.coerce.number().int().positive().max(262144).default(20000),
  WA_REMOTE_AUTH_STORE_MODULE: z.string().optional().default(''),
  WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: z.coerce.number().int().positive().default(300000),
  PUPPETEER_EXECUTABLE_PATH: z.string().optional(),
  PUPPETEER_ARGS: optionalCommaSeparatedList,
  APP_HOST: z.string().min(1).default('0.0.0.0'),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  ACCOUNT_RUNTIME_HOST_PORT: optionalPort,
  APP_BASE_URL: z.string().url().default('http://localhost:3000'),
  // The Topomare deployment's own settings (inert unless configured; see integrations/topomareDeployment).
  ...topomareDeploymentEnvShape,
  /** WABP's own member archive site (standalone): its public origin; members sign in with links from the bot. */
  WABP_ARCHIVE_PUBLIC_URL: optionalUrlString,
  WABP_DEFAULT_SEARXNG_URL: optionalUrlString,
  EVENT_CALENDAR_PUBLICATION_MODE: z.enum(['legacy', 'dual', 'workspace']).default('legacy'),
  WORKSPACE_CONNECTOR_BASE_URL: optionalUrlString,
  WORKSPACE_CONNECTOR_OIDC_ISSUER: optionalUrlString,
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_INSTALLATION_ID: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED: booleanValue(false),
  BOT_INTERNAL_ADMIN_TOKEN: z.string().optional().default(''),
  BOT_INTERNAL_ADMIN_TOKEN_FILE: z.string().optional().default(''),
  SECRET_ENCRYPTION_KEY: z.string().min(16),
  MEDIA_STORAGE_DIR: z.string().min(1).default('/app/data/media-storage'),
  PLUGIN_INSTALL_DIR: z.string().min(1).default('/app/data/plugin-installations'),
  PLUGIN_DATABASE_DIR: z.string().min(1).default('/app/data/plugin-databases'),
  WABS_INDEX_URL: optionalUrlStringWithDefault(DEFAULT_WABS_INDEX_URL),
  WABS_DISABLED: booleanValue(false),
  PLUGIN_SOURCE_INDEX_PATHS: commaSeparatedList,
  PLUGIN_ALLOW_SIDELOAD: booleanValue(false),
  PLUGIN_ALLOW_LOCAL_DEV: booleanValue(false),
  PLUGIN_ALLOW_UNVERIFIED_LOAD: booleanValue(false),
  PLUGIN_MAX_PACKAGE_BYTES: z.coerce.number().int().positive().default(52428800),
  CHAT_ARCHIVE_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info')
});

export type AppConfig = Omit<
  z.infer<typeof appConfigSchema>,
  | TopomareDeploymentOptionalKey
  | 'WHATSAPP_SESSION_ID'
  | 'RUNTIME_BINDING_ID'
  | 'WA_BAILEYS_AUTH_PATH'
  | 'WORKSPACE_CONNECTOR_BASE_URL'
  | 'WORKSPACE_CONNECTOR_OIDC_ISSUER'
  | 'WORKSPACE_CONNECTOR_OIDC_AUDIENCE'
  | 'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID'
  | 'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE'
  | 'WORKSPACE_CONNECTOR_INSTALLATION_ID'
  | 'EVENT_CALENDAR_PUBLICATION_MODE'
  | 'WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED'
> & {
  WHATSAPP_SESSION_ID: string;
  RUNTIME_BINDING_ID: string;
  WA_BAILEYS_AUTH_PATH?: string | undefined;
  WORKSPACE_CONNECTOR_BASE_URL?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_ISSUER?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE?: string | undefined;
  WORKSPACE_CONNECTOR_INSTALLATION_ID?: string | undefined;
  EVENT_CALENDAR_PUBLICATION_MODE?: 'legacy' | 'dual' | 'workspace' | undefined;
  WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED?: boolean | undefined;
  workspaceConnectorOidcClientSecret?: string | undefined;
} & TopomareDeploymentConfig;

export const APP_CONFIG_ENV_BOOTSTRAP_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_URL',
  'WHATSAPP_SESSION_ID',
  'RUNTIME_BINDING_ID',
  'WHATSAPP_ACCOUNT_ID',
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
  'WA_WHATSMEOW_RESET_AUTH_ON_START',
  'WA_BAILEYS_AUTH_PATH',
  'WA_WEB_FEATURE_IDLE_TIMEOUT_MS',
  'WA_WEB_FEATURE_START_TIMEOUT_MS',
  'WA_TRANSPORT_RAW_ERROR_LOG',
  'WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES',
  'WA_REMOTE_AUTH_STORE_MODULE',
  'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS',
  'APP_HOST',
  'APP_PORT',
  'ACCOUNT_RUNTIME_HOST_PORT',
  'APP_BASE_URL',
  ...TOPOMARE_DEPLOYMENT_ENV_KEYS,
  'WABP_ARCHIVE_PUBLIC_URL',
  'WABP_DEFAULT_SEARXNG_URL',
  'EVENT_CALENDAR_PUBLICATION_MODE',
  'WORKSPACE_CONNECTOR_BASE_URL',
  'WORKSPACE_CONNECTOR_OIDC_ISSUER',
  'WORKSPACE_CONNECTOR_OIDC_AUDIENCE',
  'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID',
  'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE',
  'WORKSPACE_CONNECTOR_INSTALLATION_ID',
  'WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED',
  'BOT_INTERNAL_ADMIN_TOKEN',
  'BOT_INTERNAL_ADMIN_TOKEN_FILE',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_ARGS',
  'SECRET_ENCRYPTION_KEY',
  'PLUGIN_DATABASE_DIR',
  'LOG_LEVEL'
] as const satisfies readonly (keyof AppConfig)[];

let cachedConfig: AppConfig | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  cachedConfig ??= parseAppConfigEnv(loadRuntimeEnv(env).env);
  return cachedConfig;
}

export function parseAppConfigEnv(env: NodeJS.ProcessEnv): AppConfig {
  return parseAppConfigInput(selectBootstrapEnv(withCurrentSettingNames(withSecretEncryptionKeyFromFile(env))));
}

/**
 * Every configuration path (processes, the session linker, config models) gets the
 * instance key file when no key is configured; see instanceSecret.ts.
 */
function withSecretEncryptionKey(input: Record<string, unknown>): Record<string, unknown> {
  if (typeof input.SECRET_ENCRYPTION_KEY === 'string' && input.SECRET_ENCRYPTION_KEY.trim()) return input;
  const file = typeof input.SECRET_ENCRYPTION_KEY_FILE === 'string' && input.SECRET_ENCRYPTION_KEY_FILE.trim()
    ? input.SECRET_ENCRYPTION_KEY_FILE
    : process.env.SECRET_ENCRYPTION_KEY_FILE;
  const key = withSecretEncryptionKeyFromFile({ SECRET_ENCRYPTION_KEY: '', SECRET_ENCRYPTION_KEY_FILE: file }).SECRET_ENCRYPTION_KEY;
  if (!key?.trim()) {
    throw new Error('Set SECRET_ENCRYPTION_KEY, or SECRET_ENCRYPTION_KEY_FILE to a file holding the key (the operator console creates it on first start).');
  }
  return { ...input, SECRET_ENCRYPTION_KEY: key };
}

export function parseAppConfigInput(input: Record<string, unknown>): AppConfig {
  const parsed = appConfigSchema.parse(withSecretEncryptionKey(input));
  chatArchiveWebConfigFromAppConfig(parsed);
  const whatsAppSessionId = parsed.WHATSAPP_SESSION_ID.trim() || parsed.WHATSAPP_ACCOUNT_ID;
  const runtimeBindingId = parsed.RUNTIME_BINDING_ID.trim() || whatsAppSessionId;
  // The Topomare deployment's secret files (gallery, calendar publication, login-code sender).
  const topomareDeploymentSecrets = readTopomareDeploymentSecrets(input, parsed);
  const workspaceConnectorOidcClientSecret = readStrictDeploymentSecretFile(
    parsed.WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE,
    'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE'
  );
  assertWorkspaceConnectorDeploymentConfig(parsed, workspaceConnectorOidcClientSecret);
  const botInternalAdminToken = parsed.BOT_INTERNAL_ADMIN_TOKEN.trim()
    || readOptionalSecretFile(parsed.BOT_INTERNAL_ADMIN_TOKEN_FILE);
  return {
    ...parsed,
    ...topomareDeploymentSecrets,
    workspaceConnectorOidcClientSecret,
    BOT_INTERNAL_ADMIN_TOKEN: botInternalAdminToken,
    WHATSAPP_SESSION_ID: whatsAppSessionId,
    RUNTIME_BINDING_ID: runtimeBindingId,
    WA_LOCAL_AUTH_PATH: parsed.WA_LOCAL_AUTH_PATH || (whatsAppSessionId ? whatsappSessionLocalAuthPath(whatsAppSessionId) : ''),
    WA_BAILEYS_AUTH_PATH: parsed.WA_BAILEYS_AUTH_PATH || (whatsAppSessionId ? whatsappSessionBaileysAuthPath(whatsAppSessionId) : '')
  };
}

function assertWorkspaceConnectorDeploymentConfig(
  parsed: z.infer<typeof appConfigSchema>,
  clientSecret: string
): void {
  const values = [
    parsed.WORKSPACE_CONNECTOR_BASE_URL ?? '',
    parsed.WORKSPACE_CONNECTOR_OIDC_ISSUER ?? '',
    parsed.WORKSPACE_CONNECTOR_OIDC_AUDIENCE,
    parsed.WORKSPACE_CONNECTOR_OIDC_CLIENT_ID,
    parsed.WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE,
    parsed.WORKSPACE_CONNECTOR_INSTALLATION_ID
  ];
  const configured = values.filter((value) => value !== '').length;
  if (configured === 0) {
    if (parsed.EVENT_CALENDAR_PUBLICATION_MODE !== 'legacy') {
      throw new Error('Workspace connector deployment configuration is required for dual or workspace calendar publication.');
    }
    return;
  }
  if (configured !== values.length || clientSecret === '') {
    throw new Error('Workspace connector deployment configuration must be supplied all-or-none.');
  }
  if (
    parsed.EVENT_CALENDAR_PUBLICATION_MODE === 'workspace'
    && parsed.PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE !== ''
  ) {
    throw new Error('Workspace-only calendar publication forbids the legacy Piwigo publication secret.');
  }
  if (
    parsed.EVENT_CALENDAR_PUBLICATION_MODE === 'dual'
    && parsed.PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE === ''
  ) {
    throw new Error('Dual calendar publication requires the legacy Piwigo publication secret.');
  }
  for (const [name, value] of [
    ['WORKSPACE_CONNECTOR_BASE_URL', parsed.WORKSPACE_CONNECTOR_BASE_URL!],
    ['WORKSPACE_CONNECTOR_OIDC_ISSUER', parsed.WORKSPACE_CONNECTOR_OIDC_ISSUER!]
  ] as const) {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (url.pathname !== '/' && url.pathname.endsWith('/'))
    ) {
      throw new Error(`${name} must be a canonical HTTPS URL without credentials, query, or fragment.`);
    }
  }
  for (const [name, value] of [
    ['WORKSPACE_CONNECTOR_OIDC_AUDIENCE', parsed.WORKSPACE_CONNECTOR_OIDC_AUDIENCE],
    ['WORKSPACE_CONNECTOR_OIDC_CLIENT_ID', parsed.WORKSPACE_CONNECTOR_OIDC_CLIENT_ID],
    ['WORKSPACE_CONNECTOR_INSTALLATION_ID', parsed.WORKSPACE_CONNECTOR_INSTALLATION_ID]
  ] as const) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/u.test(value)) {
      throw new Error(`${name} is invalid.`);
    }
  }
}

export function assertExplicitAccountRuntimeIdentity(env: NodeJS.ProcessEnv): void {
  const missing = [
    'WHATSAPP_ACCOUNT_ID',
    'WHATSAPP_SESSION_ID',
    'RUNTIME_BINDING_ID'
  ].filter((key) => !env[key]?.trim());
  if (missing.length === 0) {
    return;
  }
  throw new Error(
    `Account runtime requires explicit WHATSAPP_ACCOUNT_ID, WHATSAPP_SESSION_ID, and RUNTIME_BINDING_ID. Missing: ${missing.join(', ')}. Start managed account runtimes with their account-specific env file; the operator-console bootstrap identity is not a bot runtime.`
  );
}

export function resolveRuntimeAdminTokenForStartup(env: NodeJS.ProcessEnv): string {
  const directToken = env.BOT_INTERNAL_ADMIN_TOKEN?.trim() ?? '';
  if (directToken) {
    return directToken;
  }
  const filePath = env.BOT_INTERNAL_ADMIN_TOKEN_FILE?.trim() ?? '';
  if (!filePath) {
    return '';
  }
  return readConfiguredTokenFile(filePath);
}

function readOptionalSecretFile(filePath: string): string {
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    return '';
  }
  try {
    return readFileSync(trimmedPath, 'utf8').trim();
  } catch {
    return '';
  }
}

function readConfiguredTokenFile(filePath: string): string {
  const trimmedPath = filePath.trim();
  if (!trimmedPath) {
    return '';
  }
  let value: string;
  try {
    value = readFileSync(trimmedPath, 'utf8').trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`BOT_INTERNAL_ADMIN_TOKEN_FILE is configured but cannot be read at ${trimmedPath}: ${detail}`);
  }
  if (!value) {
    throw new Error(`BOT_INTERNAL_ADMIN_TOKEN_FILE is configured but empty at ${trimmedPath}.`);
  }
  return value;
}

function whatsappSessionLocalAuthPath(whatsAppSessionId: string): string {
  return `/app/data/wwebjs_auth/sessions/${safeFileComponent(whatsAppSessionId)}`;
}

/** Where Baileys kept the session's community mutation ledger (see WA_BAILEYS_AUTH_PATH). */
function whatsappSessionBaileysAuthPath(whatsAppSessionId: string): string {
  return `/app/data/baileys_auth/sessions/${safeFileComponent(whatsAppSessionId)}`;
}

function safeFileComponent(value: unknown): string {
  const safe = String(value || 'operator-console')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || 'operator-console';
}

function selectBootstrapEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of APP_CONFIG_ENV_BOOTSTRAP_KEYS) {
    const value = env[key];
    if (value !== undefined) {
      selected[key] = value;
    }
  }
  return selected;
}

export function resetConfigForTests(): void {
  cachedConfig = undefined;
}
