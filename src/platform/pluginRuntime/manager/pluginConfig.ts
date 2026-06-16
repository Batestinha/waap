import type { AppConfig } from '../../config/runtimeConfig';
import type { PluginManagerOptions } from './pluginManager';
import { parseTrustedPublicKeys, type PluginLoadPolicy } from './pluginTrust';

export function pluginManagerOptionsFromConfig(config: AppConfig): PluginManagerOptions {
  return {
    installDir: config.PLUGIN_INSTALL_DIR,
    registryIndexPaths: config.PLUGIN_REGISTRY_INDEX_PATHS,
    allowSideload: config.PLUGIN_ALLOW_SIDELOAD,
    allowLocalDev: config.PLUGIN_ALLOW_LOCAL_DEV,
    allowUnverifiedLoad: config.PLUGIN_ALLOW_UNVERIFIED_LOAD,
    maxPackageBytes: config.PLUGIN_MAX_PACKAGE_BYTES,
    trustedPublicKeysJson: config.PLUGIN_TRUSTED_PUBLIC_KEYS_JSON,
    botInstanceId: config.BOT_INSTANCE_ID
  };
}

export function pluginLoadPolicyFromConfig(config: AppConfig): PluginLoadPolicy {
  return {
    allowLocalDev: config.PLUGIN_ALLOW_LOCAL_DEV,
    allowUnverifiedLoad: config.PLUGIN_ALLOW_UNVERIFIED_LOAD,
    trustedPublicKeys: parseTrustedPublicKeys(config.PLUGIN_TRUSTED_PUBLIC_KEYS_JSON)
  };
}
