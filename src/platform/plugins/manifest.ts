import type { z } from 'zod';
import type { MessageCatalog } from '../../core/i18n';
import { isSemver, isSemverRange } from './semver';

export type PluginKind = 'managed_group';

export interface PluginDependency {
  pluginId: string;
  versionRange: string;
  optional?: boolean | undefined;
}

export interface PluginPackageMetadata {
  name: string;
  description: string;
  entrypoint: string;
  checksumSha256?: string | undefined;
  sourceUri?: string | undefined;
}

export interface PluginManifest {
  pluginId: string;
  kind: PluginKind;
  version: string;
  coreApiRange: string;
  messageNamespace: string;
  descriptionKey: string;
  defaultMessages: MessageCatalog;
  commands: string[];
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  configSchema: z.ZodTypeAny;
  dangerousActions: string[];
  backgroundJobs: string[];
  dependencies?: PluginDependency[] | undefined;
  package?: PluginPackageMetadata | undefined;
  dataVersion?: string | undefined;
}

export function validatePluginManifest(manifest: PluginManifest): PluginManifest {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(manifest.pluginId)) {
    throw new Error(`Invalid pluginId: ${manifest.pluginId}`);
  }
  if (!isSemver(manifest.version)) {
    throw new Error(`Invalid plugin version for ${manifest.pluginId}: ${manifest.version}`);
  }
  if (!isSemverRange(manifest.coreApiRange)) {
    throw new Error(`Invalid coreApiRange for ${manifest.pluginId}: ${manifest.coreApiRange}`);
  }
  if (manifest.kind !== 'managed_group') {
    throw new Error(`Invalid plugin kind: ${manifest.kind}`);
  }
  if (manifest.commands.length === 0) {
    throw new Error(`Plugin ${manifest.pluginId} must declare at least one command.`);
  }
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(manifest.messageNamespace)) {
    throw new Error(`Invalid plugin message namespace: ${manifest.messageNamespace}`);
  }
  if (!manifest.defaultMessages[manifest.descriptionKey]) {
    throw new Error(`Plugin ${manifest.pluginId} must provide default message ${manifest.descriptionKey}.`);
  }
  for (const dependency of manifest.dependencies ?? []) {
    if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(dependency.pluginId)) {
      throw new Error(`Invalid dependency pluginId for ${manifest.pluginId}: ${dependency.pluginId}`);
    }
    if (!isSemverRange(dependency.versionRange)) {
      throw new Error(`Invalid dependency range for ${manifest.pluginId}: ${dependency.pluginId}@${dependency.versionRange}`);
    }
  }
  return manifest;
}
