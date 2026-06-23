#!/usr/bin/env node
import { ConfigRestartRequirement } from '@prisma/client';
import { prisma } from '../src/platform/db/prisma';
import { loadRuntimeEnv } from '../src/platform/config/env';
import { parseAppConfigEnv } from '../src/platform/config/runtimeConfig';
import {
  BOT_PROFILE_BOOTSTRAP_KEYS,
  CHAT_ARCHIVE_POLICY_SETTING_KEY,
  botProfileBootstrapConfigFromAppConfig,
  chatArchivePolicyFromAppConfig
} from '../src/platform/config/configModel';
import {
  BotSettingsService,
  LANGUAGE_PACK_TRANSLATE_ON_SYNC_SETTING_KEY,
  OPENAI_API_KEY_SETTING_KEY,
  OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY
} from '../src/platform/settings';

async function main(): Promise<void> {
  const loaded = loadRuntimeEnv();
  const config = parseAppConfigEnv(loaded.env);
  const importedAt = new Date();

  await prisma.botAccount.upsert({
    where: { id: config.BOT_ACCOUNT_ID },
    create: { id: config.BOT_ACCOUNT_ID },
    update: {}
  });

  await prisma.botProfile.upsert({
    where: { id: config.BOT_PROFILE_ID },
    create: { id: config.BOT_PROFILE_ID, botAccountId: config.BOT_ACCOUNT_ID },
    update: { botAccountId: config.BOT_ACCOUNT_ID }
  });

  await prisma.botProfileConfig.upsert({
    where: { botProfileId: config.BOT_PROFILE_ID },
    create: {
      botProfileId: config.BOT_PROFILE_ID,
      configJson: botProfileBootstrapConfigFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART,
      importedFromEnvAt: importedAt
    },
    update: {
      configJson: botProfileBootstrapConfigFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.BOT_PROFILE_RESTART,
      importedFromEnvAt: importedAt
    }
  });

  await prisma.runtimeSetting.upsert({
    where: {
      botProfileId_key: {
        botProfileId: config.BOT_PROFILE_ID,
        key: CHAT_ARCHIVE_POLICY_SETTING_KEY
      }
    },
    create: {
      botProfileId: config.BOT_PROFILE_ID,
      key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
      valueJson: chatArchivePolicyFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this bot profile.',
      importedFromEnvAt: importedAt
    },
    update: {
      valueJson: chatArchivePolicyFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this bot profile.',
      importedFromEnvAt: importedAt
    }
  });

  const settings = new BotSettingsService(prisma);
  if (loaded.env.OPENAI_API_KEY) {
    await settings.setSecret(
      OPENAI_API_KEY_SETTING_KEY,
      loaded.env.OPENAI_API_KEY,
      config,
      'OpenAI API key for DB-backed OpenAI integrations.'
    );
  }
  if (loaded.env.LANGUAGE_PACK_TRANSLATE_ON_SYNC !== undefined) {
    await settings.setBoolean(
      LANGUAGE_PACK_TRANSLATE_ON_SYNC_SETTING_KEY,
      parseEnvBoolean(loaded.env.LANGUAGE_PACK_TRANSLATE_ON_SYNC, false),
      'Enable machine translation during language-pack generation by default.'
    );
  }
  await settings.setBoolean(
    OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY,
    parseEnvBoolean(loaded.env.OPERATOR_CONSOLE_START_ON_BOOT, true),
    'Enable the operator console Compose wrapper boot service.'
  );

  console.log(`Imported ${BOT_PROFILE_BOOTSTRAP_KEYS.length} bot-profile bootstrap key(s) from ${loaded.envFile}.`);
  console.log(`Imported runtime setting: ${CHAT_ARCHIVE_POLICY_SETTING_KEY}.`);
  console.log('Imported DB-backed bot settings where env migration values were present.');
  console.log('Platform bootstrap keys stayed in the environment or configured secret provider.');
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

function parseEnvBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}
