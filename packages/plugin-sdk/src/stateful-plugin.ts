import type { PluginCommandContext } from './command-plugin';
import type { PluginManifest } from './manifest';
import type { PluginDataStore } from './data-store';
import type { PluginFlowEngine } from './flow-engine';
import type { TranslateFn } from './i18n';

export interface PluginStateContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  pluginId?: string | undefined;
  manifest?: PluginManifest | undefined;
  dataStore?: PluginDataStore | undefined;
  configFor?(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
}

export interface StatefulPluginCommandContext extends PluginCommandContext, PluginStateContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  flowEngine: PluginFlowEngine;
  i18n: PluginCommandContext['i18n'] & {
    translatorForIdentity(identityId: string, scopeId?: string): Promise<TranslateFn>;
  };
}

/** Validate only the capabilities used by a plugin's stateful operations. */
export function requirePluginStateContext(context: PluginStateContext): {
  pluginId: string;
  manifest: PluginManifest;
  dataStore: PluginDataStore;
  configFor: NonNullable<PluginStateContext['configFor']>;
} {
  if (!context.pluginId || !context.manifest || !context.dataStore || !context.configFor) {
    throw new Error('Plugin commands require plugin-owned state and configuration capabilities.');
  }
  return { pluginId: context.pluginId, manifest: context.manifest, dataStore: context.dataStore, configFor: context.configFor };
}
