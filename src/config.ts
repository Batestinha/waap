import 'dotenv/config';
import { z } from 'zod';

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

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  BOT_INSTANCE_ID: z.string().min(1).default('local-dev'),
  WA_AUTH_STRATEGY: z.enum(['local', 'remote']).default('local'),
  WA_LOCAL_AUTH_PATH: z.string().min(1).default('.wwebjs_auth'),
  WA_LINK_METHOD: z.enum(['pairing_code', 'qr']).default('pairing_code'),
  WA_PAIRING_PHONE_NUMBER: z.string().optional().default(''),
  WA_PAIRING_CODE_SHOW_NOTIFICATION: trueBooleanString,
  WA_PAIRING_CODE_INTERVAL_MS: z.coerce.number().int().positive().default(180000),
  ENABLE_WHATSAPP_RUNTIME: booleanString,
  ALLOW_WA_REBIND_IN_DEV: booleanString,
  APP_HOST: z.string().min(1).default('0.0.0.0'),
  APP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_BASE_URL: z.string().url().default('http://localhost:3000'),
  CALENDAR_FEED_SECRET_PEPPER: z.string().min(16),
  SECRET_ENCRYPTION_KEY: z.string().min(16),
  MEDIA_STORAGE_DIR: z.string().min(1).default('./media-storage'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  PIWIGO_DEFAULT_BASE_URL: z.string().optional().default(''),
  PIWIGO_DEFAULT_AUTH_MODE: z.enum(['api_key', 'session_login']).default('api_key')
});

export type AppConfig = z.infer<typeof configSchema>;

let cachedConfig: AppConfig | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  cachedConfig ??= configSchema.parse(env);
  return cachedConfig;
}

export function resetConfigForTests(): void {
  cachedConfig = undefined;
}
