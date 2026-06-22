import { defineControl } from './define';
import type { ControlDescriptor } from './types';
import type {
  OperatorConsolePluginControl,
  PluginOperatorConsoleMetadata
} from '../../pluginRuntime/manager/pluginOperatorConsoleMetadata';

export function pluginPackageControlDescriptors(input: {
  pluginId: string;
  pluginName: string;
  operatorConsole: PluginOperatorConsoleMetadata;
}): ControlDescriptor[] {
  return input.operatorConsole.controls.map((control) =>
    pluginPackageControlDescriptor(input.pluginId, input.pluginName, control)
  );
}

function pluginPackageControlDescriptor(
  pluginId: string,
  pluginName: string,
  control: OperatorConsolePluginControl
): ControlDescriptor {
  const effectivePluginId = control.pluginId ?? pluginId;
  return defineControl({
    id: control.id ?? `plugin.${effectivePluginId}.${control.path}`,
    label: control.label,
    description: control.description,
    plane: 'plugin-scope-config',
    domain: effectivePluginId.startsWith('official.') ? 'official-plugin-settings' : 'plugin-settings',
    section: control.section ?? pluginName,
    order: control.order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: effectivePluginId, path: control.path },
    schema: control.schema,
    ui: control.ui,
    restartRequirement: 'NO_RESTART',
    dangerous: control.dangerous,
    confirmation: control.confirmation,
    sensitivity: control.sensitivity,
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: control.relatedCommandIds,
    relatedActionIds: control.relatedActionIds
  });
}
