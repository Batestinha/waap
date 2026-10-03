import type { BotPlugin } from '../../platform/pluginRuntime/types';

export function defineOfficialPlugins(plugins: BotPlugin[]): BotPlugin[] {
  const pluginIds = new Set<string>();
  const namespaces = new Set<string>();

  for (const plugin of plugins) {
    const { pluginId, messageNamespace } = plugin.manifest;
    if (pluginIds.has(pluginId)) {
      throw new Error(`Duplicate official plugin id: ${pluginId}`);
    }
    if (namespaces.has(messageNamespace)) {
      throw new Error(`Duplicate official plugin message namespace: ${messageNamespace}`);
    }
    pluginIds.add(pluginId);
    namespaces.add(messageNamespace);
    validateOfficialPluginLanguageCatalog(plugin);
  }

  return plugins;
}

export function validateOfficialPluginLanguageCatalog(plugin: BotPlugin): void {
  const { manifest } = plugin;
  const namespacePrefix = `${manifest.messageNamespace}.`;
  const entries = Object.entries(manifest.defaultMessages);
  if (entries.length === 0) {
    throw new Error(`Official plugin ${manifest.pluginId} must define a default message catalog.`);
  }
  if (!manifest.descriptionKey.startsWith(namespacePrefix)) {
    throw new Error(
      `Official plugin ${manifest.pluginId} descriptionKey must be under ${manifest.messageNamespace}.`
    );
  }
  const description = manifest.defaultMessages[manifest.descriptionKey];
  if (!description?.trim()) {
    throw new Error(`Official plugin ${manifest.pluginId} must provide default message ${manifest.descriptionKey}.`);
  }
  for (const [key, value] of entries) {
    if (!key.startsWith(namespacePrefix)) {
      throw new Error(`Official plugin ${manifest.pluginId} message key ${key} must be under ${manifest.messageNamespace}.`);
    }
    if (!value.trim()) {
      throw new Error(`Official plugin ${manifest.pluginId} message key ${key} must not be empty.`);
    }
  }
}
