import type { PluginPackageManifest } from '../../pluginRuntime/manager/pluginPackageManifest';
import { defineControl } from './define';
import type { ControlDescriptor } from './types';
import type { OperatorConsolePluginPanel } from '../../pluginRuntime/manager/pluginOperatorConsoleMetadata';

/** The one place a plugin's permissions are managed, bundled or installed. */
export function operationPermissionDescriptors(manifest: Pick<PluginPackageManifest, 'pluginId'> & { operationPermissions?: readonly object[] | undefined }): ControlDescriptor[] {
  const operations = [...manifest.operationPermissions ?? []];
  return operations.length ? [defineControl({
    id: `plugin.${manifest.pluginId}.operationPermissions`, label: 'Permissions',
    description: 'Choose who may use each operation.',
    plane: 'plugin-scope-config', domain: 'plugin-management', section: 'Permissions',
    order: 80, visibility: 'bot_admin', configurable: false,
    storage: { kind: 'internal', reason: 'Uses the shared permission management action.' },
    schema: { type: 'array', items: { type: 'object', properties: {} } },
    defaultValue: operations,
    ui: { widget: 'builder', builderId: 'generic.operation-permissions.v1' },
    restartRequirement: 'NO_RESTART', dangerous: false, sensitivity: { sensitive: false, redact: 'none' },
    auditExemptReason: 'Changes use the audited permission reconciliation action.',
    relatedCommandIds: [], relatedActionIds: []
  })] : [];
}

// Panels are not config paths: plugins declare them (operatorConsole.panels).
export function installedPluginPanelDescriptors(manifest: PluginPackageManifest): ControlDescriptor[] {
  const panels = (manifest.operatorConsole.panels ?? [])
    .filter((panel) => manifest.consoleOperations.some((operation) =>
      operation.operationId === `${manifest.pluginId}.${panel.stateOperation}` && operation.access === 'read'))
    .map((panel) => declaredPanelDescriptor(manifest, panel));
  if (manifest.roles.length) panels.push(defineControl({
    id: `plugin.${manifest.pluginId}.peopleAndRoles`, label: 'People and roles',
    description: 'View WhatsApp membership and delegate roles in these Shared Settings.',
    plane: 'plugin-scope-config', domain: 'plugin-management', section: 'People and roles',
    order: 70, visibility: 'bot_admin', configurable: false,
    storage: { kind: 'internal', reason: 'Reads WhatsApp membership and updates audited role assignments.' },
    schema: { type: 'array', items: { type: 'object', properties: {} } },
    ui: { widget: 'builder', builderId: 'generic.plugin-roles.v1' },
    restartRequirement: 'NO_RESTART', dangerous: false, sensitivity: { sensitive: false, redact: 'none' },
    auditExemptReason: 'Delegation is audited by the permission actions.',
    relatedCommandIds: [], relatedActionIds: ['permission.grant', 'permission.revoke']
  }));
  return [...operationPermissionDescriptors(manifest), ...panels];
}

/** A panel the plugin declared in its manifest, rendered by its builder on the shared operation route. */
function declaredPanelDescriptor(manifest: PluginPackageManifest, panel: OperatorConsolePluginPanel): ControlDescriptor {
  return defineControl({
    id: `plugin.${manifest.pluginId}.${panel.id}`,
    label: panel.label,
    description: panel.description,
    plane: 'plugin-scope-config',
    domain: 'plugin-management',
    section: panel.section ?? manifest.name,
    order: panel.order,
    visibility: 'bot_admin',
    configurable: false,
    storage: { kind: 'internal', reason: 'The plugin reads and changes this panel through its declared console operations.' },
    schema: { type: 'object', properties: {} },
    ui: {
      widget: 'builder',
      builderId: panel.builderId,
      builderEndpoints: { ...panel.builderEndpoints },
      ...(panel.helpText ? { helpText: panel.helpText } : {})
    },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditExemptReason: 'Panel rendering is read-only; its actions are audited by the plugin operations they call.',
    relatedCommandIds: [...panel.relatedCommandIds],
    relatedActionIds: []
  });
}
