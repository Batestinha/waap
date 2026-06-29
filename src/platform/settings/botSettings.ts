import { Prisma, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { prisma } from '../db/prisma';
import { SecretStore } from '../security/secretStore';

export const OPENAI_API_KEY_SETTING_KEY = 'openai.apiKey';
export const ASSISTANT_MODEL_CREDENTIAL_SETTING_KEYS = {
  openai: 'modelCredentials.openai.apiKey',
  anthropic: 'modelCredentials.anthropic.apiKey',
  google: 'modelCredentials.google.apiKey',
  openrouter: 'modelCredentials.openrouter.apiKey',
  ollama: 'modelCredentials.ollama.apiKey'
} as const;
export const LANGUAGE_PACK_TRANSLATE_ON_SYNC_SETTING_KEY = 'languagePack.translateOnSync';
export const OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY = 'operatorConsole.startOnBoot';

export interface BotSettingSummary {
  key: string;
  value: Prisma.JsonValue;
  description?: string | undefined;
  createdAt: Date;
  updatedAt: Date;
}

export class BotSettingsService {
  constructor(private readonly db: PrismaClient = prisma) {}

  async get(key: string): Promise<BotSettingSummary | null> {
    const setting = await this.db.botSetting.findUnique({ where: { key } });
    return setting
      ? {
          key: setting.key,
          value: setting.valueJson,
          description: setting.description ?? undefined,
          createdAt: setting.createdAt,
          updatedAt: setting.updatedAt
        }
      : null;
  }

  async setJson(
    key: string,
    value: Prisma.InputJsonValue,
    description?: string | undefined
  ): Promise<BotSettingSummary> {
    const setting = await this.db.botSetting.upsert({
      where: { key },
      create: {
        key,
        valueJson: value,
        ...(description !== undefined ? { description } : {})
      },
      update: {
        valueJson: value,
        ...(description !== undefined ? { description } : {})
      }
    });
    return {
      key: setting.key,
      value: setting.valueJson,
      description: setting.description ?? undefined,
      createdAt: setting.createdAt,
      updatedAt: setting.updatedAt
    };
  }

  async getBoolean(key: string, defaultValue = false): Promise<boolean> {
    const setting = await this.get(key);
    if (!setting) {
      return defaultValue;
    }
    if (typeof setting.value === 'boolean') {
      return setting.value;
    }
    return defaultValue;
  }

  async setBoolean(
    key: string,
    value: boolean,
    description?: string | undefined
  ): Promise<BotSettingSummary> {
    return this.setJson(key, value, description);
  }

  async getSecret(key: string, config: AppConfig): Promise<string | undefined> {
    const setting = await this.get(key);
    const ref = encryptedSecretRef(setting?.value);
    if (!ref) {
      return undefined;
    }
    return new SecretStore(config).decryptSecretAsync(ref);
  }

  async setSecret(
    key: string,
    value: string,
    config: AppConfig,
    description?: string | undefined
  ): Promise<BotSettingSummary> {
    const encryptedSecretRef = await new SecretStore(config).encryptSecretAsync(value);
    return this.setJson(key, { encryptedSecretRef }, description);
  }
}

function encryptedSecretRef(value: Prisma.JsonValue | undefined): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const ref = (value as Record<string, unknown>).encryptedSecretRef;
  return typeof ref === 'string' && ref ? ref : undefined;
}
