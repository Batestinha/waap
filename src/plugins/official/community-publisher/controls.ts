import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';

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
    id: `plugin.official.community-publisher.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Community Publisher',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.community-publisher', path },
    schema,
    ui,
    restartRequirement: 'NO_RESTART',
    dangerous,
    confirmation: dangerous ? { required: true, message: 'This changes where delegated users can publish announcements.' } : undefined,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/pub config', '/publish poll', '/publish event', '/publish text'],
    relatedActionIds: []
  });
}

export const communityPublisherControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable delegated community announcement publishing in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('announcementGroupWid', 'Announcement group', 'WhatsApp group id used for delegated announcements.', 20, { type: 'string' }, { widget: 'text' }, true),
  control('allowMentions', 'Mention publishing', 'Allow bot mentions in managed groups to request publication.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('attribution', 'Attribution', 'Where to place caller attribution.', 40, { type: 'enum', enum: [{ value: 'prefix', label: 'Prefix' }, { value: 'footer', label: 'Footer' }] }, { widget: 'select' }),
  control('defaultTimezone', 'Default timezone', 'Timezone used for event commands when timezone is omitted.', 50, { type: 'string' }, { widget: 'text' }),
  control('limits.maxPollOptions', 'Max poll options', 'Maximum poll option count.', 60, { type: 'number', min: 2, max: 12 }, { widget: 'number' }),
  control('limits.maxQuestionLength', 'Max poll question', 'Maximum attributed poll question length.', 70, { type: 'number', min: 1, max: 1000 }, { widget: 'number' }),
  control('limits.maxTextLength', 'Max text length', 'Maximum attributed text announcement length.', 80, { type: 'number', min: 1, max: 5000 }, { widget: 'number' }),
  control('limits.maxEventTitleLength', 'Max event title', 'Maximum event title length.', 90, { type: 'number', min: 1, max: 300 }, { widget: 'number' }),
  control('limits.maxDescriptionLength', 'Max event description', 'Maximum event description length.', 100, { type: 'number', min: 1, max: 5000 }, { widget: 'number' }),
  control('limits.maxLocationLength', 'Max event location', 'Maximum event location length.', 110, { type: 'number', min: 1, max: 500 }, { widget: 'number' })
];
