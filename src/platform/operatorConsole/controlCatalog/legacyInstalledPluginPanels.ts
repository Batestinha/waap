import type { PluginPackageManifest } from '../../pluginRuntime/manager/pluginPackageManifest';
import { defineControl } from './define';
import type { ControlDescriptor } from './types';

/**
 * Historical adapter: the Events panel the host synthesised for Community Events packages that
 * predate plugin-declared panels (operatorConsole.panels). Retired once no installed version needs it.
 */
export function legacyInstalledPluginPanels(manifest: PluginPackageManifest): ControlDescriptor[] {
  if (manifest.pluginId !== 'official.community-events' || !manifest.consoleOperations.some((operation) =>
    operation.operationId === 'official.community-events.officialEventsForScope' && operation.access === 'read'
  )) {
    return [];
  }
  return [defineControl({
    id: 'plugin.official.community-events.eventsPanel',
    label: 'Events',
    description: 'Published events recorded for this scope.',
    plane: 'plugin-scope-config',
    domain: 'plugin-management',
    section: manifest.name,
    order: 68,
    visibility: 'bot_admin',
    configurable: false,
    storage: { kind: 'internal', reason: 'Scoped events are read from the plugin database; event actions use their audited endpoints.' },
    schema: { type: 'object', properties: {} },
    ui: {
      widget: 'builder',
      builderId: 'official.community-events.events.v1',
      // The shared plugin operation route; event ids travel as query placeholders.
      builderEndpoints: {
        state: '/api/v1/plugins/official.community-events/:scopeId/operations/officialEventsForScope',
        terminate: '/api/v1/plugins/official.community-events/:scopeId/operations/terminateOfficialEvent?eventId=:eventId',
        retryCancellationCleanup: '/api/v1/plugins/official.community-events/:scopeId/operations/retryOfficialEventCancellationCleanup?eventId=:eventId',
        calendarHintReplay: '/api/v1/plugins/official.community-events/:scopeId/operations/replayOfficialEventCalendarHint?eventId=:eventId',
        calendarDisposition: '/api/v1/plugins/official.community-events/:scopeId/operations/setOfficialEventCalendarDisposition?eventId=:eventId',
        calendarOwnership: '/api/v1/plugins/official.community-events/:scopeId/operations/assignOfficialEventCalendarOwnership?eventId=:eventId'
      },
      helpText: 'Published events recorded for this scope.'
    },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditExemptReason: 'Panel rendering is read-only; event actions are audited by their endpoints.',
    relatedCommandIds: ['/event list', '/event edit', '/event cancel'],
    relatedActionIds: []
  })];
}
