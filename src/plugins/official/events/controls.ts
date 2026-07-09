import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';

function control(
  path: string,
  label: string,
  description: string,
  order: number,
  schema: ControlSchemaMetadata,
  ui: ControlUiHint,
  configurable = true
): ControlDescriptor {
  return defineControl({
    id: `plugin.official.events.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Events',
    order,
    visibility: 'bot_admin',
    configurable,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.events', path },
    schema,
    ui,
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/event'],
    relatedActionIds: []
  });
}

export const eventsControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable guided event creation in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('timezone', 'Timezone', 'IANA timezone used when users enter event date and time without an offset.', 20, { type: 'string' }, { widget: 'text' }),
  control('announcementGroupWid', 'Announcement group override', 'Optional WhatsApp group id that receives event polls instead of the default community announcement group.', 30, { type: 'string' }, { widget: 'entity-picker', label: 'Group' }),
  control('calendar.enabled', 'Calendar export', 'Write a scoped .ics export for event subscribers.', 40, { type: 'boolean' }, {
    widget: 'toggle',
    builderId: 'official.events.calendar-subscription.v1',
    builderEndpoints: {
      state: '/api/v1/plugins/official.events/calendar/:scopeId',
      configureFunnel: '/api/v1/plugins/official.events/calendar/:scopeId/funnel',
      rotateToken: '/api/v1/plugins/official.events/calendar/:scopeId/token'
    }
  }),
  control('calendar.directory', 'Calendar directory', 'Relative export directory under the events plugin data directory.', 50, { type: 'string', format: 'path' }, { widget: 'path' }),
  control('eventProfiles', 'Event profiles', 'Event profile definitions managed by the event profile builder.', 60, { type: 'array', items: { type: 'object' } }, { widget: 'builder', builderId: 'official.events.event-profiles.v1' }),
  control('adoption', 'Adopt existing event', 'Adopt an existing WhatsApp poll or event group into official.events lifecycle management.', 70, { type: 'object', properties: {} }, {
    widget: 'builder',
    builderId: 'official.events.adoption.v1',
    builderEndpoints: {
      options: '/api/v1/plugins/official.events/adoptions/:scopeId/options',
      adopt: '/api/v1/plugins/official.events/adoptions'
    },
    hideWhenBuilderMounted: true
  }, false),
  control('cleanup.retryDelaysMinutes', 'Cleanup retry delays', 'Retry delays, in minutes, for subgroup transcript capture or deletion failures.', 80, { type: 'array', items: { type: 'number' } }, { widget: 'number' }),
  control('cleanup.lastFailureMessage', 'Cleanup failure', 'Most recent subgroup transcript capture or deletion failure.', 90, { type: 'string' }, { widget: 'text' }, false),
  control('cleanup.lastFailureAt', 'Cleanup failure time', 'ISO timestamp for the most recent subgroup cleanup failure.', 100, { type: 'string' }, { widget: 'text' }, false)
];
