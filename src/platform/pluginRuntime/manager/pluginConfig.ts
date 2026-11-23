import { createJobQueue, enqueuePluginJob } from '../../jobs/queue';
import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginManagerOptions } from './pluginManager';
import { type PluginLoadPolicy } from './pluginTrust';

export function pluginManagerOptionsFromConfig(config: AppConfig): PluginManagerOptions {
  return {
    async enqueueScopeConfigurationChange(pluginId, scopeId, jobName = 'scope.configuration.changed') {
      const queue = createJobQueue(config);
      try {
        await enqueuePluginJob(queue, { pluginId, scopeId, jobName, payload: {} });
      } finally { await queue.close(); }
    },
    installDir: config.PLUGIN_INSTALL_DIR,
    pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
    registryIndexPaths: config.PLUGIN_REGISTRY_INDEX_PATHS,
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
