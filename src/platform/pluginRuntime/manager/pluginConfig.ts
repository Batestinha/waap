import { prisma } from '../../db/prisma';
import { UnitResolver } from '../../governance/units/unitResolver';
import { createJobQueue, enqueuePluginJob } from '../../jobs/queue';
import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginManagerOptions } from './pluginManager';
import { type PluginLoadPolicy } from './pluginTrust';

export function pluginManagerOptionsFromConfig(config: AppConfig): PluginManagerOptions {
  return {
    async enqueueProfileConfigurationChange(pluginId, profileId, jobName = 'profile.configuration.changed') {
      const queue = createJobQueue(config);
      try {
        const chats = await new UnitResolver(prisma, config.RUNTIME_BINDING_ID).actingChats();
        const scheduled = new Set<string>();
        for (const chat of chats) {
          if (!chat.unitId || chat.botProfileId !== profileId || scheduled.has(chat.unitId)) continue;
          await enqueuePluginJob(queue, { pluginId, unitId: chat.unitId, groupWid: chat.chatId, jobName, payload: { profileId } });
          scheduled.add(chat.unitId);
        }
      } finally { await queue.close(); }
    },
    installDir: config.PLUGIN_INSTALL_DIR,
    pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
    registryIndexPaths: config.PLUGIN_SOURCE_INDEX_PATHS,
    allowSideload: true,
    allowLocalDev: config.PLUGIN_ALLOW_LOCAL_DEV,
    allowUnverifiedLoad: true,
    maxPackageBytes: config.PLUGIN_MAX_PACKAGE_BYTES,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
  };
}

export function pluginLoadPolicyFromConfig(config: AppConfig): PluginLoadPolicy {
  return {
    allowLocalDev: config.PLUGIN_ALLOW_LOCAL_DEV,
    allowUnverifiedLoad: true
  };
}
