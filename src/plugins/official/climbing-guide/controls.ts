import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';
import { CLIMBING_GUIDE_PLUGIN_ID } from './manifest';

function control(
  path: string,
  label: string,
  description: string,
  order: number,
  schema: ControlSchemaMetadata,
  ui: ControlUiHint,
  dangerous = false
): ControlDescriptor {
  return defineControl({
    id: `plugin.${CLIMBING_GUIDE_PLUGIN_ID}.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Climbing Guide',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: CLIMBING_GUIDE_PLUGIN_ID, path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous,
    confirmation: dangerous ? { required: true, message: 'This changes climbing catalog import behavior.' } : undefined,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/crag status', '/crag search', '/route search', '/crag import', '/crag import-url'],
    relatedActionIds: []
  });
}

export const climbingGuideControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable climbing guide catalog commands in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('maxResults', 'Max results', 'Maximum search results returned in chat.', 20, { type: 'number', min: 1, max: 20 }, { widget: 'number' }),
  control('showCoordinates', 'Show coordinates', 'Include coordinates in crag detail responses.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('attributionFooter', 'Attribution footer', 'Append source attribution when imported data has attribution.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('allowOnlineImports', 'Online imports', 'Allow importing climbing-guide JSON documents from HTTPS URLs.', 50, { type: 'boolean' }, { widget: 'toggle' }, true),
  control('maxImportBytes', 'Max import size', 'Maximum JSON import document size.', 60, { type: 'number', unit: 'bytes', min: 1024, max: 5 * 1024 * 1024 }, { widget: 'number' })
];
