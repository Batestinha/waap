import { withSecretEncryptionKeyFromFile } from './instanceSecret';
import { chatArchiveWebConfigFromAppConfig } from '../chatArchive/chatArchiveWebConfig';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync
} from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { z } from 'zod';
import { WABS_OFFICIAL_REGISTRY_URL } from '../pluginRuntime/manager/wabsOfficialRegistry';
import { loadRuntimeEnv } from './env';
import { DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID, isPrimaryEligibleTransportProviderId } from '../transport/providerRegistry';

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

const optionalUrlString = z
  .string()
  .optional()
  .default('')
  .refine((value) => value === '' || z.string().url().safeParse(value).success, 'Invalid url');

const optionalUrlStringWithDefault = (defaultValue: string) => z
  .string()
  .optional()
  .default(defaultValue)
  .refine((value) => value === '' || z.string().url().safeParse(value).success, 'Invalid url');

const commaSeparatedList = z
  .preprocess((value) => {
    if (Array.isArray(value)) {
      return value;
    }
    return String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  }, z.array(z.string()));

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

const providerIdString = (defaultValue: string) => z
  .preprocess((value) => {
    if (value === undefined || value === null || value === '') {
      return defaultValue;
    }
    return value;
  }, z.string().trim().min(1).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/, 'Invalid provider id'))
  .refine(isPrimaryEligibleTransportProviderId, 'Provider is not primary-eligible');

const optionalPort = z.preprocess((value) => (
  value === undefined || value === '' ? undefined : value
), z.coerce.number().int().min(1).max(65_535).optional());

const optionalGroupId = z.preprocess((value) => (
  value === undefined || value === '' ? undefined : value
), z.coerce.number().int().min(1).max(2_147_483_647).optional());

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
  WA_PRIMARY_TRANSPORT_PROVIDER: providerIdString(DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID),
  WA_WHATSMEOW_DAEMON_URL: z.string().url().default('http://127.0.0.1:32145'),
  WA_WHATSMEOW_DAEMON_COMMAND: z.string().min(1).default('/usr/local/bin/wabp-whatsmeow-daemon'),
  WA_WHATSMEOW_STORE_DSN: z.string().optional().default(''),
  WA_WHATSMEOW_RESET_AUTH_ON_START: booleanValue(false),
  WA_BAILEYS_AUTH_PATH: z.string().optional().default(''),
  WA_WEB_FEATURE_IDLE_TIMEOUT_MS: z.coerce.number().int().min(0).max(3600000).default(300000),
  WA_WEB_FEATURE_START_TIMEOUT_MS: z.coerce.number().int().min(10000).max(600000).default(120000),
  WA_TRANSPORT_RAW_ERROR_LOG: z.enum(['off', 'redacted', 'raw']).default('off'),
  WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: z.coerce.number().int().positive().max(262144).default(20000),
  WA_REMOTE_AUTH_STORE_MODULE: z.string().optional().default(''),
  WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: z.coerce.number().int().positive().default(300000),
  WA_BAILEYS_PASSKEY_SIGNER_MODULE: z.string().optional().default(''),
  PUPPETEER_EXECUTABLE_PATH: z.string().optional(),
  PUPPETEER_ARGS: optionalCommaSeparatedList,
  APP_HOST: z.string().min(1).default('0.0.0.0'),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  ACCOUNT_RUNTIME_HOST_PORT: optionalPort,
  APP_BASE_URL: z.string().url().default('http://localhost:3000'),
  PIWIGO_GALLERY_DEFAULT_BASE_URL: optionalUrlString,
  TOPOMARE_OIDC_ISSUER: optionalUrlString,
  TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: z.string().optional().default(''),
  TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: z.string().optional().default(''),
  TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE: z.string().optional(),
  TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID: z.string().optional(),
  TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE: z.string().optional(),
  TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID: z.string().optional(),
  TOPOMARE_CHATARCHIVE_MODE: z.enum(['off', 'active']).default('off'),
  TOPOMARE_CHATARCHIVE_PUBLIC_URL: optionalUrlString,
  /** WABP's own member archive site (standalone): its public origin; members sign in with links from the bot. */
  WABP_ARCHIVE_PUBLIC_URL: optionalUrlString,
  TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID: z.string().default(''),
  TOPOMARE_CHATARCHIVE_SCOPE_IDS: commaSeparatedList,
  TOPOMARE_WABP_PROVIDER_NAMESPACE: z.string().optional().default(''),
  TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: z.string().optional().default(''),
  PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: z.string().optional().default(''),
  EVENT_CALENDAR_PUBLICATION_MODE: z.enum(['legacy', 'dual', 'workspace']).default('legacy'),
  WORKSPACE_CONNECTOR_BASE_URL: optionalUrlString,
  WORKSPACE_CONNECTOR_OIDC_ISSUER: optionalUrlString,
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_INSTALLATION_ID: z.string().optional().default(''),
  WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED: booleanValue(false),
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: optionalGroupId,
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: z.coerce.number().int().min(1).max(1_000).default(5),
  TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(10_000).default(60),
  TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
  TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: z.coerce.number().int().min(500).max(3_000).default(2_500),
  BOT_INTERNAL_ADMIN_TOKEN: z.string().optional().default(''),
  BOT_INTERNAL_ADMIN_TOKEN_FILE: z.string().optional().default(''),
  SECRET_ENCRYPTION_KEY: z.string().min(16),
  MEDIA_STORAGE_DIR: z.string().min(1).default('/app/data/media-storage'),
  PLUGIN_INSTALL_DIR: z.string().min(1).default('/app/data/plugin-installations'),
  PLUGIN_DATABASE_DIR: z.string().min(1).default('/app/data/plugin-databases'),
  PLUGIN_OFFICIAL_REGISTRY_URL: optionalUrlStringWithDefault(WABS_OFFICIAL_REGISTRY_URL),
  PLUGIN_DISABLE_OFFICIAL_REGISTRY: booleanValue(false),
  PLUGIN_REGISTRY_INDEX_PATHS: commaSeparatedList,
  PLUGIN_ALLOW_SIDELOAD: booleanValue(false),
  PLUGIN_ALLOW_LOCAL_DEV: booleanValue(false),
  PLUGIN_ALLOW_UNVERIFIED_LOAD: booleanValue(false),
  PLUGIN_MAX_PACKAGE_BYTES: z.coerce.number().int().positive().default(52428800),
  CHAT_ARCHIVE_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info')
});

export type AppConfig = Omit<
  z.infer<typeof appConfigSchema>,
  | 'TOPOMARE_CHATARCHIVE_MODE'
  | 'TOPOMARE_CHATARCHIVE_PUBLIC_URL'
  | 'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID'
  | 'TOPOMARE_CHATARCHIVE_SCOPE_IDS'
  | 'WHATSAPP_SESSION_ID'
  | 'RUNTIME_BINDING_ID'
  | 'WA_BAILEYS_AUTH_PATH'
  | 'WA_BAILEYS_PASSKEY_SIGNER_MODULE'
  | 'WORKSPACE_CONNECTOR_BASE_URL'
  | 'WORKSPACE_CONNECTOR_OIDC_ISSUER'
  | 'WORKSPACE_CONNECTOR_OIDC_AUDIENCE'
  | 'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID'
  | 'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE'
  | 'WORKSPACE_CONNECTOR_INSTALLATION_ID'
  | 'EVENT_CALENDAR_PUBLICATION_MODE'
  | 'WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED'
> & {
  TOPOMARE_CHATARCHIVE_MODE?: 'off' | 'active' | undefined;
  TOPOMARE_CHATARCHIVE_PUBLIC_URL?: string | undefined;
  TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID?: string | undefined;
  TOPOMARE_CHATARCHIVE_SCOPE_IDS?: string[] | undefined;
  WHATSAPP_SESSION_ID: string;
  RUNTIME_BINDING_ID: string;
  WA_BAILEYS_AUTH_PATH?: string | undefined;
  WA_BAILEYS_PASSKEY_SIGNER_MODULE?: string | undefined;
  topomareWabpGalleryServiceOidcClientSecret: string;
  piwigoCalendarPublicationSecret: string;
  WORKSPACE_CONNECTOR_BASE_URL?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_ISSUER?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID?: string | undefined;
  WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE?: string | undefined;
  WORKSPACE_CONNECTOR_INSTALLATION_ID?: string | undefined;
  EVENT_CALENDAR_PUBLICATION_MODE?: 'legacy' | 'dual' | 'workspace' | undefined;
  WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED?: boolean | undefined;
  workspaceConnectorOidcClientSecret?: string | undefined;
  topomareMfaWhatsappBearerToken: string;
  topomareMfaWhatsappFingerprintKey: string;
  topomareMfaWhatsappSecretOwnerUid?: number | undefined;
};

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
  'WA_BAILEYS_PASSKEY_SIGNER_MODULE',
  'APP_HOST',
  'APP_PORT',
  'ACCOUNT_RUNTIME_HOST_PORT',
  'APP_BASE_URL',
  'PIWIGO_GALLERY_DEFAULT_BASE_URL',
  'TOPOMARE_OIDC_ISSUER',
  'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID',
  'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE',
  'TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE',
  'TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID',
  'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE',
  'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID',
  'TOPOMARE_CHATARCHIVE_MODE',
  'TOPOMARE_CHATARCHIVE_PUBLIC_URL',
  'WABP_ARCHIVE_PUBLIC_URL',
  'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID',
  'TOPOMARE_CHATARCHIVE_SCOPE_IDS',
  'TOPOMARE_WABP_PROVIDER_NAMESPACE',
  'TOPOMARE_PIWIGO_PROVIDER_NAMESPACE',
  'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE',
  'EVENT_CALENDAR_PUBLICATION_MODE',
  'WORKSPACE_CONNECTOR_BASE_URL',
  'WORKSPACE_CONNECTOR_OIDC_ISSUER',
  'WORKSPACE_CONNECTOR_OIDC_AUDIENCE',
  'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID',
  'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE',
  'WORKSPACE_CONNECTOR_INSTALLATION_ID',
  'WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED',
  'TOPOMARE_MFA_WHATSAPP_CONFIG_GID',
  'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE',
  'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE',
  'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE',
  'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS',
  'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS',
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
  return parseAppConfigInput(selectBootstrapEnv(withSecretEncryptionKeyFromFile(env)));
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
  const topomareWabpGalleryServiceOidcClientSecret = readStrictDeploymentSecretFile(
    parsed.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE,
    'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE'
  );
  const piwigoCalendarPublicationSecret = readStrictDeploymentSecretFile(
    parsed.PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE,
    'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE'
  );
  const workspaceConnectorOidcClientSecret = readStrictDeploymentSecretFile(
    parsed.WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE,
    'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE'
  );
  assertWorkspaceConnectorDeploymentConfig(parsed, workspaceConnectorOidcClientSecret);
  if (
    (
      parsed.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE
      || parsed.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE
      || parsed.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE
    )
    && parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID === undefined
  ) {
    throw new Error(
      'TOPOMARE_MFA_WHATSAPP_CONFIG_GID is required with the receiver files.'
    );
  }
  const topomareMfaWhatsappSecretOwnerUid = topomareMfaWhatsappExpectedSecretOwnerUid(
    input,
    parsed
  );
  const topomareMfaWhatsappBearerToken = readStrictDeploymentSecretFile(
    parsed.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE,
    'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE',
    parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID,
    topomareMfaWhatsappSecretOwnerUid
  );
  if (
    topomareMfaWhatsappBearerToken !== ''
    && !/^[\x21-\x7e]{16,4096}$/u.test(topomareMfaWhatsappBearerToken)
  ) {
    throw new Error('TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE contains invalid bearer-token bytes.');
  }
  const topomareMfaWhatsappFingerprintKey = readStrictDeploymentSecretFile(
    parsed.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE,
    'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE',
    parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID,
    topomareMfaWhatsappSecretOwnerUid
  );
  if (
    topomareMfaWhatsappFingerprintKey !== ''
    && !/^[A-Za-z0-9_-]{43,128}$/u.test(topomareMfaWhatsappFingerprintKey)
  ) {
    throw new Error('TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE contains invalid fingerprint-key bytes.');
  }
  const botInternalAdminToken = parsed.BOT_INTERNAL_ADMIN_TOKEN.trim()
    || readOptionalSecretFile(parsed.BOT_INTERNAL_ADMIN_TOKEN_FILE);
  return {
    ...parsed,
    topomareWabpGalleryServiceOidcClientSecret,
    piwigoCalendarPublicationSecret,
    workspaceConnectorOidcClientSecret,
    topomareMfaWhatsappBearerToken,
    topomareMfaWhatsappFingerprintKey,
    ...(topomareMfaWhatsappSecretOwnerUid === undefined
      ? {}
      : { topomareMfaWhatsappSecretOwnerUid }),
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

function readStrictDeploymentSecretFile(
  filePath: string,
  variableName: string,
  expectedGroupId?: number | undefined,
  expectedOwnerId?: number | undefined
): string {
  if (filePath === '') {
    return '';
  }
  if (filePath.trim() !== filePath || !isAbsolute(filePath) || normalize(filePath) !== filePath) {
    throw new Error(`${variableName} must be an exact absolute path.`);
  }

  let descriptor: number | undefined;
  try {
    const pathStat = lstatSync(filePath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
      throw new Error('not a regular file');
    }
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    const permissions = before.mode & 0o777;
    const receiverGroupReadable = expectedGroupId !== undefined;
    if (
      !before.isFile()
      || before.nlink !== 1
      || before.dev !== pathStat.dev
      || before.ino !== pathStat.ino
      || (receiverGroupReadable
        ? permissions !== 0o440
          || before.gid !== expectedGroupId
          || (expectedOwnerId !== undefined && before.uid !== expectedOwnerId)
        : ![0o400, 0o440, 0o600, 0o640].includes(permissions))
      || (before.mode & 0o7000) !== 0
      || before.size < 16
      || before.size > 8_193
    ) {
      throw new Error('unsafe secret file metadata');
    }

    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
      || bytes.byteLength !== before.size
    ) {
      throw new Error('secret file changed while being read');
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = decoded.endsWith('\n') ? decoded.slice(0, -1) : decoded;
    if (
      value.trim() !== value
      || value.length < 16
      || value.length > 8_192
      || /[\r\n\0]/u.test(value)
    ) {
      throw new Error('invalid secret bytes');
    }
    return value;
  } catch {
    throw new Error(`${variableName} is configured but its secret file is unavailable or unsafe.`);
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}

function topomareMfaWhatsappExpectedSecretOwnerUid(
  input: Record<string, unknown>,
  parsed: z.infer<typeof appConfigSchema>
): number | undefined {
  if (
    parsed.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE === ''
    && parsed.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE === ''
    && parsed.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE === ''
  ) {
    return undefined;
  }
  const releaseMode = String(
    input.WABP_RELEASE_MODE ?? process.env.WABP_RELEASE_MODE ?? ''
  ).trim();
  if (!['', 'local-rehearsal', 'production'].includes(releaseMode)) {
    throw new Error('WABP_RELEASE_MODE is invalid for Topomare MFA WhatsApp secret ownership.');
  }
  if (releaseMode === 'production' || (releaseMode === '' && parsed.NODE_ENV === 'production')) {
    return 0;
  }
  if (releaseMode === 'local-rehearsal') {
    return readStrictReceiverReceiptOwner(
      parsed.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE,
      parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID
    );
  }
  return process.getuid?.();
}

function readStrictReceiverReceiptOwner(
  filePath: string,
  expectedGroupId: number | undefined
): number {
  if (
    expectedGroupId === undefined
    || filePath.trim() !== filePath
    || !isAbsolute(filePath)
    || normalize(filePath) !== filePath
  ) {
    throw new Error('TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE has invalid ownership metadata.');
  }
  let descriptor: number | undefined;
  try {
    const pathStat = lstatSync(filePath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) throw new Error('not a regular file');
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || opened.dev !== pathStat.dev
      || opened.ino !== pathStat.ino
      || (opened.mode & 0o777) !== 0o440
      || (opened.mode & 0o7000) !== 0
      || opened.gid !== expectedGroupId
      || opened.size < 1
      || opened.size > 64_000
    ) {
      throw new Error('unsafe receipt metadata');
    }
    return opened.uid;
  } catch {
    throw new Error('TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE ownership is unavailable or unsafe.');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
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
