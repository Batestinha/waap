import { CHAT_ARCHIVE_NOTICE_TEMPLATE_UI } from '../../chatArchive/chatArchiveNoticeTemplate';
import { DEFAULT_WABS_INDEX_URL } from '../../pluginRuntime/manager/wabsIndex';
import { defineControl } from './define';
import { DEPLOYMENT_BOOTSTRAP_ENV } from '../../integrations/deploymentControls';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from './types';
import {
  DEFAULT_READ_RECEIPT_POLICY,
  GROUP_CONTROL_GOVERNOR_SETTING_KEY,
  NATIVE_CONTROL_POLICY_SETTING_KEY,
  PRIVATE_MESSAGE_SAFETY_SETTING_KEY,
  READ_RECEIPT_POLICY_SETTING_KEY
} from '../../config/configModel';
import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY, GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS } from '../../transport/groupControlGovernor';
import { DEFAULT_TRAFFIC_LIMITS, TRAFFIC_LIMITS_SETTING_KEY, type TrafficLimitPolicy } from '../../transport/trafficLimits';
import { TRAFFIC_LIMIT_CEILING, trafficLimitFloor } from '../../transport/trafficLimitBounds';
import { TRAFFIC_LIMIT_CONTROL_PREFIX } from '../trafficPolicy';
import { DEFAULT_NATIVE_CONTROL_POLICY } from '../../whatsappControls/nativeControlPolicy';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS,
  type PrivateMessageSafetyPolicy
} from '../../transport/privateMessageSafety';

const enumOptions = (values: readonly string[]) => values.map((value) => ({
  value,
  label: value.split(/[-_]/).map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join(' ')
}));

const common = {
  visibility: 'host' as const,
  configurable: true,
  dangerous: false,
  sensitivity: { sensitive: false, redact: 'none' as const },
  relatedCommandIds: [] as string[],
  relatedActionIds: [] as string[]
};

function bootstrap(input: {
  key: string;
  label?: string | undefined;
  description: string;
  order: number;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  sensitive?: boolean | undefined;
}): ControlDescriptor {
  return defineControl({
    ...common,
    id: `bootstrap.${input.key}`,
    label: input.label ?? input.key,
    description: input.description,
    plane: 'compose-bootstrap',
    domain: 'bootstrap',
    section: bootstrapSection(input.key),
    order: input.order,
    storage: { kind: 'compose-env', key: input.key },
    schema: input.schema,
    ui: { affectedService: bootstrapAffectedService(input.key), ...input.ui },
    defaultValue: input.defaultValue,
    restartRequirement: 'PLATFORM_RESTART',
    sensitivity: input.sensitive ? { sensitive: true, redact: 'configured-state' } : common.sensitivity,
    auditAction: 'operator_console.bootstrap.update'
  });
}

function runtimeBindingConfigControl(input: {
  key: string;
  label?: string | undefined;
  description: string;
  order: number;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  sensitive?: boolean | undefined;
  domain?: string | undefined;
  section?: string | undefined;
}): ControlDescriptor {
  return defineControl({
    ...common,
    id: `runtimeBinding.${input.key}`,
    label: input.label ?? input.key,
    description: input.description,
    plane: 'db-runtime-binding-config',
    domain: input.domain ?? 'whatsapp-accounts-providers',
    section: input.section ?? 'WhatsApp Sessions',
    order: input.order,
    storage: { kind: 'runtime-binding-config', key: input.key },
    schema: input.schema,
    ui: { affectedService: 'bot', ...input.ui },
    defaultValue: input.defaultValue,
    restartRequirement: 'NO_RESTART',
    sensitivity: input.sensitive ? { sensitive: true, redact: 'configured-state' } : common.sensitivity,
    auditAction: 'operator_console.bot_instance_config.update'
  });
}

function runtimeSetting(input: {
  id: string;
  key: string;
  path: string;
  domain: string;
  section: string;
  label: string;
  description: string;
  order: number;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  dangerous?: boolean | undefined;
  confirmationMessage?: string | undefined;
}): ControlDescriptor {
  return defineControl({
    ...common,
    id: input.id,
    label: input.label,
    description: input.description,
    plane: 'db-runtime-setting',
    domain: input.domain,
    section: input.section,
    order: input.order,
    storage: { kind: 'runtime-setting', key: input.key, path: input.path },
    schema: input.schema,
    ui: input.ui,
    defaultValue: input.defaultValue,
    restartRequirement: 'NO_RESTART',
    dangerous: input.dangerous ?? false,
    confirmation: input.dangerous ? {
      required: true,
      message: input.confirmationMessage ?? 'This changes live runtime policy for this account.'
    } : undefined,
    auditAction: 'operator_console.runtime_setting.update'
  });
}

function botSetting(input: {
  key: string;
  label?: string | undefined;
  description: string;
  order: number;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  sensitive?: boolean | undefined;
  domain?: string | undefined;
  section?: string | undefined;
}): ControlDescriptor {
  return defineControl({
    ...common,
    id: `botSetting.${input.key}`,
    label: input.label ?? input.key,
    description: input.description,
    plane: 'db-bot-setting',
    domain: input.domain ?? 'integrations',
    section: input.section ?? 'Global Settings',
    order: input.order,
    storage: { kind: 'bot-setting', key: input.key },
    schema: input.schema,
    ui: input.ui,
    defaultValue: input.defaultValue,
    restartRequirement: 'NO_RESTART',
    sensitivity: input.sensitive ? { sensitive: true, redact: 'configured-state' } : common.sensitivity,
    auditAction: 'operator_console.bot_setting.update'
  });
}

function internalAppConfig(key: string, reason: string, order: number): ControlDescriptor {
  return defineControl({
    id: `internal.${key}`,
    label: key,
    description: reason,
    plane: 'internal',
    domain: 'internal',
    section: 'Internal Runtime',
    order,
    visibility: 'internal',
    configurable: false,
    storage: { kind: 'internal', reason },
    schema: { type: 'string' },
    ui: { widget: 'text' },
    restartRequirement: 'PLATFORM_RESTART',
    dangerous: false,
    sensitivity: /TOKEN|SECRET|KEY|DATABASE_URL|REDIS_URL/i.test(key)
      ? { sensitive: true, redact: 'configured-state' }
      : { sensitive: false, redact: 'none' },
    auditExemptReason: 'Internal classification only; not user-editable.',
    relatedCommandIds: [],
    relatedActionIds: [],
    internalReason: reason
  });
}

function internalBootstrapEnv(input: {
  key: string;
  reason: string;
  order: number;
  schema?: ControlSchemaMetadata | undefined;
  defaultValue?: unknown;
}): ControlDescriptor {
  return defineControl({
    id: `internal.${input.key}`,
    label: input.key,
    description: input.reason,
    plane: 'compose-bootstrap',
    domain: 'bootstrap',
    section: 'Internal Bootstrap',
    order: input.order,
    visibility: 'internal',
    configurable: false,
    storage: { kind: 'compose-env', key: input.key },
    schema: input.schema ?? { type: 'string' },
    ui: { widget: input.schema?.unit === 'port' ? 'port' : 'text' },
    defaultValue: input.defaultValue,
    restartRequirement: 'PLATFORM_RESTART',
    dangerous: false,
    sensitivity: /TOKEN|SECRET|KEY|DATABASE_URL|REDIS_URL/i.test(input.key)
      ? { sensitive: true, redact: 'configured-state' }
      : { sensitive: false, redact: 'none' },
    auditExemptReason: 'Internal classification only; lifecycle screens own this setting.',
    relatedCommandIds: [],
    relatedActionIds: [],
    internalReason: input.reason
  });
}

function internalRuntimeBindingConfig(input: {
  key: string;
  reason: string;
  order: number;
  schema?: ControlSchemaMetadata | undefined;
  defaultValue?: unknown;
}): ControlDescriptor {
  return defineControl({
    id: `internal.${input.key}`,
    label: input.key,
    description: input.reason,
    plane: 'db-runtime-binding-config',
    domain: 'internal',
    section: 'Internal Account Runtime',
    order: input.order,
    visibility: 'internal',
    configurable: false,
    storage: { kind: 'runtime-binding-config', key: input.key },
    schema: input.schema ?? { type: 'string' },
    ui: { widget: input.schema?.type === 'number' ? 'number' : 'text' },
    defaultValue: input.defaultValue,
    restartRequirement: 'RUNTIME_RESTART',
    dangerous: false,
    sensitivity: /TOKEN|SECRET|KEY/i.test(input.key)
      ? { sensitive: true, redact: 'configured-state' }
      : { sensitive: false, redact: 'none' },
    auditExemptReason: 'Internal classification only; the reviewed account-release workflow owns this setting.',
    relatedCommandIds: [],
    relatedActionIds: [],
    internalReason: input.reason
  });
}

export const BOOTSTRAP_ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_URL',
  'COMPOSE_INFRA_MODE',
  'BOT_INTERNAL_ADMIN_TOKEN',
  'BOT_INTERNAL_ADMIN_TOKEN_FILE',
  'PIWIGO_WABP_NETWORK',
  'WABP_BOT_NETWORK_ALIAS',
  'WABP_POSTGRES_NETWORK_ALIAS',
  'WABP_REDIS_NETWORK_ALIAS',
  'PIWIGO_WABP_CONFIG_DIR',
  'PIWIGO_WABP_CONFIG_GID',
  'SECRET_ENCRYPTION_KEY',
  'OPERATOR_CONSOLE_HOST',
  'OPERATOR_CONSOLE_PORT',
  'TOPOMARE_OPERATOR_CONSOLE_ORIGIN',
  'TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID',
  'TOPOMARE_OPERATOR_CONSOLE_SESSION_URL',
  'TOPOMARE_OPERATOR_CONSOLE_SESSION_TIMEOUT_MS',
  'TOPOMARE_OPERATOR_CONSOLE_AUTH_BROKER_TIMEOUT_MS',
  'OPERATOR_CONSOLE_ALLOW_BROAD_BIND',
  'LOG_LEVEL'
] as const;

export const RUNTIME_BINDING_CONFIG_CONTROL_KEYS = [
  'WA_AUTH_STRATEGY',
  'WA_LOCAL_AUTH_PATH',
  'WA_LINK_METHOD',
  'WA_PAIRING_PHONE_NUMBER',
  'WA_PAIRING_CODE_SHOW_NOTIFICATION',
  'WA_PAIRING_CODE_INTERVAL_MS',
  'WA_WHATSMEOW_DAEMON_URL',
  'WA_WHATSMEOW_DAEMON_COMMAND',
  'WA_WHATSMEOW_STORE_DSN',
  'WA_WEB_FEATURE_IDLE_TIMEOUT_MS',
  'WA_WEB_FEATURE_START_TIMEOUT_MS',
  'WA_REMOTE_AUTH_STORE_MODULE',
  'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_ARGS',
  'MEDIA_STORAGE_DIR',
  'PLUGIN_INSTALL_DIR',
  'PLUGIN_DATABASE_DIR',
  'WABS_INDEX_URL',
  'WABS_DISABLED',
  'PLUGIN_SOURCE_INDEX_PATHS',
  'PLUGIN_ALLOW_LOCAL_DEV',
  'PLUGIN_MAX_PACKAGE_BYTES',
  'START_ON_OPERATOR_CONSOLE_BOOT'
] as const;

export const CHAT_ARCHIVE_CONTROL_PATHS = [
  'noticeTemplate',
  'archiveAllManagedGroups',
  'archivePrivateChats',
  'communityMemberAccess',
  'scopeIds',
  'retentionDays'
] as const;

export const GROUP_CONTROL_GOVERNOR_CONTROL_PATHS = [
  'mutationSpacingMs',
  'readSpacingMs',
  'spacingJitterMs',
  'baseCooldownMs',
  'maxCooldownMs',
  'cooldownJitterMs',
  'strikeResetAfterMs',
  'maxEligibilityWaitMs'
] as const;

export const READ_RECEIPT_POLICY_CONTROL_PATHS = [
  'groups',
  'privateChats'
] as const;

const baseControls: ControlDescriptor[] = [
  bootstrap({ key: 'NODE_ENV', description: 'Node runtime mode used during container bootstrap.', order: 10, schema: { type: 'enum', enum: enumOptions(['development', 'test', 'production']) }, ui: { widget: 'segmented' }, defaultValue: 'development' }),
  bootstrap({ key: 'DATABASE_URL', label: 'POSTGRES_URL', description: 'Postgres connection URL required before the DB config model can load.', order: 20, schema: { type: 'secret', format: 'url', required: true }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'REDIS_URL', description: 'Redis connection URL for queues, plugin ephemeral state, and account group-control cooldowns.', order: 30, schema: { type: 'secret', format: 'url', required: true }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'COMPOSE_INFRA_MODE', label: 'Compose infrastructure mode', description: 'Use local Compose Postgres/Redis services, or external DATABASE_URL and REDIS_URL services.', order: 40, schema: { type: 'enum', enum: enumOptions(['local', 'external']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  internalBootstrapEnv({ key: 'BOT_INTERNAL_ADMIN_TOKEN', reason: 'Internal runtime bridge token. In local Piwigo deployments it is read from BOT_INTERNAL_ADMIN_TOKEN_FILE.', order: 80 }),
  internalBootstrapEnv({ key: 'BOT_INTERNAL_ADMIN_TOKEN_FILE', reason: 'Internal runtime bridge token file shared with Piwigo.', order: 81 }),
  internalBootstrapEnv({ key: 'PIWIGO_WABP_NETWORK', reason: 'External Docker network shared with the Piwigo stack.', order: 82 }),
  internalBootstrapEnv({ key: 'WABP_BOT_NETWORK_ALIAS', reason: 'Docker network alias used by Piwigo to reach this bot runtime.', order: 83 }),
  internalBootstrapEnv({ key: 'WABP_POSTGRES_NETWORK_ALIAS', reason: 'Docker network alias for this project used by managed runtime containers to reach this project Postgres.', order: 84 }),
  internalBootstrapEnv({ key: 'WABP_REDIS_NETWORK_ALIAS', reason: 'Docker network alias for this project used by managed runtime containers to reach this project Redis.', order: 85 }),
  internalBootstrapEnv({ key: 'PIWIGO_WABP_CONFIG_DIR', reason: 'Host directory containing the Piwigo-generated WABP config and shared secret files.', order: 86 }),
  internalBootstrapEnv({ key: 'PIWIGO_WABP_CONFIG_GID', reason: 'Numeric group ID allowed to read the group-restricted Piwigo integration secrets.', order: 87, schema: { type: 'number', min: 1 } }),
  internalBootstrapEnv({ key: 'SECRET_ENCRYPTION_KEY', reason: 'Deployment-owned key used for local credential encryption. Preserve it across releases.', order: 100, schema: { type: 'secret', min: 16 } }),
  bootstrap({ key: 'OPERATOR_CONSOLE_HOST', description: 'Bind address inside the operator-console container.', order: 140, schema: { type: 'string' }, ui: { widget: 'text' }, defaultValue: '0.0.0.0' }),
  bootstrap({ key: 'OPERATOR_CONSOLE_PORT', description: 'Operator console container port and host-published localhost port.', order: 150, schema: { type: 'number', unit: 'port', min: 1, max: 65535 }, ui: { widget: 'port' }, defaultValue: 3100 }),
  internalBootstrapEnv({ key: 'TOPOMARE_OPERATOR_CONSOLE_ORIGIN', reason: 'Exact canonical origin pinned by the central Topomare authorization contract.', order: 160 }),
  internalBootstrapEnv({ key: 'TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID', reason: 'Sole Topomare owner UUID pinned by the central authorization contract.', order: 180 }),
  internalBootstrapEnv({ key: 'TOPOMARE_OPERATOR_CONSOLE_SESSION_URL', reason: 'Central no-store operator-console session projection endpoint.', order: 190 }),
  internalBootstrapEnv({ key: 'TOPOMARE_OPERATOR_CONSOLE_SESSION_TIMEOUT_MS', reason: 'Central session projection fail-closed timeout.', order: 200, schema: { type: 'number', unit: 'milliseconds', min: 1, max: 600000 } }),
  internalBootstrapEnv({ key: 'TOPOMARE_OPERATOR_CONSOLE_AUTH_BROKER_TIMEOUT_MS', reason: 'Central browser-auth broker fail-closed timeout.', order: 210, schema: { type: 'number', unit: 'milliseconds', min: 1, max: 600000 } }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_BASE_URL', reason: 'Canonical Workspace connector API base URL pinned by deployment.', order: 211, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_OIDC_ISSUER', reason: 'OIDC issuer for the Workspace service identity for this deployment.', order: 212, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_OIDC_AUDIENCE', reason: 'Exact audience of Workspace connector service tokens.', order: 213 }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID', reason: 'Deployment OIDC client ID for the Workspace connector.', order: 214 }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE', reason: 'Absolute file containing the Workspace connector OIDC client secret.', order: 215, schema: { type: 'string', format: 'path' } }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_INSTALLATION_ID', reason: 'Stable installation id bound to this WABP deployment.', order: 216 }),
  internalBootstrapEnv({ key: 'EVENT_CALENDAR_PUBLICATION_MODE', reason: 'Deployment-attested calendar authority mode; active Calendar-to-Workspace releases use workspace-only publication.', order: 217, schema: { type: 'enum', enum: enumOptions(['legacy', 'dual', 'workspace']) }, defaultValue: 'legacy' }),
  internalBootstrapEnv({ key: 'WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED', reason: 'Deployment-owned generic Workspace delivery polling switch; calendar-only releases keep it disabled.', order: 218, schema: { type: 'boolean' }, defaultValue: false }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ALLOW_BROAD_BIND', description: 'Permit 0.0.0.0 container binding. Host published port should still remain private.', order: 220, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  bootstrap({ key: 'LOG_LEVEL', description: 'Platform log level.', order: 270, schema: { type: 'enum', enum: enumOptions(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']) }, ui: { widget: 'select' }, defaultValue: 'info' }),

  runtimeBindingConfigControl({ key: 'WA_AUTH_STRATEGY', description: 'whatsapp-web.js auth persistence strategy, for Web-only operations. Whatsmeow device state uses its SQL store.', order: 20, schema: { type: 'enum', enum: enumOptions(['local', 'remote']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  runtimeBindingConfigControl({ key: 'WA_LOCAL_AUTH_PATH', description: 'whatsapp-web.js LocalAuth path inside the bot container volume. Blank uses the session-owned path; whatsmeow device state is not stored here.', order: 30, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '' }),
  runtimeBindingConfigControl({ key: 'WA_LINK_METHOD', description: 'Link the WhatsApp session by pairing code or QR.', order: 40, schema: { type: 'enum', enum: enumOptions(['pairing_code', 'qr']) }, ui: { widget: 'segmented' }, defaultValue: 'pairing_code' }),
  runtimeBindingConfigControl({ key: 'WA_PAIRING_PHONE_NUMBER', description: 'WhatsApp number used when requesting a pairing code.', order: 50, schema: { type: 'string', format: 'phone' }, ui: { widget: 'text' } }),
  runtimeBindingConfigControl({ key: 'WA_PAIRING_CODE_SHOW_NOTIFICATION', description: 'Show pairing code notification through the runtime.', order: 60, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeBindingConfigControl({ key: 'WA_PAIRING_CODE_INTERVAL_MS', description: 'Pairing code refresh interval.', order: 70, schema: { type: 'number', unit: 'milliseconds', min: 1000, max: 3600000 }, ui: { widget: 'duration' }, defaultValue: 180000 }),
  // No provider choice: each bot runs on its one WhatsApp connection (whatsmeow). The console writes the key itself.
  internalRuntimeBindingConfig({ key: 'WA_PRIMARY_TRANSPORT_PROVIDER', reason: 'Compatibility key only. Every bot runs on its one WhatsApp connection; the console writes whatsmeow here.', order: 75, defaultValue: 'whatsmeow' }),
  runtimeBindingConfigControl({ key: 'WA_WHATSMEOW_DAEMON_URL', label: 'Whatsmeow daemon URL', description: 'Local HTTP endpoint used by the TypeScript transport adapter to reach the Go daemon.', order: 76, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'http://127.0.0.1:32145' }),
  runtimeBindingConfigControl({ key: 'WA_WHATSMEOW_DAEMON_COMMAND', label: 'Whatsmeow daemon command', description: 'Executable used to launch the local Go WhatsApp transport daemon.', order: 77, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/usr/local/bin/wabp-whatsmeow-daemon' }),
  runtimeBindingConfigControl({ key: 'WA_WHATSMEOW_STORE_DSN', label: 'Whatsmeow store DSN', description: 'Optional SQL store DSN for whatsmeow state. Blank uses DATABASE_URL with the dedicated whatsmeow schema.', order: 78, schema: { type: 'secret', format: 'url' }, ui: { widget: 'secret' }, sensitive: true }),
  internalRuntimeBindingConfig({ key: 'WA_BAILEYS_AUTH_PATH', reason: 'Compatibility key only. The console offers no connection that uses it.', order: 78.5, schema: { type: 'string', format: 'path' }, defaultValue: '' }),
  runtimeBindingConfigControl({ key: 'WA_WEB_FEATURE_IDLE_TIMEOUT_MS', label: 'Web feature idle timeout', description: 'How long a lazily-started whatsapp-web.js client stays running after its last Web-only operation. Set 0 to keep it warm until bot shutdown.', order: 79, schema: { type: 'number', unit: 'milliseconds', min: 0, max: 3600000 }, ui: { widget: 'duration' }, defaultValue: 300000 }),
  runtimeBindingConfigControl({ key: 'WA_WEB_FEATURE_START_TIMEOUT_MS', label: 'Web feature start timeout', description: 'Maximum time allowed for the on-demand whatsapp-web.js client to start before it and its browser are cleaned up for a later retry.', order: 79.5, schema: { type: 'number', unit: 'milliseconds', min: 10000, max: 600000 }, ui: { widget: 'duration' }, defaultValue: 120000 }),
  runtimeBindingConfigControl({ key: 'WA_TRANSPORT_RAW_ERROR_LOG', label: 'Transport raw error log', description: 'Emit additional WhatsApp transport error diagnostics. Redacted mode scrubs identifiers; raw mode may expose sensitive WhatsApp/runtime data.', order: 80, schema: { type: 'enum', enum: enumOptions(['off', 'redacted', 'raw']) }, ui: { widget: 'select' }, defaultValue: 'off' }),
  runtimeBindingConfigControl({ key: 'WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES', label: 'Transport raw error log limit', description: 'Maximum serialized diagnostic payload size for one WhatsApp transport error.', order: 85, schema: { type: 'number', unit: 'bytes', min: 1024, max: 262144 }, ui: { widget: 'number' }, defaultValue: 20000 }),
  runtimeBindingConfigControl({ key: 'WA_REMOTE_AUTH_STORE_MODULE', description: 'whatsapp-web.js RemoteAuth store module name.', order: 90, schema: { type: 'string' }, ui: { widget: 'text' } }),
  runtimeBindingConfigControl({ key: 'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS', description: 'whatsapp-web.js RemoteAuth backup interval.', order: 100, schema: { type: 'number', unit: 'milliseconds', min: 1000, max: 86400000 }, ui: { widget: 'duration' }, defaultValue: 300000 }),
  internalRuntimeBindingConfig({ key: 'WA_BAILEYS_PASSKEY_SIGNER_MODULE', reason: 'Compatibility key only. The console offers no connection that uses it.', order: 105 }),
  runtimeBindingConfigControl({ key: 'PUPPETEER_EXECUTABLE_PATH', description: 'Chromium executable path inside the app image.', order: 110, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/usr/bin/chromium' }),
  runtimeBindingConfigControl({ key: 'PUPPETEER_ARGS', description: 'Chromium launch arguments inside the app image.', order: 120, schema: { type: 'array', items: { type: 'string' } }, ui: { widget: 'tags' }, defaultValue: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }),
  runtimeBindingConfigControl({ key: 'MEDIA_STORAGE_DIR', description: 'Media storage directory inside the named volume.', order: 130, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/media-storage', domain: 'container-runtime', section: 'Storage' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_INSTALL_DIR', description: 'Trusted plugin installation directory inside the named volume.', order: 140, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/plugin-installations', domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_DATABASE_DIR', description: 'Plugin-owned SQLite database directory inside the named volume.', order: 150, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/plugin-databases', domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'WABS_INDEX_URL', description: 'Index URL of WABS (WhatsApp Bot Store).', order: 160, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: DEFAULT_WABS_INDEX_URL, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'WABS_DISABLED', description: 'Stop loading plugins from WABS.', order: 170, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_SOURCE_INDEX_PATHS', description: 'Index paths or URLs of additional plugin sources.', order: 180, schema: { type: 'array', items: { type: 'string', format: 'path' } }, ui: { widget: 'tags' }, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_ALLOW_LOCAL_DEV', description: 'Allow local development plugin directories to load.', order: 190, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_MAX_PACKAGE_BYTES', description: 'Maximum accepted plugin package size.', order: 210, schema: { type: 'number', unit: 'bytes', min: 1, max: 1073741824 }, ui: { widget: 'number' }, defaultValue: 52428800, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'START_ON_OPERATOR_CONSOLE_BOOT', label: 'Start on console boot', description: 'Start this account when the operator console starts.', order: 230, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'container-runtime', section: 'Container Runtime' }),

  runtimeSetting({ id: 'runtime.chatArchive.noticeUrl', key: 'chatArchive.notice', path: 'archiveUrl', domain: 'chat-archive', section: 'Private archive notice', label: 'Archive application URL', description: 'Canonical HTTPS address included in the private /chatarchive notice.', order: 1, schema: { type: 'string', format: 'url' }, ui: { widget: 'text' }, defaultValue: '' }),
  runtimeSetting({ id: 'runtime.chatArchive.noticeTemplate', key: 'chatArchive.policy', path: 'noticeTemplate', domain: 'chat-archive', section: 'Private archive notice', label: 'Private archive notice', description: 'Account default. Leave blank for localized text. Bot Profile overrides use the same template variables; the archive URL is always included.', order: 2, schema: { type: 'string', max: 4000 }, ui: CHAT_ARCHIVE_NOTICE_TEMPLATE_UI, defaultValue: '' }),
  runtimeSetting({ id: 'runtime.chatArchive.archiveAllManagedGroups', key: 'chatArchive.policy', path: 'archiveAllManagedGroups', domain: 'chat-archive', section: 'Chat Archive Policy', label: 'Archive all covered groups', description: 'Automatically archive every enrolled managed group. When enabled, this overrides capture overrides set in a Bot Profile.', order: 10, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ id: 'runtime.chatArchive.archivePrivateChats', key: 'chatArchive.policy', path: 'archivePrivateChats', domain: 'chat-archive', section: 'Chat Archive Policy', label: 'Turn on chat archiving for private chats', description: 'Automatically archive eligible private chats with the bot. Bot messages and commands still follow their separate include flags.', order: 12, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ id: 'runtime.chatArchive.communityMemberAccess', key: 'chatArchive.policy', path: 'communityMemberAccess', domain: 'chat-archive', section: 'Chat Archive Policy', label: 'Let community members read their groups’ archives', description: 'Allow current community members to view and export child-group archives. When enabled, this overrides access overrides set in a Bot Profile.', order: 15, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ id: 'runtime.chatArchive.scopeIds', key: 'chatArchive.policy', path: 'scopeIds', domain: 'chat-archive', section: 'Chat Archive Policy', label: 'Included Bot Profiles', description: 'Capture these conversations when account-wide group archiving is off.', order: 20, schema: { type: 'array', items: { type: 'string' } }, ui: { widget: 'entity-picker', label: 'Bot Profiles' }, defaultValue: [] }),
  runtimeSetting({ id: 'runtime.chatArchive.retentionDays', key: 'chatArchive.policy', path: 'retentionDays', domain: 'chat-archive', section: 'Chat Archive Policy', label: 'Retention', description: 'Retain archived chat documents for this many days. Leave blank for indefinite message/search retention; bulky media still follows its separate large-media retention rule.', order: 80, schema: { type: 'number', unit: 'days', min: 1, max: 3650 }, ui: { widget: 'number' }, defaultValue: 90 }),

  runtimeSetting({ id: 'runtime.transport.readReceipts.groups', key: READ_RECEIPT_POLICY_SETTING_KEY, path: 'groups', domain: 'whatsapp-accounts-providers', section: 'Read Receipts', label: 'Group messages', description: 'Choose which successfully processed incoming group messages are marked as read. Covered groups are linked to a Bot Profile.', order: 280, schema: { type: 'enum', enum: [{ value: 'none', label: 'Leave unread' }, { value: 'scoped', label: 'Groups with a Bot Profile' }, { value: 'all', label: 'All groups' }] }, ui: { widget: 'select' }, defaultValue: DEFAULT_READ_RECEIPT_POLICY.groups }),
  runtimeSetting({ id: 'runtime.transport.readReceipts.privateChats', key: READ_RECEIPT_POLICY_SETTING_KEY, path: 'privateChats', domain: 'whatsapp-accounts-providers', section: 'Read Receipts', label: 'Private messages', description: 'Choose which successfully processed incoming private messages are marked as read. Group members must currently belong to an enrolled group covered by a Bot Profile.', order: 290, schema: { type: 'enum', enum: [{ value: 'none', label: 'Leave unread' }, { value: 'scoped-members', label: 'Members of groups with a Bot Profile' }, { value: 'all', label: 'All private chats' }] }, ui: { widget: 'select' }, defaultValue: DEFAULT_READ_RECEIPT_POLICY.privateChats }),

  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.mutationSpacingMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'mutationSpacingMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Delay between group/community changes', description: 'Wait after each group or community change before another operation starts. Longer delays reduce bursts and make changes slower. Default: 2 seconds.', order: 300, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.mutationSpacingMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.mutationSpacingMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mutationSpacingMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.readSpacingMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'readSpacingMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Delay between group/community reads', description: 'Wait after reading group or community information. Longer delays reduce read traffic and make lookups slower. Default: 1 second.', order: 310, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.readSpacingMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.readSpacingMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.readSpacingMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.spacingJitterMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'spacingJitterMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Extra random delay between changes', description: 'Add up to this much random delay between changes to avoid a fixed cadence. Default: 500 milliseconds.', order: 320, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.spacingJitterMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.spacingJitterMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.spacingJitterMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.baseCooldownMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'baseCooldownMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Initial pause after rate limiting', description: 'After WhatsApp rate-limits this account, all of its WhatsApp traffic pauses this long (at least 5 minutes, whatever is set). Repeated limits double the pause. Default: 5 minutes.', order: 330, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.baseCooldownMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.baseCooldownMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.baseCooldownMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.maxCooldownMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'maxCooldownMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Maximum rate-limit pause', description: 'Cap the doubling pause after repeated rate limits. A longer pause requested by WhatsApp still takes precedence. Default: 1 hour.', order: 340, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.maxCooldownMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.maxCooldownMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.maxCooldownMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.cooldownJitterMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'cooldownJitterMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Extra random delay during pauses', description: 'Add up to this much random delay to a rate-limit pause. Default: 5 seconds.', order: 350, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.cooldownJitterMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.cooldownJitterMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.cooldownJitterMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.strikeResetAfterMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'strikeResetAfterMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Time before rate-limit history resets', description: 'After this long without a rate limit, return the next rate-limit pause to its initial duration. Default: 1 hour.', order: 360, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.strikeResetAfterMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.strikeResetAfterMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.strikeResetAfterMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.maxEligibilityWaitMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'maxEligibilityWaitMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Maximum wait before deferring an operation', description: 'Once an operation reaches the front of the queue, wait at most this long for pacing or cooldown. Longer waits are deferred without sending; queue backlog time is additional. Default: 10 seconds.', order: 370, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.maxEligibilityWaitMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.maxEligibilityWaitMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.maxEligibilityWaitMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.lookupIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'lookupIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Lookups: one every', description: 'Group reads and server lookups (members, settings, profile names and pictures) go at most one per this interval in the long run. More wait their turn. Default: 5 seconds.', order: 371, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.lookupIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.lookupIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.lookupIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.lookupBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'lookupBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Lookups at once', description: 'How many lookups may go back to back after a quiet spell, before the pace above applies. Default: 10.', order: 372, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.lookupBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.lookupBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.lookupBurst }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.changeIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'changeIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Group changes: one every', description: 'Group and community changes (approvals, removals, promotions, settings, member tags, links) go at most one per this interval in the long run. More wait their turn. Default: 10 seconds.', order: 373, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.changeIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.changeIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.changeIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.changeBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'changeBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Group changes at once', description: 'How many group changes may go back to back after a quiet spell, before the pace above applies. Default: 4.', order: 374, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.changeBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.changeBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.changeBurst }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.contactSaveIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'contactSaveIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Contact and account changes: one every', description: 'Contact saves and other account changes go at most one per this interval in the long run. Default: 10 seconds.', order: 375, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.contactSaveIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.contactSaveIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.contactSaveIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.contactSaveBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'contactSaveBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Contact and account changes at once', description: 'How many contact and account changes may go back to back after a quiet spell. Default: 5.', order: 376, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.contactSaveBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.contactSaveBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.contactSaveBurst }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.createSpacingMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'createSpacingMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Delay between creations', description: 'Wait at least this long between two group or community creations. Default: 1 minute.', order: 377, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.createSpacingMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.createSpacingMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.createSpacingMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.createIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'createIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Creations: one every', description: 'Groups and communities are created at most one per this interval in the long run. WhatsApp bans accounts that create too many groups. Default: 1 hour.', order: 378, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.createIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.createIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.createIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.createBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'createBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Creations at once', description: 'How many groups or communities may be created back to back after a quiet spell. Default: 3.', order: 379, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.createBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.createBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.createBurst }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.mediaIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'mediaIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Media downloads: one every', description: 'Downloads of incoming media and sticker images go at most one per this interval in the long run. More wait their turn. Default: 2 seconds.', order: 380, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.mediaIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.mediaIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mediaIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.mediaBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'mediaBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Media downloads at once', description: 'How many media downloads may go back to back after a quiet spell. Default: 10.', order: 381, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.mediaBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.mediaBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mediaBurst }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.receiptIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'receiptIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Read receipts: one every', description: 'Read receipts (blue ticks) go at most one per this interval in the long run. Default: 2 seconds.', order: 382, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.receiptIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.receiptIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.receiptIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.receiptBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'receiptBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Read receipts at once', description: 'How many read receipts may go back to back after a quiet spell. Default: 20.', order: 383, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.receiptBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.receiptBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.receiptBurst }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.presenceIntervalMs', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'presenceIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Typing indicators: one every', description: '“Typing…” and “recording…” go at most one per this interval in the long run. Default: 2 seconds.', order: 384, schema: { type: 'number', unit: 'milliseconds', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.presenceIntervalMs.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.presenceIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.presenceIntervalMs }),
  runtimeSetting({ id: 'runtime.transport.groupControlGovernor.presenceBurst', key: GROUP_CONTROL_GOVERNOR_SETTING_KEY, path: 'presenceBurst', domain: 'whatsapp-accounts-providers', section: 'Group Control Traffic', label: 'Typing indicators at once', description: 'How many typing indicators may go back to back after a quiet spell. Default: 10.', order: 385, schema: { type: 'number', min: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.presenceBurst.min, max: GROUP_CONTROL_GOVERNOR_DEFAULT_LIMITS.presenceBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.presenceBurst }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.privateSpacingMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'privateSpacingMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Delay between private messages', description: 'Wait at least this long between any two private messages of this account. Default: 2 seconds.', order: 420, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.privateSpacingMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.privateSpacingMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.privateSpacingMs satisfies PrivateMessageSafetyPolicy['privateSpacingMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.privateIntervalMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'privateIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Private messages: one every', description: 'Private messages to anyone go at most one per this interval in the long run. More wait their turn. Default: 3 seconds.', order: 421, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.privateIntervalMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.privateIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.privateIntervalMs satisfies PrivateMessageSafetyPolicy['privateIntervalMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.privateBurst', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'privateBurst', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Private messages at once', description: 'How many private messages may go back to back after a quiet spell, before the pace above applies. Default: 10.', order: 422, schema: { type: 'number', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.privateBurst.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.privateBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.privateBurst satisfies PrivateMessageSafetyPolicy['privateBurst'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.personIntervalMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'personIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'To one person: one every', description: 'Private messages to the same person go at most one per this interval (WhatsApp’s own pace for one conversation). Default: 6 seconds.', order: 423, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.personIntervalMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.personIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.personIntervalMs satisfies PrivateMessageSafetyPolicy['personIntervalMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.personBurst', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'personBurst', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'To one person at once', description: 'How many private messages one person may get back to back. Default: 5.', order: 424, schema: { type: 'number', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.personBurst.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.personBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.personBurst satisfies PrivateMessageSafetyPolicy['personBurst'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.newPersonIntervalMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'newPersonIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'New people: one every', description: 'People who never wrote to the bot privately (first contacts, newcomers and people who used a command) are messaged at most one new person per this interval in the long run. Default: 90 minutes.', order: 425, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newPersonIntervalMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newPersonIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.newPersonIntervalMs satisfies PrivateMessageSafetyPolicy['newPersonIntervalMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.newPersonBurst', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'newPersonBurst', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'New people at once', description: 'How many new people may be messaged back to back after a quiet spell. 0 stops messages to people who never wrote. Default: 3.', order: 426, schema: { type: 'number', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newPersonBurst.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newPersonBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.newPersonBurst satisfies PrivateMessageSafetyPolicy['newPersonBurst'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.newPersonSpacingMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'newPersonSpacingMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Delay between new people', description: 'Wait at least this long between messaging two new people. Default: 10 minutes.', order: 427, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newPersonSpacingMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newPersonSpacingMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.newPersonSpacingMs satisfies PrivateMessageSafetyPolicy['newPersonSpacingMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.messagesUntilReply', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'messagesUntilReply', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Messages until they reply', description: 'How many private messages someone who never wrote may get before they reply. WhatsApp counts every unanswered message against a monthly cap. Default: 1.', order: 428, schema: { type: 'number', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.messagesUntilReply.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.messagesUntilReply.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.messagesUntilReply satisfies PrivateMessageSafetyPolicy['messagesUntilReply'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.spacingJitterMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'spacingJitterMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Extra random delay between private messages', description: 'Add up to this much random delay between private messages. Default: 2 seconds.', order: 430, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.spacingJitterMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.spacingJitterMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.spacingJitterMs satisfies PrivateMessageSafetyPolicy['spacingJitterMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.throttlePauseMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'throttlePauseMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Pause new people after a rate limit', description: 'When WhatsApp rate-limits a private message, stop messages to people who never wrote for this long. Repeated limits double the pause. Default: 6 hours.', order: 440, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.throttlePauseMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.throttlePauseMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.throttlePauseMs satisfies PrivateMessageSafetyPolicy['throttlePauseMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.maxThrottlePauseMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'maxThrottlePauseMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Longest first-contact pause', description: 'Cap the doubling pause after repeated rate limits. Default: 24 hours.', order: 450, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.maxThrottlePauseMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.maxThrottlePauseMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.maxThrottlePauseMs satisfies PrivateMessageSafetyPolicy['maxThrottlePauseMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.strikeResetAfterMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'strikeResetAfterMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Time before the rate-limit streak resets', description: 'After this long without a rate limit, the next pause starts from its initial duration again. Default: 24 hours.', order: 460, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.strikeResetAfterMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.strikeResetAfterMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.strikeResetAfterMs satisfies PrivateMessageSafetyPolicy['strikeResetAfterMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.requesterWindowMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'requesterWindowMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Requester period', description: 'Someone who invokes a command or the assistant counts as a requester for this long: with a crew, their private messages stay with this bot. They still count as a new person until they write privately. Default: 6 hours.', order: 470, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.requesterWindowMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.requesterWindowMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.requesterWindowMs satisfies PrivateMessageSafetyPolicy['requesterWindowMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.maxInlineWaitMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'maxInlineWaitMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Maximum wait before holding a message', description: 'Shorter spacing is waited out; a longer wait holds the message, and queued messages are retried when the hold ends. Default: 15 seconds.', order: 480, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.maxInlineWaitMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.maxInlineWaitMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.maxInlineWaitMs satisfies PrivateMessageSafetyPolicy['maxInlineWaitMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.newcomerWindowMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'newcomerWindowMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Newcomer period', description: 'How long after joining a managed group someone counts as a newcomer. Default: 24 hours.', order: 484, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newcomerWindowMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.newcomerWindowMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.newcomerWindowMs satisfies PrivateMessageSafetyPolicy['newcomerWindowMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.groupMessageSpacingMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'groupMessageSpacingMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Delay between group messages', description: 'Wait at least this long between two group messages or message operations (edits, deletions, pins, poll votes). Default: 2 seconds.', order: 490, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupMessageSpacingMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupMessageSpacingMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.groupMessageSpacingMs satisfies PrivateMessageSafetyPolicy['groupMessageSpacingMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.groupMessageIntervalMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'groupMessageIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Group messages: one every', description: 'Group messages and message operations (edits, deletions, pins, poll votes) go at most one per this interval in the long run. More are held and go out later. Default: 6 seconds.', order: 491, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupMessageIntervalMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupMessageIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.groupMessageIntervalMs satisfies PrivateMessageSafetyPolicy['groupMessageIntervalMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.groupMessageBurst', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'groupMessageBurst', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'Group messages at once', description: 'How many group messages may go back to back after a quiet spell. Default: 10.', order: 492, schema: { type: 'number', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupMessageBurst.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupMessageBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.groupMessageBurst satisfies PrivateMessageSafetyPolicy['groupMessageBurst'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.groupChatIntervalMs', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'groupChatIntervalMs', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'In one chat: one every', description: 'Group messages to the same chat go at most one per this interval. Default: 6 seconds.', order: 493, schema: { type: 'number', unit: 'milliseconds', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupChatIntervalMs.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupChatIntervalMs.max }, ui: { widget: 'duration' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.groupChatIntervalMs satisfies PrivateMessageSafetyPolicy['groupChatIntervalMs'] }),
  runtimeSetting({ id: 'runtime.transport.privateMessageSafety.groupChatBurst', key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, path: 'groupChatBurst', domain: 'whatsapp-accounts-providers', section: 'Private Messages', label: 'In one chat at once', description: 'How many messages one group chat may get back to back. Default: 5.', order: 494, schema: { type: 'number', min: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupChatBurst.min, max: PRIVATE_MESSAGE_SAFETY_DEFAULT_LIMITS.groupChatBurst.max }, ui: { widget: 'number' }, defaultValue: DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY.groupChatBurst satisfies PrivateMessageSafetyPolicy['groupChatBurst'] }),
  runtimeSetting({ id: 'runtime.transport.nativeControls.buttons', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: 'buttons', domain: 'whatsapp-accounts-providers', section: 'Native WhatsApp Controls', label: 'Buttons', description: 'Ask a question with up to three answers as tap buttons. When off, the bot asks with a poll or numbered text. Default: on.', order: 520, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: DEFAULT_NATIVE_CONTROL_POLICY.buttons satisfies boolean }),
  runtimeSetting({ id: 'runtime.transport.nativeControls.list', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: 'list', domain: 'whatsapp-accounts-providers', section: 'Native WhatsApp Controls', label: 'Lists', description: 'Ask a question with four to ten answers as a list to pick from. WhatsApp Web cannot show lists; the bot notices and switches to text for that person. When off, the bot asks with a poll or numbered text. Default: on.', order: 530, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: DEFAULT_NATIVE_CONTROL_POLICY.list satisfies boolean }),
  runtimeSetting({ id: 'runtime.transport.nativeControls.form', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: 'form', domain: 'whatsapp-accounts-providers', section: 'Native WhatsApp Controls', label: 'Forms', description: 'Ask several questions in one form, and send the forms plugins declare. When off, the bot asks one question at a time. Default: on.', order: 540, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: DEFAULT_NATIVE_CONTROL_POLICY.form satisfies boolean }),
  runtimeSetting({ id: 'runtime.transport.nativeControls.carousel', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: 'carousel', domain: 'whatsapp-accounts-providers', section: 'Native WhatsApp Controls', label: 'Picture cards', description: 'Show answers that have pictures as swipeable cards. When off, the bot asks with a list, a poll or numbered text. Default: on.', order: 550, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: DEFAULT_NATIVE_CONTROL_POLICY.carousel satisfies boolean }),
  runtimeSetting({ id: 'runtime.transport.nativeControls.confirmation', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: 'confirmation', domain: 'whatsapp-accounts-providers', section: 'Native WhatsApp Controls', label: 'Confirm button', description: 'Let people confirm with one tap. When off, they reply CONFIRM. Default: on.', order: 560, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: DEFAULT_NATIVE_CONTROL_POLICY.confirmation satisfies boolean }),
  runtimeSetting({ id: 'runtime.transport.nativeControls.event', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: 'event', domain: 'whatsapp-accounts-providers', section: 'Native WhatsApp Controls', label: 'Event cards', description: 'Announce events as WhatsApp event cards that people can answer and that stay up to date. When off, the bot announces events as text. Default: on.', order: 570, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: DEFAULT_NATIVE_CONTROL_POLICY.event satisfies boolean }),

  botSetting({ key: 'languagePack.translateOnSync', label: 'Translate on sync', description: 'Enable machine translation during language-pack generation by default.', order: 20, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'language', section: 'Language Pack Generation' }),
  internalBootstrapEnv({ key: 'WHATSAPP_SESSION_ID', reason: 'WhatsApp session identity is managed through the session/profile lifecycle UI, not generic bootstrap editing.', order: 900 }),
  internalBootstrapEnv({ key: 'RUNTIME_BINDING_ID', reason: 'Runtime binding identity is managed through the session/profile lifecycle UI, not generic bootstrap editing.', order: 910 }),
  internalBootstrapEnv({ key: 'WHATSAPP_ACCOUNT_ID', reason: 'WhatsApp account identity is managed through the account/runtime lifecycle UI, not generic bootstrap editing.', order: 920, defaultValue: 'operator-console' }),
  internalBootstrapEnv({ key: 'WA_WHATSMEOW_RESET_AUTH_ON_START', reason: 'Reset Whatsmeow authentication through the session relink workflow.', order: 925, schema: { type: 'boolean' }, defaultValue: false }),
  internalBootstrapEnv({ key: 'APP_HOST', reason: 'Internal runtime HTTP bind address used by container wiring.', order: 930, defaultValue: '0.0.0.0' }),
  internalBootstrapEnv({ key: 'APP_PORT', reason: 'Internal runtime HTTP port used by container wiring.', order: 940, schema: { type: 'number', unit: 'port', min: 1, max: 65535 }, defaultValue: 3000 }),
  internalBootstrapEnv({ key: 'ACCOUNT_RUNTIME_HOST_PORT', reason: 'Loopback host port assigned by the account-runtime lifecycle and reviewed release topology.', order: 945, schema: { type: 'number', unit: 'port', min: 1, max: 65535 } }),
  internalBootstrapEnv({ key: 'APP_BASE_URL', reason: 'Internal runtime base URL used by runtime bridge wiring.', order: 950, schema: { type: 'string', format: 'url' }, defaultValue: 'http://localhost:3000' }),
  internalBootstrapEnv({ key: 'PIWIGO_GALLERY_DEFAULT_BASE_URL', reason: 'Internal deployment URL of the Piwigo gallery integration.', order: 960, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'TOPOMARE_OIDC_ISSUER', reason: 'Canonical Topomare OIDC issuer used by the Gallery service client.', order: 961, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID', reason: 'Topomare OIDC client id used by the WABP Gallery service identity.', order: 962 }),
  internalBootstrapEnv({ key: 'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE', reason: 'Absolute file containing the Topomare WABP Gallery service OIDC client secret.', order: 963 }),
  internalBootstrapEnv({ key: 'TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE', reason: 'Exact audience accepted only by the Piwigo Gallery callback receiver.', order: 964 }),
  internalBootstrapEnv({ key: 'TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID', reason: 'Exact Piwigo service client accepted only by the Gallery callback receiver.', order: 965 }),
  internalBootstrapEnv({ key: 'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE', reason: 'Exact Topomare API audience accepted only for registration federated-link provisioning.', order: 965.1 }),
  internalBootstrapEnv({ key: 'TOPOMARE_CHATARCHIVE_MODE', reason: 'Deployment gate for the authenticated archive application and private command notice.', order: 965.3, schema: { type: 'enum', enum: enumOptions(['off', 'active']) }, defaultValue: 'off' }),
  internalBootstrapEnv({ key: 'TOPOMARE_CHATARCHIVE_PUBLIC_URL', reason: 'Canonical HTTPS origin of the archive application, required when active.', order: 965.4, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'WABP_ARCHIVE_PUBLIC_URL', reason: 'Origin of WABP\'s own member archive site; members sign in there with one-time links from the bot.', order: 965.45, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'WABP_DEFAULT_SEARXNG_URL', reason: 'Origin of the private SearXNG that standalone installs bundle; the assistant\'s web search uses it when no search provider is chosen in settings.', order: 965.46, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID', reason: 'Dedicated archive BFF service client with the wabp-chatarchive audience.', order: 965.5 }),
  internalBootstrapEnv({ key: 'TOPOMARE_CHATARCHIVE_SCOPE_IDS', reason: 'Bot Profiles that the archive application can access.', order: 965.6, schema: { type: 'array', items: { type: 'string' } } }),
  internalBootstrapEnv({ key: 'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID', reason: 'Dedicated Topomare registration provisioner client accepted by the federated-link boundary.', order: 965.2 }),
  internalBootstrapEnv({ key: 'TOPOMARE_WABP_PROVIDER_NAMESPACE', reason: 'Stable Topomare provider namespace assigned to this WABP deployment.', order: 966 }),
  internalBootstrapEnv({ key: 'TOPOMARE_PIWIGO_PROVIDER_NAMESPACE', reason: 'Stable Topomare provider namespace expected from the target Piwigo deployment.', order: 967 }),
  internalBootstrapEnv({ key: 'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE', reason: 'Absolute file containing the dedicated hosted-calendar publication secret.', order: 968 }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_CONFIG_GID', reason: 'Dedicated supplemental group selected and attested by the WABP MFA sender release workflow.', order: 969, schema: { type: 'number', min: 1 } }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE', reason: 'Exact receiver-only container bearer path selected and attested as one paired release setting.', order: 970, schema: { type: 'string', format: 'path' } }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE', reason: 'Exact receiver-only stable fingerprint-key path selected and attested as one paired release setting.', order: 971, schema: { type: 'string', format: 'path' } }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE', reason: 'Exact receiver-only artifact receipt path selected and attested as one paired release setting.', order: 972, schema: { type: 'string', format: 'path' } }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT', reason: 'Recipient OTP admission limit bound into the reviewed sender release receipt.', order: 973, schema: { type: 'number', min: 1, max: 1000 }, defaultValue: 5 }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT', reason: 'Account OTP admission limit bound into the reviewed sender release receipt.', order: 974, schema: { type: 'number', min: 1, max: 10000 }, defaultValue: 60 }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS', reason: 'OTP admission window bound into the reviewed sender release receipt.', order: 975, schema: { type: 'number', unit: 'seconds', min: 60, max: 3600 }, defaultValue: 600 }),
  internalRuntimeBindingConfig({ key: 'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS', reason: 'Provider sub-deadline bound into the reviewed sender release receipt.', order: 976, schema: { type: 'number', unit: 'milliseconds', min: 500, max: 3000 }, defaultValue: 2500 }),
  ...DEPLOYMENT_BOOTSTRAP_ENV.map(internalBootstrapEnv),
  internalAppConfig('PLUGIN_ALLOW_SIDELOAD', 'Compatibility key only. Sideloading is always available to the operator console and is guarded by per-action warnings.', 980),
  internalAppConfig('PLUGIN_ALLOW_UNVERIFIED_LOAD', 'Compatibility key only. Unverified plugin code is warned at install or sideload time instead of being blocked by runtime policy.', 990),
  internalAppConfig('CHAT_ARCHIVE_RETENTION_DAYS', 'Bootstrap default for chatArchive.policy retention; normal edits use RuntimeSetting.', 1010)
];

/** The runtime settings whose values the traffic limits bound, and the policy each belongs to. */
export const TRAFFIC_LIMITED_SETTING_KEYS: Record<string, TrafficLimitPolicy> = {
  [GROUP_CONTROL_GOVERNOR_SETTING_KEY]: 'groupControlGovernor',
  [PRIVATE_MESSAGE_SAFETY_SETTING_KEY]: 'privateMessageSafety'
};

export const builtinControls: ControlDescriptor[] = [...baseControls, ...trafficLimitControls(baseControls)];

/**
 * 12-08 (user: "make these all configurable without code changes"): for every traffic setting, its lowest and highest
 * allowed value for the account, as two controls of their own (`runtime.transport.trafficLimits.<policy>.<key>.min|max`).
 * Changing a limit asks first: beyond the defaults, the account may use WhatsApp faster than a person would.
 */
function trafficLimitControls(controls: readonly ControlDescriptor[]): ControlDescriptor[] {
  return controls.flatMap((control) => {
    if (control.storage.kind !== 'runtime-setting') return [];
    const policy = TRAFFIC_LIMITED_SETTING_KEYS[control.storage.key];
    if (!policy || control.schema.type !== 'number') return [];
    const key = control.storage.path;
    const defaults = (DEFAULT_TRAFFIC_LIMITS[policy] as Record<string, { min: number; max: number }>)[key];
    if (!defaults) return [];
    return (['min', 'max'] as const).map((end, index) => runtimeSetting({
      id: `${TRAFFIC_LIMIT_CONTROL_PREFIX}${policy}.${key}.${end}`,
      key: TRAFFIC_LIMITS_SETTING_KEY,
      path: `${policy}.${key}.${end}`,
      domain: control.domain,
      section: 'Traffic Limits',
      label: `${control.label}: ${end === 'min' ? 'lowest' : 'highest'} allowed`,
      description: `The ${end === 'min' ? 'lowest' : 'highest'} value “${control.label}” may be set to for this account. `
        + `Default: ${limitText(defaults[end], control.schema.unit)}.`,
      order: 1_000 + control.order * 2 + index,
      schema: { type: 'number', ...(control.schema.unit ? { unit: control.schema.unit } : {}), min: trafficLimitFloor(defaults), max: TRAFFIC_LIMIT_CEILING },
      ui: control.ui,
      defaultValue: defaults[end],
      dangerous: true,
      confirmationMessage: 'Traffic limits decide how far this account’s traffic settings may go. Beyond the defaults, '
        + 'WABP may use WhatsApp faster than a person would, which can get the account restricted or banned.'
    }));
  });
}

function limitText(value: number, unit: string | undefined): string {
  if (unit !== 'milliseconds') return String(value);
  const steps: Array<[number, string]> = [[86_400_000, 'days'], [3_600_000, 'h'], [60_000, 'min'], [1_000, 's']];
  for (const [size, label] of steps) if (value >= size && value % size === 0) return `${value / size} ${label === 'days' && value === size ? 'day' : label}`;
  return `${value} ms`;
}

function bootstrapSection(key: string): string {
  if (key.startsWith('OPERATOR_CONSOLE_')) return 'Operator Console Settings';
  if (key.startsWith('VAULT_') || key.startsWith('SECRET_')) return 'Bootstrap Secrets';
  if (key === 'DATABASE_URL' || key === 'REDIS_URL' || key === 'COMPOSE_INFRA_MODE') return 'Database Settings';
  return 'App Bootstrap';
}

function bootstrapAffectedService(key: string): string {
  if (key.startsWith('OPERATOR_CONSOLE_')) return 'operator-console';
  if (key === 'DATABASE_URL' || key === 'REDIS_URL' || key === 'COMPOSE_INFRA_MODE') return 'bot, operator-console, migrate, worker';
  return 'bot';
}
