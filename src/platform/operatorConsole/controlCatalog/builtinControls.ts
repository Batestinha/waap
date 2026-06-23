import { defineControl } from './define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from './types';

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

function botProfile(input: {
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
    id: `botProfile.${input.key}`,
    label: input.label ?? input.key,
    description: input.description,
    plane: 'db-bot-profile-config',
    domain: input.domain ?? 'whatsapp-connection',
    section: input.section ?? 'WhatsApp Connection',
    order: input.order,
    storage: { kind: 'bot-profile-config', key: input.key },
    schema: input.schema,
    ui: { affectedService: 'bot', ...input.ui },
    defaultValue: input.defaultValue,
    restartRequirement: 'BOT_PROFILE_RESTART',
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

export const BOOTSTRAP_ENV_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_URL',
  'BOT_ACCOUNT_ID',
  'BOT_PROFILE_ID',
  'APP_HOST',
  'APP_PORT',
  'APP_BASE_URL',
  'BOT_INTERNAL_ADMIN_TOKEN',
  'SECRET_PROVIDER',
  'SECRET_ENCRYPTION_KEY',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_TRANSIT_KEY',
  'OPERATOR_CONSOLE_HOST',
  'OPERATOR_CONSOLE_PORT',
  'OPERATOR_CONSOLE_PUBLIC_ORIGIN',
  'OPERATOR_CONSOLE_REMOTE_ENABLED',
  'OPERATOR_CONSOLE_AUTH_REQUIRED',
  'OPERATOR_CONSOLE_ADMIN_TOKEN',
  'OPERATOR_CONSOLE_SESSION_SECRET',
  'OPERATOR_CONSOLE_ALLOWED_ORIGINS',
  'OPERATOR_CONSOLE_ALLOW_BROAD_BIND',
  'OPERATOR_CONSOLE_OPEN_BROWSER',
  'OPERATOR_CONSOLE_BROWSER',
  'BOT_PROFILE_LOG_PATH',
  'LOG_LEVEL'
] as const;

export const BOT_PROFILE_CONFIG_CONTROL_KEYS = [
  'ENABLE_WHATSAPP_RUNTIME',
  'WA_AUTH_STRATEGY',
  'WA_LOCAL_AUTH_PATH',
  'WA_LINK_METHOD',
  'WA_PAIRING_PHONE_NUMBER',
  'WA_PAIRING_CODE_SHOW_NOTIFICATION',
  'WA_PAIRING_CODE_INTERVAL_MS',
  'WA_REMOTE_AUTH_STORE_MODULE',
  'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS',
  'ALLOW_WA_REBIND_IN_DEV',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_ARGS',
  'MEDIA_STORAGE_DIR',
  'PLUGIN_INSTALL_DIR',
  'PLUGIN_OFFICIAL_REGISTRY_URL',
  'PLUGIN_DISABLE_OFFICIAL_REGISTRY',
  'PLUGIN_REGISTRY_INDEX_PATHS',
  'PLUGIN_ALLOW_LOCAL_DEV',
  'PLUGIN_MAX_PACKAGE_BYTES',
  'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON',
  'START_ON_OPERATOR_CONSOLE_BOOT'
] as const;

export const CHAT_ARCHIVE_CONTROL_PATHS = [
  'enabled',
  'scopeIds',
  'includePrivateChats',
  'includeBotMessages',
  'includeCommands',
  'requireManagedGroup',
  'requireScope',
  'retentionDays'
] as const;

export const builtinControls: ControlDescriptor[] = [
  bootstrap({ key: 'NODE_ENV', description: 'Node runtime mode used during container bootstrap.', order: 10, schema: { type: 'enum', enum: enumOptions(['development', 'test', 'production']) }, ui: { widget: 'segmented' }, defaultValue: 'development' }),
  bootstrap({ key: 'DATABASE_URL', description: 'Postgres connection URL required before the DB config model can load.', order: 20, schema: { type: 'secret', format: 'url', required: true }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'REDIS_URL', description: 'Redis connection URL for queues and job state.', order: 30, schema: { type: 'secret', format: 'url', required: true }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'BOT_ACCOUNT_ID', description: 'Selected WhatsApp bot account that owns the runtime session binding.', order: 35, schema: { type: 'string', required: true }, ui: { widget: 'text' }, defaultValue: 'docker-local' }),
  bootstrap({ key: 'BOT_PROFILE_ID', description: 'Selected bot profile row used by the bot and operator console.', order: 40, schema: { type: 'string', required: true }, ui: { widget: 'text' }, defaultValue: 'docker-local' }),
  bootstrap({ key: 'APP_HOST', description: 'Bind address inside the bot container; host exposure is controlled by Compose ports.', order: 50, schema: { type: 'string' }, ui: { widget: 'text' }, defaultValue: '0.0.0.0' }),
  bootstrap({ key: 'APP_PORT', description: 'Bot HTTP port inside the container and published by Compose.', order: 60, schema: { type: 'number', unit: 'port', min: 1, max: 65535 }, ui: { widget: 'port' }, defaultValue: 3000 }),
  bootstrap({ key: 'APP_BASE_URL', description: 'URL the operator console uses for bot health and runtime bridge actions.', order: 70, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'http://bot:3000' }),
  bootstrap({ key: 'BOT_INTERNAL_ADMIN_TOKEN', description: 'Shared secret for internal runtime bridge actions.', order: 80, schema: { type: 'secret', format: 'token' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'SECRET_PROVIDER', description: 'Secret resolver selected before DB-backed config is available.', order: 90, schema: { type: 'enum', enum: enumOptions(['local', 'vault']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  bootstrap({ key: 'SECRET_ENCRYPTION_KEY', description: 'Local secret encryption key.', order: 100, schema: { type: 'secret', min: 16 }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'VAULT_ADDR', description: 'Vault server URL when SECRET_PROVIDER=vault.', order: 110, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' } }),
  bootstrap({ key: 'VAULT_TOKEN', description: 'Vault bootstrap token.', order: 120, schema: { type: 'secret', format: 'token' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'VAULT_TRANSIT_KEY', description: 'Vault transit key name used for encryption.', order: 130, schema: { type: 'secret' }, ui: { widget: 'secret' }, defaultValue: 'wa-bot', sensitive: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_HOST', description: 'Bind address inside the operator-console container.', order: 140, schema: { type: 'string' }, ui: { widget: 'text' }, defaultValue: '0.0.0.0' }),
  bootstrap({ key: 'OPERATOR_CONSOLE_PORT', description: 'Operator console container port and host-published localhost port.', order: 150, schema: { type: 'number', unit: 'port', min: 1, max: 65535 }, ui: { widget: 'port' }, defaultValue: 3100 }),
  bootstrap({ key: 'OPERATOR_CONSOLE_PUBLIC_ORIGIN', description: 'Public origin used for redirects, cookies, and origin checks.', order: 160, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'http://localhost:3100' }),
  bootstrap({ key: 'OPERATOR_CONSOLE_REMOTE_ENABLED', description: 'Allow private-network access to this host-level admin console.', order: 170, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_AUTH_REQUIRED', description: 'Require operator-console token authentication.', order: 180, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ADMIN_TOKEN', description: 'Operator console admin token. Console access is host-admin level because Docker socket is mounted.', order: 190, schema: { type: 'secret', format: 'token' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_SESSION_SECRET', description: 'Cookie/session signing secret for the console.', order: 200, schema: { type: 'secret' }, ui: { widget: 'secret' }, sensitive: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ALLOWED_ORIGINS', description: 'Additional trusted browser origins.', order: 210, schema: { type: 'array', items: { type: 'string', format: 'url' } }, ui: { widget: 'tags' } }),
  bootstrap({ key: 'OPERATOR_CONSOLE_ALLOW_BROAD_BIND', description: 'Permit 0.0.0.0 container binding. Host published port should still remain private.', order: 220, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  bootstrap({ key: 'OPERATOR_CONSOLE_OPEN_BROWSER', description: 'Open a browser from launcher wrappers when supported.', order: 230, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  bootstrap({ key: 'OPERATOR_CONSOLE_BROWSER', description: 'Browser command used by launcher wrappers.', order: 250, schema: { type: 'string' }, ui: { widget: 'text' } }),
  bootstrap({ key: 'BOT_PROFILE_LOG_PATH', description: 'Optional bot-profile log path override for recovery diagnostics.', order: 260, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' } }),
  bootstrap({ key: 'LOG_LEVEL', description: 'Platform log level.', order: 270, schema: { type: 'enum', enum: enumOptions(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']) }, ui: { widget: 'select' }, defaultValue: 'info' }),

  botProfile({ key: 'ENABLE_WHATSAPP_RUNTIME', description: 'Enable the live WhatsApp adapter in the bot container.', order: 10, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  botProfile({ key: 'WA_AUTH_STRATEGY', description: 'WhatsApp auth persistence strategy.', order: 20, schema: { type: 'enum', enum: enumOptions(['local', 'remote']) }, ui: { widget: 'segmented' }, defaultValue: 'local' }),
  botProfile({ key: 'WA_LOCAL_AUTH_PATH', description: 'LocalAuth profile path inside the bot container volume.', order: 30, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/wwebjs_auth' }),
  botProfile({ key: 'WA_LINK_METHOD', description: 'Link the WhatsApp account by pairing code or QR.', order: 40, schema: { type: 'enum', enum: enumOptions(['pairing_code', 'qr']) }, ui: { widget: 'segmented' }, defaultValue: 'pairing_code' }),
  botProfile({ key: 'WA_PAIRING_PHONE_NUMBER', description: 'Phone number used when requesting a pairing code.', order: 50, schema: { type: 'string', format: 'phone' }, ui: { widget: 'text' } }),
  botProfile({ key: 'WA_PAIRING_CODE_SHOW_NOTIFICATION', description: 'Show pairing code notification through the runtime.', order: 60, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  botProfile({ key: 'WA_PAIRING_CODE_INTERVAL_MS', description: 'Pairing code refresh interval.', order: 70, schema: { type: 'number', unit: 'milliseconds', min: 1000, max: 3600000 }, ui: { widget: 'duration' }, defaultValue: 180000 }),
  botProfile({ key: 'WA_REMOTE_AUTH_STORE_MODULE', description: 'RemoteAuth store module name.', order: 80, schema: { type: 'string' }, ui: { widget: 'text' } }),
  botProfile({ key: 'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS', description: 'RemoteAuth backup interval.', order: 90, schema: { type: 'number', unit: 'milliseconds', min: 1000, max: 86400000 }, ui: { widget: 'duration' }, defaultValue: 300000 }),
  botProfile({ key: 'ALLOW_WA_REBIND_IN_DEV', description: 'Allow rebinding WhatsApp in development environments.', order: 100, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  botProfile({ key: 'PUPPETEER_EXECUTABLE_PATH', description: 'Chromium executable path inside the app image.', order: 110, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/usr/bin/chromium' }),
  botProfile({ key: 'PUPPETEER_ARGS', description: 'Chromium launch arguments inside the app image.', order: 120, schema: { type: 'array', items: { type: 'string' } }, ui: { widget: 'tags' }, defaultValue: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }),
  botProfile({ key: 'MEDIA_STORAGE_DIR', description: 'Media storage directory inside the named volume.', order: 130, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/media-storage', domain: 'advanced-catalog', section: 'Storage' }),
  botProfile({ key: 'PLUGIN_INSTALL_DIR', description: 'Trusted plugin installation directory inside the named volume.', order: 140, schema: { type: 'string', format: 'path' }, ui: { widget: 'path' }, defaultValue: '/app/data/plugin-installations', domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'PLUGIN_OFFICIAL_REGISTRY_URL', description: 'Default official plugin registry index URL shown in Plugin Catalog.', order: 150, schema: { type: 'string', format: 'url' }, ui: { widget: 'url' }, defaultValue: 'file:///app/src/plugins/official-catalog/index.json', domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'PLUGIN_DISABLE_OFFICIAL_REGISTRY', description: 'Disable loading the configured official plugin registry.', order: 160, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'PLUGIN_REGISTRY_INDEX_PATHS', description: 'Bootstrap registry index paths used by plugin discovery.', order: 170, schema: { type: 'array', items: { type: 'string', format: 'path' } }, ui: { widget: 'tags' }, domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'PLUGIN_ALLOW_LOCAL_DEV', description: 'Allow local development plugin directories to load.', order: 190, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'PLUGIN_MAX_PACKAGE_BYTES', description: 'Maximum accepted plugin package size.', order: 210, schema: { type: 'number', unit: 'bytes', min: 1, max: 1073741824 }, ui: { widget: 'number' }, defaultValue: 52428800, domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON', description: 'Trusted plugin-signing public keys as JSON.', order: 220, schema: { type: 'secret', format: 'json' }, ui: { widget: 'secret' }, defaultValue: '[]', sensitive: true, domain: 'plugins', section: 'Plugin Runtime' }),
  botProfile({ key: 'START_ON_OPERATOR_CONSOLE_BOOT', label: 'Start on console boot', description: 'Start this bot profile when the operator console starts.', order: 230, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true, domain: 'container-runtime', section: 'Container Runtime' }),

  runtimeSetting({ path: 'enabled', label: 'Archive chats', description: 'Enable durable chat archive capture.', order: 10, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  runtimeSetting({ path: 'scopeIds', label: 'Included scopes', description: 'Limit archive capture to selected scopes.', order: 20, schema: { type: 'array', items: { type: 'string' } }, ui: { widget: 'entity-picker', label: 'Scopes' }, defaultValue: [] }),
  runtimeSetting({ path: 'includePrivateChats', label: 'Include private chats', description: 'Capture private chat messages. This has privacy impact.', order: 30, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, dangerous: true }),
  runtimeSetting({ path: 'includeBotMessages', label: 'Include bot messages', description: 'Capture messages sent by the bot.', order: 40, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, dangerous: true }),
  runtimeSetting({ path: 'includeCommands', label: 'Include commands', description: 'Capture command text in the archive. This may include operational data.', order: 50, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, dangerous: true }),
  runtimeSetting({ path: 'requireManagedGroup', label: 'Require managed group', description: 'Capture only messages from managed groups.', order: 60, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true }),
  runtimeSetting({ path: 'requireScope', label: 'Require scope', description: 'Capture only groups attached to a scope.', order: 70, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false }),
  runtimeSetting({ path: 'retentionDays', label: 'Retention', description: 'Retain archived chat documents for this many days.', order: 80, schema: { type: 'number', unit: 'days', min: 1, max: 3650 }, ui: { widget: 'number' }, defaultValue: 90 }),

  botSetting({ key: 'openai.apiKey', label: 'OpenAI API key', description: 'Encrypted OpenAI API key used by DB-backed OpenAI integrations.', order: 10, schema: { type: 'secret', min: 1 }, ui: { widget: 'secret' }, sensitive: true, domain: 'integrations', section: 'OpenAI' }),
  botSetting({ key: 'languagePack.translateOnSync', label: 'Translate on sync', description: 'Enable machine translation during language-pack generation by default.', order: 20, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: false, domain: 'language', section: 'Language Pack Generation' }),
  botSetting({ key: 'operatorConsole.startOnBoot', label: 'Start on boot', description: 'Enable the Compose wrapper boot service on supported hosts.', order: 30, schema: { type: 'boolean' }, ui: { widget: 'toggle' }, defaultValue: true, domain: 'bootstrap', section: 'Operator Console Recovery' }),

  internalAppConfig('PLUGIN_ALLOW_SIDELOAD', 'Compatibility key only. Sideloading is always available to the operator console and is guarded by per-action warnings.', 980),
  internalAppConfig('PLUGIN_ALLOW_UNVERIFIED_LOAD', 'Compatibility key only. Unverified plugin code is warned at install or sideload time instead of being blocked by runtime policy.', 990),
  internalAppConfig('CHAT_ARCHIVE_ENABLED', 'Legacy env import source for chatArchive.policy; normal edits use RuntimeSetting.', 1000),
  internalAppConfig('CHAT_ARCHIVE_RETENTION_DAYS', 'Legacy env import source for chatArchive.policy; normal edits use RuntimeSetting.', 1010),
  internalAppConfig('CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS', 'Legacy env import source for chatArchive.policy; normal edits use RuntimeSetting.', 1020),
  internalAppConfig('CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES', 'Legacy env import source for chatArchive.policy; normal edits use RuntimeSetting.', 1030),
  internalAppConfig('CHAT_ARCHIVE_INCLUDE_COMMANDS', 'Legacy env import source for chatArchive.policy; normal edits use RuntimeSetting.', 1040)
];

function bootstrapSection(key: string): string {
  if (key.startsWith('OPERATOR_CONSOLE_')) return 'Operator Console Recovery';
  if (key.startsWith('VAULT_') || key.startsWith('SECRET_')) return 'Secret Resolution';
  if (key === 'DATABASE_URL' || key === 'REDIS_URL') return 'Infrastructure';
  return 'App Bootstrap';
}

function bootstrapAffectedService(key: string): string {
  if (key.startsWith('OPERATOR_CONSOLE_')) return 'operator-console';
  if (key === 'DATABASE_URL' || key === 'REDIS_URL') return 'bot, operator-console, migrate, worker';
  return 'bot';
}
