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
  control('eventProfiles', 'Event profiles', 'Event profile definitions managed by the event profile builder.', 60, { type: 'array', items: { type: 'object' } }, {
    widget: 'builder',
    builderId: 'official.events.event-profiles.v1',
    builderEndpoints: {
      options: '/api/v1/plugins/official.events/profiles/:scopeId/options',
      calendarState: '/api/v1/plugins/official.events/calendar/:scopeId/:calendarId',
      configureFunnel: '/api/v1/plugins/official.events/calendar/:scopeId/:calendarId/funnel',
      rotateToken: '/api/v1/plugins/official.events/calendar/:scopeId/:calendarId/token'
    }
  }),
  control('calendars', 'Event calendars', 'Reusable calendar export resources managed by the event profile builder.', 65, { type: 'array', items: { type: 'object' } }, {
    widget: 'builder',
    builderId: 'official.events.event-profiles.v1',
    hideWhenBuilderMounted: true
  }),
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
