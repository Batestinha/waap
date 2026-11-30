import type { PluginPackageManifest } from '../../pluginRuntime/manager/pluginPackageManifest';
import { defineControl } from './define';
import type { ControlDescriptor } from './types';
import type { OperatorConsolePluginPanel } from '../../pluginRuntime/manager/pluginOperatorConsoleMetadata';
import { legacyInstalledPluginPanels } from './legacyInstalledPluginPanels';

// Panels are not config paths. Plugins declare them (operatorConsole.panels); packages released
// before that keep the host's historical panel through the legacy adapter.
export function installedPluginPanelDescriptors(manifest: PluginPackageManifest): ControlDescriptor[] {
  // Gallery upload permissions are rendered alongside the account binding.
  const operations = (manifest.operationPermissions ?? []).filter(operation => operation.action !== 'piwigo-gallery.upload');
  const permissions = operations.length ? [defineControl({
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
  const declared = manifest.operatorConsole.panels ?? [];
  const panels = declared.length
    ? declared
      .filter((panel) => manifest.consoleOperations.some((operation) =>
        operation.operationId === `${manifest.pluginId}.${panel.stateOperation}` && operation.access === 'read'))
      .map((panel) => declaredPanelDescriptor(manifest, panel))
    : legacyInstalledPluginPanels(manifest);
  return [...permissions, ...panels];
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
