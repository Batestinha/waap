import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';

function control(path: string, label: string, description: string, order: number, schema: ControlSchemaMetadata, ui: ControlUiHint): ControlDescriptor {
  return defineControl({
    id: `plugin.official.scheduler-announcements.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Scheduler Announcements',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.scheduler-announcements', path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/schedule config', '/announce config', '/quiet-hours config'],
    relatedActionIds: []
  });
}

export const schedulerAnnouncementsControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable scheduled announcements in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('timezone', 'Timezone', 'IANA timezone used by schedules.', 20, { type: 'string', format: 'timezone' }, { widget: 'select' }),
  control('quietHours.enabled', 'Quiet hours', 'Suppress announcements during quiet hours.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('quietHours.start', 'Quiet start', 'Quiet-hours start time.', 40, { type: 'string' }, { widget: 'text' }),
  control('quietHours.end', 'Quiet end', 'Quiet-hours end time.', 50, { type: 'string' }, { widget: 'text' }),
  control('quietHours.lockGroup', 'Lock during quiet hours', 'Lock group messaging during quiet hours.', 60, { type: 'boolean' }, { widget: 'toggle' }),
  control('limits.maxSchedulesPerScope', 'Max schedules', 'Maximum schedules allowed per scope.', 70, { type: 'number', unit: 'items', min: 1, max: 10000 }, { widget: 'number' }),
  control('limits.maxMessageLength', 'Max message length', 'Maximum announcement message length.', 80, { type: 'number', unit: 'items', min: 1, max: 100000 }, { widget: 'number' })
];
