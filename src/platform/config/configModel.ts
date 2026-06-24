import { z } from 'zod';
import { Prisma, type PrismaClient } from '@prisma/client';
import { ConfigRestartRequirement } from '@prisma/client';
import { prisma } from '../db/prisma';
import { loadRuntimeEnv } from './env';
import { type AppConfig, parseAppConfigEnv, parseAppConfigInput } from './runtimeConfig';
import type { ChatArchivePolicy } from '../chatArchive';

export const CHAT_ARCHIVE_POLICY_SETTING_KEY = 'chatArchive.policy';

export const BOT_PROFILE_BOOTSTRAP_KEYS = [
  'WA_AUTH_STRATEGY',
  'WA_LOCAL_AUTH_PATH',
  'WA_LINK_METHOD',
  'WA_PAIRING_PHONE_NUMBER',
  'WA_PAIRING_CODE_SHOW_NOTIFICATION',
  'WA_PAIRING_CODE_INTERVAL_MS',
  'WA_REMOTE_AUTH_STORE_MODULE',
  'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS',
  'ENABLE_WHATSAPP_RUNTIME',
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
  'PLUGIN_TRUSTED_PUBLIC_KEYS_JSON'
] as const satisfies readonly (keyof AppConfig)[];

export const PLATFORM_BOOTSTRAP_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_URL',
  'BOT_ACCOUNT_ID',
  'BOT_PROFILE_ID',
  'BOT_INTERNAL_ADMIN_TOKEN',
  'SECRET_PROVIDER',
  'SECRET_ENCRYPTION_KEY',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_TRANSIT_KEY'
] as const satisfies readonly (keyof AppConfig)[];

const chatArchivePolicySchema = z.object({
  enabled: z.boolean().optional(),
  scopeIds: z.array(z.string().trim().min(1)).optional(),
  includePrivateChats: z.boolean().optional(),
  includeBotMessages: z.boolean().optional(),
  includeCommands: z.boolean().optional(),
  requireManagedGroup: z.boolean().optional(),
  requireScope: z.boolean().optional(),
  retentionDays: z.number().int().positive().optional()
});

export async function loadConfigWithDbOverrides(
  env: NodeJS.ProcessEnv = process.env,
  db: PrismaClient = prisma
): Promise<AppConfig> {
  const loaded = loadRuntimeEnv(env);
  const base = parseAppConfigEnv(loaded.env);
  const configInput: Record<string, unknown> = { ...base };

  try {
    const instanceConfig = await db.botProfileConfig.findUnique({
      where: { botProfileId: base.BOT_PROFILE_ID }
    });
    if (instanceConfig && isRecord(instanceConfig.configJson)) {
      for (const key of BOT_PROFILE_BOOTSTRAP_KEYS) {
        const value = instanceConfig.configJson[key];
        if (value !== undefined) {
          configInput[key] = value;
        }
      }
    }

    const runtimeConfig = new RuntimeConfigService(db, base.BOT_PROFILE_ID);
    const chatArchivePolicy = await runtimeConfig.chatArchivePolicy(base);
    configInput.CHAT_ARCHIVE_ENABLED = true;
    configInput.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS = Boolean(chatArchivePolicy.includePrivateChats);
    configInput.CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES = Boolean(chatArchivePolicy.includeBotMessages);
    configInput.CHAT_ARCHIVE_INCLUDE_COMMANDS = Boolean(chatArchivePolicy.includeCommands);
    configInput.CHAT_ARCHIVE_RETENTION_DAYS = chatArchivePolicy.retentionDays ?? base.CHAT_ARCHIVE_RETENTION_DAYS;
  } catch (error) {
    if (!isMissingConfigTableError(error)) {
      throw error;
    }
  }

  return parseAppConfigInput(configInput);
}

export class RuntimeConfigService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId?: string | undefined
  ) {}

  async chatArchivePolicy(fallback: Pick<
    AppConfig,
    | 'CHAT_ARCHIVE_ENABLED'
    | 'CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS'
    | 'CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES'
    | 'CHAT_ARCHIVE_INCLUDE_COMMANDS'
    | 'CHAT_ARCHIVE_RETENTION_DAYS'
  >): Promise<ChatArchivePolicy> {
    const setting = await this.findSetting(CHAT_ARCHIVE_POLICY_SETTING_KEY);
    const configured = setting && isRecord(setting.valueJson)
      ? chatArchivePolicySchema.parse(setting.valueJson)
      : {};
    return {
      enabled: true,
      scopeIds: configured.scopeIds ?? [],
      includePrivateChats: configured.includePrivateChats ?? fallback.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS,
      includeBotMessages: configured.includeBotMessages ?? fallback.CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES,
      includeCommands: configured.includeCommands ?? fallback.CHAT_ARCHIVE_INCLUDE_COMMANDS,
      requireManagedGroup: configured.requireManagedGroup,
      requireScope: configured.requireScope,
      retentionDays: configured.retentionDays ?? fallback.CHAT_ARCHIVE_RETENTION_DAYS
    };
  }

  async setChatArchivePolicy(policy: ChatArchivePolicy): Promise<ChatArchivePolicy> {
    const parsed = normalizeChatArchivePolicy(chatArchivePolicySchema.parse(policy));
    await this.upsertSetting({
      key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
      valueJson: parsed,
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this bot profile.'
    });
    return parsed;
  }

  async upsertSetting(input: {
    key: string;
    valueJson: unknown;
    restartRequirement: ConfigRestartRequirement;
    description?: string | undefined;
    importedFromEnvAt?: Date | undefined;
  }): Promise<void> {
    const valueJson = input.valueJson as Prisma.InputJsonValue;
    const optionalData = {
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.importedFromEnvAt !== undefined ? { importedFromEnvAt: input.importedFromEnvAt } : {})
    };
    if (!this.botProfileId) {
      const existing = await this.db.runtimeSetting.findFirst({
        where: { botProfileId: null, key: input.key },
        select: { id: true }
      });
      if (existing) {
        await this.db.runtimeSetting.update({
          where: { id: existing.id },
          data: {
            valueJson,
            restartRequirement: input.restartRequirement,
            ...optionalData
          }
        });
        return;
      }
      await this.db.runtimeSetting.create({
        data: {
          key: input.key,
          valueJson,
          restartRequirement: input.restartRequirement,
          ...optionalData
        }
      });
      return;
    }

    await this.db.runtimeSetting.upsert({
      where: {
        botProfileId_key: {
          botProfileId: this.botProfileId,
          key: input.key
        }
      },
      create: {
        botProfileId: this.botProfileId,
        key: input.key,
        valueJson,
        restartRequirement: input.restartRequirement,
        ...optionalData
      },
      update: {
        valueJson,
        restartRequirement: input.restartRequirement,
        ...optionalData
      }
    });
  }

  private async findSetting(key: string) {
    if (this.botProfileId) {
      const instanceSetting = await this.db.runtimeSetting.findUnique({
        where: {
          botProfileId_key: {
            botProfileId: this.botProfileId,
            key
          }
        }
      });
      if (instanceSetting) {
        return instanceSetting;
      }
    }
    return this.db.runtimeSetting.findFirst({
      where: { botProfileId: null, key },
      orderBy: { updatedAt: 'desc' }
    });
  }
}

export function botProfileBootstrapConfigFromAppConfig(config: AppConfig): Record<string, unknown> {
  return Object.fromEntries(BOT_PROFILE_BOOTSTRAP_KEYS.map((key) => [key, config[key]]));
}

export function chatArchivePolicyFromAppConfig(config: AppConfig): ChatArchivePolicy {
  return {
    enabled: true,
    scopeIds: [],
    includePrivateChats: config.CHAT_ARCHIVE_INCLUDE_PRIVATE_CHATS,
    includeBotMessages: config.CHAT_ARCHIVE_INCLUDE_BOT_MESSAGES,
    includeCommands: config.CHAT_ARCHIVE_INCLUDE_COMMANDS,
    retentionDays: config.CHAT_ARCHIVE_RETENTION_DAYS
  };
}

function normalizeChatArchivePolicy(policy: ChatArchivePolicy): ChatArchivePolicy {
  return {
    ...policy,
    enabled: true
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isMissingConfigTableError(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes('BotProfileConfig') ||
    error.message.includes('RuntimeSetting') ||
    error.message.includes('does not exist')
  );
}
