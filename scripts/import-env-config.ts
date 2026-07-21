#!/usr/bin/env node
import { ConfigRestartRequirement } from '@prisma/client';
import { prisma } from '../src/platform/db/prisma';
import { loadRuntimeEnv } from '../src/platform/config/env';
import { parseAppConfigEnv } from '../src/platform/config/runtimeConfig';
import {
  RUNTIME_BINDING_BOOTSTRAP_KEYS,
  CHAT_ARCHIVE_POLICY_SETTING_KEY,
  runtimeBindingBootstrapConfigFromAppConfig,
  chatArchivePolicyFromAppConfig
} from '../src/platform/config/configModel';
import {
  BotSettingsService,
  LANGUAGE_PACK_TRANSLATE_ON_SYNC_SETTING_KEY,
  OPENAI_API_KEY_SETTING_KEY,
  OPERATOR_CONSOLE_START_ON_BOOT_SETTING_KEY
} from '../src/platform/settings';
import {
  ensureRuntimeBinding,
  ensureWhatsAppAccount,
  ensureWhatsAppSession,
  resolveRuntimeBindingId
} from '../src/platform/tenancy/accountTenant';

async function main(): Promise<void> {
  const loaded = loadRuntimeEnv();
  const config = parseAppConfigEnv(loaded.env);
  const importedAt = new Date();

  const whatsAppAccountId = config.WHATSAPP_ACCOUNT_ID;
  const whatsAppSessionId = config.WHATSAPP_SESSION_ID;
  const runtimeBindingId = resolveRuntimeBindingId(config.RUNTIME_BINDING_ID, whatsAppAccountId);
  await ensureWhatsAppAccount(prisma, whatsAppAccountId);
  if (whatsAppSessionId) {
    await ensureWhatsAppSession(prisma, whatsAppSessionId, whatsAppAccountId);
    await ensureRuntimeBinding(prisma, runtimeBindingId, whatsAppSessionId, whatsAppAccountId);
    await prisma.runtimeBinding.update({
      where: { id: runtimeBindingId },
      data: {
        envFile: loaded.envFile,
        appPort: config.APP_PORT,
        appBaseUrl: config.APP_BASE_URL
      }
    });
    await prisma.runtimeBindingConfig.upsert({
      where: { runtimeBindingId },
      create: {
        runtimeBindingId,
        configJson: runtimeBindingBootstrapConfigFromAppConfig(config),
        restartRequirement: ConfigRestartRequirement.RUNTIME_RESTART,
        importedFromEnvAt: importedAt
      },
      update: {
        configJson: runtimeBindingBootstrapConfigFromAppConfig(config),
        restartRequirement: ConfigRestartRequirement.RUNTIME_RESTART,
        importedFromEnvAt: importedAt
      }
    });
  }

  await prisma.runtimeSetting.upsert({
    where: {
      whatsAppAccountId_key: {
        whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
        key: CHAT_ARCHIVE_POLICY_SETTING_KEY
      }
    },
    create: {
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
      key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
      valueJson: chatArchivePolicyFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this account.',
      importedFromEnvAt: importedAt
    },
    update: {
      valueJson: chatArchivePolicyFromAppConfig(config),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this account.',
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

  console.log(`Imported ${RUNTIME_BINDING_BOOTSTRAP_KEYS.length} runtime-binding bootstrap key(s) from ${loaded.envFile}${whatsAppSessionId ? '.' : ' when a WhatsApp session is configured.'}`);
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
