import { z } from 'zod';
import { loadRuntimeEnv } from './env';

const booleanString = z
  .string()
  .optional()
  .default('false')
  .transform((value) => ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()));

const trueBooleanString = z
  .string()
  .optional()
  .default('true')
  .transform((value) => ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()));

const optionalUrlString = z
  .string()
  .optional()
  .default('')
  .refine((value) => value === '' || z.string().url().safeParse(value).success, 'Invalid url');

const commaSeparatedList = z
  .string()
  .optional()
  .default('')
  .transform((value) => value.split(',').map((entry) => entry.trim()).filter(Boolean));

const optionalCommaSeparatedList = z
  .string()
  .optional()
  .transform((value) => value?.split(',').map((entry) => entry.trim()).filter(Boolean));

export const appConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  BOT_INSTANCE_ID: z.string().min(1).default('docker-local'),
  WA_AUTH_STRATEGY: z.enum(['local', 'remote']).default('local'),
  WA_LOCAL_AUTH_PATH: z.string().min(1).default('/app/data/wwebjs_auth'),
  WA_LINK_METHOD: z.enum(['pairing_code', 'qr']).default('pairing_code'),
  WA_PAIRING_PHONE_NUMBER: z.string().optional().default(''),
  WA_PAIRING_CODE_SHOW_NOTIFICATION: trueBooleanString,
  WA_PAIRING_CODE_INTERVAL_MS: z.coerce.number().int().positive().default(180000),
  WA_REMOTE_AUTH_STORE_MODULE: z.string().optional().default(''),
  WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: z.coerce.number().int().positive().default(300000),
  ENABLE_WHATSAPP_RUNTIME: booleanString,
  ALLOW_WA_REBIND_IN_DEV: booleanString,
  PUPPETEER_EXECUTABLE_PATH: z.string().optional(),
  PUPPETEER_ARGS: optionalCommaSeparatedList,
  APP_HOST: z.string().min(1).default('0.0.0.0'),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_BASE_URL: z.string().url().default('http://localhost:3000'),
  BOT_INTERNAL_ADMIN_TOKEN: z.string().optional().default(''),
  SECRET_PROVIDER: z.enum(['local', 'vault']).default('local'),
  SECRET_ENCRYPTION_KEY: z.string().min(16),
  VAULT_ADDR: optionalUrlString,
  VAULT_TOKEN: z.string().optional().default(''),
  VAULT_TRANSIT_KEY: z.string().optional().default('wa-bot'),
  MEDIA_STORAGE_DIR: z.string().min(1).default('/app/data/media-storage'),
  PLUGIN_INSTALL_DIR: z.string().min(1).default('/app/data/plugin-installations'),
  PLUGIN_REGISTRY_INDEX_PATHS: commaSeparatedList,
  PLUGIN_ALLOW_SIDELOAD: booleanString,
  PLUGIN_ALLOW_LOCAL_DEV: booleanString,
  PLUGIN_ALLOW_UNVERIFIED_LOAD: booleanString,
  PLUGIN_MAX_PACKAGE_BYTES: z.coerce.number().int().positive().default(52428800),
  PLUGIN_TRUSTED_PUBLIC_KEYS_JSON: z.string().optional().default('[]'),
  CHAT_ARCHIVE_ENABLED: booleanString,
  CHAT_ARCHIVE_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS: booleanString,
  CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES: booleanString,
  CHAT_ARCHIVE_INCLUDE_COMMANDS: booleanString,
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info')
});

export type AppConfig = z.infer<typeof appConfigSchema>;

let cachedConfig: AppConfig | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  cachedConfig ??= parseAppConfigEnv(loadRuntimeEnv(env).env);
  return cachedConfig;
}

export function parseAppConfigEnv(env: NodeJS.ProcessEnv): AppConfig {
  return appConfigSchema.parse(env);
}

export function resetConfigForTests(): void {
  cachedConfig = undefined;
}
