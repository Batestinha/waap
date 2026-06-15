#!/usr/bin/env node
import { ConfigRestartRequirement } from '@prisma/client';
import { prisma } from '../src/platform/db/prisma';
import { loadRuntimeEnv } from '../src/platform/config/env';
import { parseAppConfigEnv } from '../src/platform/config/runtimeConfig';
import {
  BOT_INSTANCE_BOOTSTRAP_KEYS,
  CHAT_ARCHIVE_POLICY_SETTING_KEY,
  botInstanceBootstrapConfigFromAppConfig,
  chatArchivePolicyFromAppConfig
} from '../src/platform/config/configModel';

async function main(): Promise<void> {
  const loaded = loadRuntimeEnv();
  const config = parseAppConfigEnv(loaded.env);
  const importedAt = new Date();

  await prisma.botInstance.upsert({
    where: { id: config.BOT_INSTANCE_ID },
    create: { id: config.BOT_INSTANCE_ID },
    update: {}
  });

  await prisma.botInstanceConfig.upsert({
    where: { botInstanceId: config.BOT_INSTANCE_ID },
    create: {
      botInstanceId: config.BOT_INSTANCE_ID,
      configJson: botInstanceBootstrapConfigFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.BOT_INSTANCE_RESTART,
      importedFromEnvAt: importedAt
    },
    update: {
      configJson: botInstanceBootstrapConfigFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.BOT_INSTANCE_RESTART,
      importedFromEnvAt: importedAt
    }
  });

  await prisma.runtimeSetting.upsert({
    where: {
      botInstanceId_key: {
        botInstanceId: config.BOT_INSTANCE_ID,
        key: CHAT_ARCHIVE_POLICY_SETTING_KEY
      }
    },
    create: {
      botInstanceId: config.BOT_INSTANCE_ID,
      key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
      valueJson: chatArchivePolicyFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this bot instance.',
      importedFromEnvAt: importedAt
    },
    update: {
      valueJson: chatArchivePolicyFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this bot instance.',
      importedFromEnvAt: importedAt
    }
  });

  console.log(`Imported ${BOT_INSTANCE_BOOTSTRAP_KEYS.length} bot-instance bootstrap key(s) from ${loaded.envFile}.`);
  console.log(`Imported runtime setting: ${CHAT_ARCHIVE_POLICY_SETTING_KEY}.`);
  console.log('Secret/platform bootstrap keys stayed in the environment or configured secret provider.');
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
