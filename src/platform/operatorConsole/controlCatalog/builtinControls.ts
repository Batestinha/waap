import { defineControl } from './define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from './types';
import { DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID, primaryEligibleTransportProviders } from '../../transport/providerRegistry';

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
  path: string;
  label: string;
  description: string;
  order: number;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  defaultValue?: unknown;
  dangerous?: boolean | undefined;
}): ControlDescriptor {
  return defineControl({
    ...common,
    id: `runtime.chatArchive.${input.path}`,
    label: input.label,
    description: input.description,
    plane: 'db-runtime-setting',
    domain: 'chat-archive',
    section: 'Chat Archive Policy',
    order: input.order,
    storage: { kind: 'runtime-setting', key: 'chatArchive.policy', path: input.path },
    schema: input.schema,
    ui: input.ui,
    defaultValue: input.defaultValue,
    restartRequirement: 'NO_RESTART',
    dangerous: input.dangerous ?? false,
    confirmation: input.dangerous ? {
      required: true,
      message: 'This changes what chat content is captured into the archive.'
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
  'SECRET_PROVIDER',
  'SECRET_ENCRYPTION_KEY',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_TRANSIT_KEY',
  'OPERATOR_CONSOLE_HOST',
  'OPERATOR_CONSOLE_PORT',
  'OPERATOR_CONSOLE_PUBLIC_ORIGIN',
  'OPERATOR_CONSOLE_ADMIN_TOKEN',
  'OPERATOR_CONSOLE_SESSION_SECRET',
  'OPERATOR_CONSOLE_ALLOWED_ORIGINS',
  'OPERATOR_CONSOLE_ALLOW_BROAD_BIND',
  'LOG_LEVEL'
] as const;

export const RUNTIME_BINDING_CONFIG_CONTROL_KEYS = [
  'ENABLE_WHATSAPP_RUNTIME',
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
  'WA_WEB_USER_AGENT',
  'WA_REMOTE_AUTH_STORE_MODULE',
  'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS',
  'WA_BAILEYS_PASSKEY_SIGNER_MODULE',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_ARGS',
  'MEDIA_STORAGE_DIR',
  'PLUGIN_INSTALL_DIR',
  'PLUGIN_DATABASE_DIR',
  'PLUGIN_OFFICIAL_REGISTRY_URL',
  'PLUGIN_DISABLE_OFFICIAL_REGISTRY',
  'PLUGIN_REGISTRY_INDEX_PATHS',
  'PLUGIN_ALLOW_LOCAL_DEV',
  'PLUGIN_MAX_PACKAGE_BYTES',
  'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON',
  'START_ON_OPERATOR_CONSOLE_BOOT'
] as const;

export const CHAT_ARCHIVE_CONTROL_PATHS = [
  'archiveAllManagedGroups',
  'archivePrivateChats',
  'communityMemberAccess',
  'historyFetchAllArchivedGroups',
  'scopeIds',
  'retentionDays'
] as const;

export const builtinControls: ControlDescriptor[] = [
  bootstrap({ key: 'NODE_ENV', description: 'Node runtime mode used during container bootstrap.', order: 10, schema: { type: 'enum', enum: enumOptions(['development', 'test', 'production']) }, ui: { widget: 'segmented' }, defaultValue: 'development' }),
  bootstrap({ key: 'DATABASE_URL', label: 'POSTGRES_URL', description: 'Postgres connection URL required before the DB config model can load.', order: 20, schema: { type: 'secret', format: 'url', required: true }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'REDIS_URL', description: 'Redis connection URL for queues and job state.', order: 30, schema: { type: 'secret', format: 'url', required: true }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'COMPOSE_INFRA_MODE', label: 'Compose infrastructure mode', description: 'Use local Compose Postgres/Redis services, or external DATABASE_URL and REDIS_URL services.', order: 40, schema: { type: 'enum', enum: enumOptions(['local', 'external']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  internalBootstrapEnv({ key: 'BOT_INTERNAL_ADMIN_TOKEN', reason: 'Internal runtime bridge token. In local Piwigo deployments it is read from BOT_INTERNAL_ADMIN_TOKEN_FILE.', order: 80 }),
  internalBootstrapEnv({ key: 'BOT_INTERNAL_ADMIN_TOKEN_FILE', reason: 'Internal runtime bridge token file shared with Piwigo.', order: 81 }),
  internalBootstrapEnv({ key: 'PIWIGO_WABP_NETWORK', reason: 'External Docker network shared with the Piwigo stack.', order: 82 }),
  internalBootstrapEnv({ key: 'WABP_BOT_NETWORK_ALIAS', reason: 'Docker network alias used by Piwigo to reach this bot runtime.', order: 83 }),
  internalBootstrapEnv({ key: 'WABP_POSTGRES_NETWORK_ALIAS', reason: 'Project-scoped Docker network alias used by managed runtime containers to reach this project Postgres.', order: 84 }),
  internalBootstrapEnv({ key: 'WABP_REDIS_NETWORK_ALIAS', reason: 'Project-scoped Docker network alias used by managed runtime containers to reach this project Redis.', order: 85 }),
  internalBootstrapEnv({ key: 'PIWIGO_WABP_CONFIG_DIR', reason: 'Host directory containing the Piwigo-generated WABP config and shared secret files.', order: 86 }),
  bootstrap({ key: 'SECRET_PROVIDER', description: 'Secret resolver selected before DB-backed config is available.', order: 90, schema: { type: 'enum', enum: enumOptions(['local', 'vault']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  bootstrap({ key: 'SECRET_ENCRYPTION_KEY', description: 'Local secret encryption key.', order: 100, schema: { type: 'secret', min: 16 }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'VAULT_ADDR', description: 'Vault server URL when SECRET_PROVIDER=vault.', order: 110, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' } }),
  bootstrap({ key: 'VAULT_TOKEN', description: 'Vault bootstrap token.', order: 120, schema: { type: 'secret', format: 'token' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'VAULT_TRANSIT_KEY', description: 'Vault transit key name used for encryption.', order: 130, schema: { type: 'secret' }, ui: { widget: 'secret' }, defaultValue: 'wa-bot', sensitive: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_HOST', description: 'Bind address inside the operator-console container.', order: 140, schema: { type: 'string' }, ui: { widget: 'text' }, defaultValue: '0.0.0.0' }),
  bootstrap({ key: 'OPERATOR_CONSOLE_PORT', description: 'Operator console container port and host-published localhost port.', order: 150, schema: { type: 'number', unit: 'port', min: 1, max: 65535 }, ui: { widget: 'port' }, defaultValue: 3100 }),
  bootstrap({ key: 'OPERATOR_CONSOLE_PUBLIC_ORIGIN', description: 'Public origin used for redirects, cookies, and origin checks.', order: 160, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'http://localhost:3100' }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ADMIN_TOKEN', description: 'Operator console admin token. Console access is host-admin level because Docker socket is mounted.', order: 190, schema: { type: 'secret', format: 'token' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_SESSION_SECRET', description: 'Cookie/session signing secret for the console.', order: 200, schema: { type: 'secret' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ALLOWED_ORIGINS', description: 'Additional trusted browser origins.', order: 210, schema: { type: 'array', items: { type: 'string', format: 'url' } }, ui: { widget: 'tags' } }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ALLOW_BROAD_BIND', description: 'Permit 0.0.0.0 container binding. Host published port should still remain private.', order: 220, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  bootstrap({ key: 'LOG_LEVEL', description: 'Platform log level.', order: 270, schema: { type: 'enum', enum: enumOptions(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']) }, ui: { widget: 'select' }, defaultValue: 'info' }),

  runtimeBindingConfigControl({ key: 'ENABLE_WHATSAPP_RUNTIME', description: 'Enable the live WhatsApp adapter in the bot container.', order: 10, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  runtimeBindingConfigControl({ key: 'WA_AUTH_STRATEGY', description: 'WhatsApp Web feature-provider auth persistence strategy. Whatsmeow device state uses its SQL store.', order: 20, schema: { type: 'enum', enum: enumOptions(['local', 'remote']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  runtimeBindingConfigControl({ key: 'WA_LOCAL_AUTH_PATH', description: 'WhatsApp Web feature-provider LocalAuth path inside the bot container volume. Blank uses the session-owned path; whatsmeow device state is not stored here.', order: 30, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '' }),
  runtimeBindingConfigControl({ key: 'WA_LINK_METHOD', description: 'Link the WhatsApp session by pairing code or QR.', order: 40, schema: { type: 'enum', enum: enumOptions(['pairing_code', 'qr']) }, ui: { widget: 'segmented' }, defaultValue: 'pairing_code' }),
  runtimeBindingConfigControl({ key: 'WA_PAIRING_PHONE_NUMBER', description: 'Phone number used when requesting a pairing code.', order: 50, schema: { type: 'string', format: 'phone' }, ui: { widget: 'text' } }),
  runtimeBindingConfigControl({ key: 'WA_PAIRING_CODE_SHOW_NOTIFICATION', description: 'Show pairing code notification through the runtime.', order: 60, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeBindingConfigControl({ key: 'WA_PAIRING_CODE_INTERVAL_MS', description: 'Pairing code refresh interval.', order: 70, schema: { type: 'number', unit: 'milliseconds', min: 1000, max: 3600000 }, ui: { widget: 'duration' }, defaultValue: 180000 }),
  runtimeBindingConfigControl({ key: 'WA_PRIMARY_TRANSPORT_PROVIDER', label: 'Primary socket provider', description: 'Socket provider that owns runtime events, readiness, and stable WhatsApp operations. Preference order is primary provider, secondary socket providers, then WhatsApp Web providers.', order: 75, schema: { type: 'enum', enum: primaryEligibleTransportProviders().map((provider) => ({ value: provider.id, label: provider.label })) }, ui: { widget: 'segmented' }, defaultValue: DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID }),
  runtimeBindingConfigControl({ key: 'WA_WHATSMEOW_DAEMON_URL', label: 'Whatsmeow daemon URL', description: 'Local HTTP endpoint used by the TypeScript transport adapter to reach the Go daemon.', order: 76, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'http://127.0.0.1:32145' }),
  runtimeBindingConfigControl({ key: 'WA_WHATSMEOW_DAEMON_COMMAND', label: 'Whatsmeow daemon command', description: 'Executable used to launch the local Go WhatsApp transport daemon.', order: 77, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/usr/local/bin/wabp-whatsmeow-daemon' }),
  runtimeBindingConfigControl({ key: 'WA_WHATSMEOW_STORE_DSN', label: 'Whatsmeow store DSN', description: 'Optional SQL store DSN for whatsmeow state. Blank uses DATABASE_URL with the dedicated whatsmeow schema.', order: 78, schema: { type: 'secret', format: 'url' }, ui: { widget: 'secret' }, sensitive: true }),
  runtimeBindingConfigControl({ key: 'WA_BAILEYS_AUTH_PATH', label: 'Baileys auth path', description: 'Baileys feature-provider multi-file auth path inside the bot container volume. Blank uses the session-owned path.', order: 78.5, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '' }),
  runtimeBindingConfigControl({ key: 'WA_WEB_FEATURE_IDLE_TIMEOUT_MS', label: 'Web feature idle timeout', description: 'How long a lazily-started WhatsApp Web feature provider stays running after its last Web-only operation. Set 0 to keep it warm until bot shutdown.', order: 79, schema: { type: 'number', unit: 'milliseconds', min: 0, max: 3600000 }, ui: { widget: 'duration' }, defaultValue: 300000 }),
  runtimeBindingConfigControl({ key: 'WA_WEB_USER_AGENT', label: 'Web feature user agent', description: 'Browser user agent used by the WhatsApp Web feature provider. Blank uses the platform default instead of whatsapp-web.js Chromium 101.', order: 79.5, schema: { type: 'string' }, ui: { widget: 'text' }, defaultValue: '' }),
  runtimeBindingConfigControl({ key: 'WA_TRANSPORT_RAW_ERROR_LOG', label: 'Transport raw error log', description: 'Emit additional WhatsApp transport error diagnostics. Redacted mode scrubs identifiers; raw mode may expose sensitive WhatsApp/runtime data.', order: 80, schema: { type: 'enum', enum: enumOptions(['off', 'redacted', 'raw']) }, ui: { widget: 'select' }, defaultValue: 'off' }),
  runtimeBindingConfigControl({ key: 'WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES', label: 'Transport raw error log limit', description: 'Maximum serialized diagnostic payload size for one WhatsApp transport error.', order: 85, schema: { type: 'number', unit: 'bytes', min: 1024, max: 262144 }, ui: { widget: 'number' }, defaultValue: 20000 }),
  runtimeBindingConfigControl({ key: 'WA_REMOTE_AUTH_STORE_MODULE', description: 'WhatsApp Web feature-provider RemoteAuth store module name.', order: 90, schema: { type: 'string' }, ui: { widget: 'text' } }),
  runtimeBindingConfigControl({ key: 'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS', description: 'WhatsApp Web feature-provider RemoteAuth backup interval.', order: 100, schema: { type: 'number', unit: 'milliseconds', min: 1000, max: 86400000 }, ui: { widget: 'duration' }, defaultValue: 300000 }),
  runtimeBindingConfigControl({ key: 'WA_BAILEYS_PASSKEY_SIGNER_MODULE', label: 'Baileys passkey signer module', description: 'Optional module exporting a Baileys WebAuthn assertion signer for passkey-enforced linking.', order: 105, schema: { type: 'string' }, ui: { widget: 'text' }, sensitive: true }),
  runtimeBindingConfigControl({ key: 'PUPPETEER_EXECUTABLE_PATH', description: 'Chromium executable path inside the app image.', order: 110, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/usr/bin/chromium' }),
  runtimeBindingConfigControl({ key: 'PUPPETEER_ARGS', description: 'Chromium launch arguments inside the app image.', order: 120, schema: { type: 'array', items: { type: 'string' } }, ui: { widget: 'tags' }, defaultValue: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }),
  runtimeBindingConfigControl({ key: 'MEDIA_STORAGE_DIR', description: 'Media storage directory inside the named volume.', order: 130, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/media-storage', domain: 'container-runtime', section: 'Storage' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_INSTALL_DIR', description: 'Trusted plugin installation directory inside the named volume.', order: 140, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/plugin-installations', domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_DATABASE_DIR', description: 'Plugin-owned SQLite database directory inside the named volume.', order: 150, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/plugin-databases', domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_OFFICIAL_REGISTRY_URL', description: 'Default official plugin registry index URL shown in Plugin Catalog.', order: 160, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'file:///app/src/plugins/official-catalog/index.json', domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_DISABLE_OFFICIAL_REGISTRY', description: 'Disable loading the configured official plugin registry.', order: 170, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_REGISTRY_INDEX_PATHS', description: 'Bootstrap registry index paths used by plugin discovery.', order: 180, schema: { type: 'array', items: { type: 'string', format: 'path' } }, ui: { widget: 'tags' }, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_ALLOW_LOCAL_DEV', description: 'Allow local development plugin directories to load.', order: 190, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_MAX_PACKAGE_BYTES', description: 'Maximum accepted plugin package size.', order: 210, schema: { type: 'number', unit: 'bytes', min: 1, max: 1073741824 }, ui: { widget: 'number' }, defaultValue: 52428800, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON', label: 'Trusted public keys', description: 'Trusted plugin-signing public keys.', order: 220, schema: { type: 'secret', format: 'json' }, ui: { widget: 'secret' }, defaultValue: '[]', sensitive: true, domain: 'plugins', section: 'Plugin Runtime' }),
  runtimeBindingConfigControl({ key: 'START_ON_OPERATOR_CONSOLE_BOOT', label: 'Start on console boot', description: 'Start this account when the operator console starts.', order: 230, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'container-runtime', section: 'Container Runtime' }),

  runtimeSetting({ path: 'archiveAllManagedGroups', label: 'Turn on chat archiving for all group scopes', description: 'Automatically archive every enrolled managed group. When enabled, this overrides scope-level archive toggles that are turned off.', order: 10, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ path: 'archivePrivateChats', label: 'Turn on chat archiving for private chats', description: 'Automatically archive eligible private chats with the bot. Bot messages and commands still follow their separate include flags.', order: 12, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ path: 'communityMemberAccess', label: 'Turn on community member access for all managed community scopes', description: 'Allow current community members to view and export child-group archives. When enabled, this overrides scope-level member-access toggles that are turned off.', order: 15, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ path: 'historyFetchAllArchivedGroups', label: 'Turn on command history fetch for all archived groups', description: 'Allow /history fetch to replay WhatsApp history for any readable archived group. When disabled, only scopes with history fetch enabled can use it.', order: 18, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  runtimeSetting({ path: 'scopeIds', label: 'Included scopes', description: 'Manual archive capture scope list used when automatic managed-group capture is off.', order: 20, schema: { type: 'array', items: { type: 'string' } }, ui: { widget: 'entity-picker', label: 'Scopes' }, defaultValue: [] }),
  runtimeSetting({ path: 'retentionDays', label: 'Retention', description: 'Retain archived chat documents for this many days. Leave blank for indefinite message/search retention; bulky media still follows its separate large-media retention rule.', order: 80, schema: { type: 'number', unit: 'days', min: 1, max: 3650 }, ui: { widget: 'number' }, defaultValue: 90 }),

  botSetting({ key: 'openai.apiKey', label: 'OpenAI API key', description: 'Encrypted OpenAI API key used by DB-backed OpenAI integrations.', order: 10, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'integrations', section: 'OpenAI' }),
  botSetting({ key: 'modelCredentials.openai.apiKey', label: 'OpenAI assistant API key', description: 'Encrypted OpenAI API key used by official.nl-assistant.', order: 20, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'model-providers', section: 'Model Provider Credentials' }),
  botSetting({ key: 'modelCredentials.anthropic.apiKey', label: 'Anthropic assistant API key', description: 'Encrypted Anthropic API key used by official.nl-assistant.', order: 30, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'model-providers', section: 'Model Provider Credentials' }),
  botSetting({ key: 'modelCredentials.google.apiKey', label: 'Google Gemini assistant API key', description: 'Encrypted Google Gemini API key used by official.nl-assistant.', order: 40, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'model-providers', section: 'Model Provider Credentials' }),
  botSetting({ key: 'modelCredentials.openrouter.apiKey', label: 'OpenRouter assistant API key', description: 'Encrypted OpenRouter API key used by official.nl-assistant.', order: 50, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'model-providers', section: 'Model Provider Credentials' }),
  botSetting({ key: 'modelCredentials.ollama.apiKey', label: 'Ollama assistant API key', description: 'Encrypted Ollama API key used by official.nl-assistant.', order: 60, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'model-providers', section: 'Model Provider Credentials' }),
  botSetting({ key: 'languagePack.translateOnSync', label: 'Translate on sync', description: 'Enable machine translation during language-pack generation by default.', order: 20, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'language', section: 'Language Pack Generation' }),
  botSetting({ key: 'operatorConsole.startOnBoot', label: 'Start on machine boot', description: 'Start the operator console and required local infrastructure when the machine boots.', order: 30, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true, domain: 'bootstrap', section: 'Operator Console Recovery' }),

  internalBootstrapEnv({ key: 'WHATSAPP_SESSION_ID', reason: 'WhatsApp session identity is managed through the session/profile lifecycle UI, not generic bootstrap editing.', order: 900 }),
  internalBootstrapEnv({ key: 'RUNTIME_BINDING_ID', reason: 'Runtime binding identity is managed through the session/profile lifecycle UI, not generic bootstrap editing.', order: 910 }),
  internalBootstrapEnv({ key: 'WHATSAPP_ACCOUNT_ID', reason: 'WhatsApp account identity is managed through the account/runtime lifecycle UI, not generic bootstrap editing.', order: 920, defaultValue: 'operator-console' }),
  internalBootstrapEnv({ key: 'APP_HOST', reason: 'Internal runtime HTTP bind address used by container wiring.', order: 930, defaultValue: '0.0.0.0' }),
  internalBootstrapEnv({ key: 'APP_PORT', reason: 'Internal runtime HTTP port used by container wiring.', order: 940, schema: { type: 'number', unit: 'port', min: 1, max: 65535 }, defaultValue: 3000 }),
  internalBootstrapEnv({ key: 'APP_BASE_URL', reason: 'Internal runtime base URL used by runtime bridge wiring.', order: 950, schema: { type: 'string', format: 'url' }, defaultValue: 'http://localhost:3000' }),
  internalBootstrapEnv({ key: 'PIWIGO_GALLERY_DEFAULT_BASE_URL', reason: 'Internal deployment URL used by official.piwigo-gallery.', order: 960, schema: { type: 'string', format: 'url' } }),
  internalBootstrapEnv({ key: 'PIWIGO_GALLERY_DEFAULT_BOT_SECRET', reason: 'Internal deployment secret used by official.piwigo-gallery when no secret file is configured.', order: 961 }),
  internalBootstrapEnv({ key: 'PIWIGO_GALLERY_DEFAULT_BOT_SECRET_FILE', reason: 'Internal deployment secret file used by official.piwigo-gallery.', order: 962 }),
  internalBootstrapEnv({ key: 'PIWIGO_GALLERY_ACCOUNT_PROFILE_URL', reason: 'Deployment-level Piwigo account profile URL used by official.piwigo-gallery account-link instructions.', order: 963, schema: { type: 'string', format: 'url' } }),
  internalAppConfig('PLUGIN_ALLOW_SIDELOAD', 'Compatibility key only. Sideloading is always available to the operator console and is guarded by per-action warnings.', 980),
  internalAppConfig('PLUGIN_ALLOW_UNVERIFIED_LOAD', 'Compatibility key only. Unverified plugin code is warned at install or sideload time instead of being blocked by runtime policy.', 990),
  internalAppConfig('CHAT_ARCHIVE_RETENTION_DAYS', 'Bootstrap default for chatArchive.policy retention; normal edits use RuntimeSetting.', 1010)
];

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
