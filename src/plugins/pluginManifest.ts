import type { z } from 'zod';

export type PluginKind = 'managed_group';

export interface PluginManifest {
  pluginId: string;
  kind: PluginKind;
  version: string;
  description: string;
  commands: string[];
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  configSchema: z.ZodTypeAny;
  dangerousActions: string[];
  backgroundJobs: string[];
}

export function validatePluginManifest(manifest: PluginManifest): PluginManifest {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(manifest.pluginId)) {
    throw new Error(`Invalid pluginId: ${manifest.pluginId}`);
  }
  if (manifest.kind !== 'managed_group') {
    throw new Error(`Invalid plugin kind: ${manifest.kind}`);
  }
  if (manifest.commands.length === 0) {
    throw new Error(`Plugin ${manifest.pluginId} must declare at least one command.`);
  }
  return manifest;
}
