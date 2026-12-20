import { z } from 'zod';
import type { PluginManifest } from './manifest';
export * from './configured-text';

const configPath = z.string().regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/);

/** Declarative configuration effects; these never grant a permission to a principal. */
export const pluginConfigurationMetadataSchema = z.object({
  configuredMessages: z.boolean().optional(),
  localizedText: z.boolean().optional(),
  changedActionId: z.string().min(1).optional(),
  profileEnabledOperationId: z.string().min(1).optional(),
  permissionDeclarations: z.array(z.object({
    arrayPath: configPath,
    prefix: z.string().regex(/^[a-z][a-z0-9.-]*\.$/),
    valuePaths: z.array(configPath).min(1).max(8)
  }).strict()).default([])
}).strict();

export type PluginConfigurationMetadata = z.infer<typeof pluginConfigurationMetadataSchema>;

export function validatePluginConfigurationMetadata(
  manifest: Pick<PluginManifest, 'pluginId' | 'configuration' | 'externalActions' | 'consoleOperations'>
): void {
  if (!manifest.configuration) return;
  const metadata = pluginConfigurationMetadataSchema.parse(manifest.configuration);
  if (metadata.changedActionId) {
    const declaration = manifest.externalActions?.find(action => action.actionId === metadata.changedActionId);
    if (!metadata.changedActionId.startsWith(`${manifest.pluginId}.`) ||
      !declaration || declaration.access !== 'mutation' || declaration.binding !== 'account') {
      throw new Error('Configuration changes require an owned, declared account mutation action.');
    }
  }
  if (metadata.profileEnabledOperationId) {
    const declaration = manifest.consoleOperations?.find(operation => operation.operationId === metadata.profileEnabledOperationId);
    if (!metadata.profileEnabledOperationId.startsWith(`${manifest.pluginId}.`) ||
      !declaration || declaration.access !== 'mutation' || declaration.authorization !== 'operator') {
      throw new Error('Profile enablement requires an owned, declared operator mutation operation.');
    }
  }
}

export function pluginConfigurationPermissionActions(metadata: PluginConfigurationMetadata | undefined, config: unknown): string[] {
  const actions = new Set<string>();
  for (const declaration of metadata?.permissionDeclarations ?? []) {
    const rows = valueAt(config, declaration.arrayPath);
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const suffix = declaration.valuePaths.map(path => valueAt(row, path))
        .find(value => typeof value === 'string' && value.trim());
      if (typeof suffix === 'string') actions.add(`${declaration.prefix}${suffix.trim()}`);
    }
  }
  return [...actions];
}

function valueAt(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, part) =>
    current && typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, part)
      ? (current as Record<string, unknown>)[part] : undefined, value);
}
