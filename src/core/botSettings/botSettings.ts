import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';

export const BOT_SETTING_KEYS = {
  communityInheritanceEnabled: 'groups.communityInheritance.enabled'
} as const;

export const BOT_SETTING_DEFAULTS = {
  [BOT_SETTING_KEYS.communityInheritanceEnabled]: false
} as const;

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

  async isCommunityInheritanceEnabled(): Promise<boolean> {
    return this.getBoolean(
      BOT_SETTING_KEYS.communityInheritanceEnabled,
      BOT_SETTING_DEFAULTS[BOT_SETTING_KEYS.communityInheritanceEnabled]
    );
  }

  async setCommunityInheritanceEnabled(value: boolean): Promise<BotSettingSummary> {
    return this.setBoolean(
      BOT_SETTING_KEYS.communityInheritanceEnabled,
      value,
      'Enables WhatsApp Community metadata to influence group scope inheritance.'
    );
  }
}
