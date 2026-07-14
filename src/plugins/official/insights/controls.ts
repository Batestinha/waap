import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';

function control(path: string, label: string, description: string, order: number, schema: ControlSchemaMetadata, ui: ControlUiHint, dangerous = false): ControlDescriptor {
  return defineControl({
    id: `plugin.official.insights.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Insights',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.insights', path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous,
    confirmation: dangerous ? { required: true, message: 'This setting changes analytics privacy behavior.' } : undefined,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/stats config', '/report config'],
    relatedActionIds: []
  });
}

export const insightsControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable insights collection in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('collect.messages', 'Collect messages', 'Collect message event counters.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  control('collect.participants', 'Collect participants', 'Collect participant event counters.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('collect.perUserActivity', 'Per-user activity', 'Collect per-user activity metrics.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('privacy.storeMessageText', 'Store message text', 'Store raw message text for insights. This has privacy impact.', 50, { type: 'boolean' }, { widget: 'toggle' }, true),
  control('privacy.hashUserIds', 'Hash user IDs', 'Hash user identifiers in analytics outputs.', 60, { type: 'boolean' }, { widget: 'toggle' }),
  control('reports.weeklyEnabled', 'Weekly report', 'Enable weekly reports.', 70, { type: 'boolean' }, { widget: 'toggle' }),
  control('reports.weeklyDay', 'Weekly day', 'Day of week for weekly report.', 80, { type: 'enum', enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((value) => ({ value, label: value.toUpperCase() })) }, { widget: 'select' }),
  control('reports.weeklyTime', 'Weekly time', 'Local time for weekly report.', 90, { type: 'string' }, { widget: 'text' })
];
