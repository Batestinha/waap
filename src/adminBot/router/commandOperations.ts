import type { RegisteredCommand } from './commandRouter';
import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import { DEFAULT_PERMISSION_ACTIONS } from '../../platform/governance/authz/permissions';

export function commandOperationId(command: RegisteredCommand, manifest?: PluginManifest): string {
  const permission = manifest?.operationPermissions?.find(operation => operation.action === command.metadata.permission);
  if (permission) return permission.id;
  const subcommand = command.subcommand === '*' ? '' : '.' + command.subcommand;
  return (command.metadata.pluginId ?? 'core') + '.command.' + command.namespace + subcommand;
}

export function assertCommandOperationCoverage(commands: RegisteredCommand[], manifests: PluginManifest[]): void {
  const strict = new Map(manifests.filter(manifest => manifest.operationCatalogVersion === 1)
    .map(manifest => [manifest.pluginId, manifest]));
  const errors: string[] = [];
  for (const command of commands) {
    const manifest = command.metadata.pluginId ? strict.get(command.metadata.pluginId) : undefined;
    if (!manifest || command.dynamicAliasOwner) continue;
    const route = command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
    if (!manifest.commands.includes(route) || !command.metadata.help || !command.metadata.help.descriptionKey) {
      errors.push(`${manifest.pluginId} ${route} requires a declared route and localized operation description`);
    }
    const action = command.metadata.permission;
    if (action && !manifest.requiredPermissions.includes(action)
        && !(DEFAULT_PERMISSION_ACTIONS as readonly string[]).includes(action)) {
      errors.push(`${manifest.pluginId} ${route} uses an undeclared permission ${action}`);
    }
  }
  if (errors.length) throw new Error('Command operation coverage is stale:\n' + errors.join('\n'));
}
