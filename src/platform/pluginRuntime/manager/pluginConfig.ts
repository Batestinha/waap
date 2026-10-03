import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginManagerOptions } from './pluginManager';
import { type PluginLoadPolicy } from './pluginTrust';

export function pluginManagerOptionsFromConfig(config: AppConfig): PluginManagerOptions {
  return {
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
