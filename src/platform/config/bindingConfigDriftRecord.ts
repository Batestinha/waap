import type { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../logging/logger';
import {
  bindingConfigDrift,
  bindingConfigDriftMessage,
  bindingConfigDriftSettingKey,
  CONSOLE_ONLY_DRIFT_KEYS
} from './bindingConfigDrift';

export interface BindingConfigDriftFlag {
  keys: string[];
  detectedAt: string;
}

/**
 * Startup check of a runtime against its RuntimeBindingConfig row. A broker recovery never passes the
 * console's refusal, so the runtime itself reports drift: an error log, an audit row, and a BotSetting
 * flag the console shows on the account card. A clean start clears the flag. Never blocks startup.
 */
export async function recordBindingConfigDrift(
  db: Pick<PrismaClient, 'runtimeBindingConfig' | 'botSetting' | 'auditLog'>,
  runtimeBindingId: string,
  env: Readonly<Record<string, string | undefined>>,
  now: () => Date = () => new Date()
): Promise<string[]> {
  try {
    const row = await db.runtimeBindingConfig.findUnique({ where: { runtimeBindingId }, select: { configJson: true } });
    const keys = bindingConfigDrift(env, row?.configJson, { skip: CONSOLE_ONLY_DRIFT_KEYS });
    const settingKey = bindingConfigDriftSettingKey(runtimeBindingId);
    if (!keys.length) {
      await db.botSetting.deleteMany({ where: { key: settingKey } });
      return [];
    }
    const flag: BindingConfigDriftFlag = { keys, detectedAt: now().toISOString() };
    logger.error({ runtimeBindingId, keys }, bindingConfigDriftMessage(runtimeBindingId, keys));
    await db.botSetting.upsert({
      where: { key: settingKey },
      create: { key: settingKey, valueJson: flag as unknown as Prisma.InputJsonValue },
      update: { valueJson: flag as unknown as Prisma.InputJsonValue }
    });
    await db.auditLog.create({
      data: {
        action: 'runtime.binding_config_drift',
        targetJson: { runtimeBindingId, keys } as Prisma.InputJsonValue,
        metadataJson: { source: 'account-runtime-startup' } as Prisma.InputJsonValue
      }
    });
    return keys;
  } catch (error) {
    logger.warn({ runtimeBindingId, err: error }, 'Runtime binding config drift check failed');
    return [];
  }
}
