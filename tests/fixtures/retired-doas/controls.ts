import { defineControl } from '../../../src/platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../src/platform/operatorConsole/controlCatalog/types';
import { DOAS_PLUGIN_ID } from './manifest';

function control(path: string, label: string, description: string, order: number, schema: ControlSchemaMetadata, ui: ControlUiHint): ControlDescriptor {
  const dangerous = path === 'fanout.enabled' || path === 'fanout.requireExplicitFlag';
  return defineControl({
    id: `plugin.official.doas.${path}`,
    label,
    description,
    plane: 'plugin-profile-config',
    domain: 'official-plugin-settings',
    section: 'Do As',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-profile-config', pluginId: DOAS_PLUGIN_ID, path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous,
    ...(dangerous
      ? {
          confirmation: {
            required: true,
            message: 'Changing community fan-out can apply admin actions across multiple groups.'
          }
        }
      : {}),
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/doas status'],
    relatedActionIds: []
  });
}

export const doasControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable bot-mediated admin actions in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('requireConfirmForHighRisk', 'Confirm high risk', 'Require --confirm for high-risk do-as actions.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  control('fanout.enabled', 'Fan-out', 'Allow do-as actions to fan out across community child groups.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('fanout.requireExplicitFlag', 'Explicit fan-out flag', 'Require --fanout before applying actions across community child groups.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('fanout.maxTargets', 'Max fan-out targets', 'Maximum groups a single fan-out command may target.', 50, { type: 'number', unit: 'items', min: 1, max: 250 }, { widget: 'number' }),
  control('fanout.includeParentByDefault', 'Include parent', 'Include the community parent group for child fan-out requests.', 60, { type: 'boolean' }, { widget: 'toggle' })
];
