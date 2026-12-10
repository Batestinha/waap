import { describe, expect, it } from 'vitest';
import { pluginPackageManifestSchema, pluginPanelProblems } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { installedPluginPanelDescriptors } from '../src/platform/operatorConsole/controlCatalog/installedPluginPanels';

const operations = [
  { operationId: 'vendor.events.eventsForScope', access: 'read', authorization: 'operator', description: 'List events' },
  { operationId: 'vendor.events.terminate', access: 'mutation', authorization: 'operator', description: 'End an event' }
];
const panel = {
  id: 'eventsPanel', label: 'Events', description: 'Published events.', order: 68,
  builderId: 'vendor.events.events.v1', stateOperation: 'eventsForScope',
  builderEndpoints: {
    state: '/api/v1/plugins/vendor.events/:scopeId/operations/eventsForScope',
    terminate: '/api/v1/plugins/vendor.events/:scopeId/operations/terminate?eventId=:eventId'
  },
  relatedCommandIds: ['/event list']
};
function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2, pluginId: 'vendor.events', name: 'Vendor Events', description: 'Events.', author: { name: 'Vendor' },
    kind: 'managed_group', version: '1.0.0', coreApiRange: '>=0.3.0', entrypoint: 'dist/index.js',
    messageNamespace: 'vendor.events', descriptionKey: 'vendor.events.description', commands: ['/event list'],
    eventSubscriptions: [], requiredPermissions: [], requiredBotCapabilities: [], dangerousActions: [], backgroundJobs: [],
    cancellation: { workflows: [] }, dependencies: [], dataVersion: '1', consoleOperations: operations,
    operatorConsole: { panels: [panel] }, ...overrides
  };
}

describe('plugin-declared console panels', () => {
  it('limits contextual tools to owned panels and summaries to owned read operations', () => {
    const tool = { id: 'events', label: 'Events', targets: ['community'], panelIds: ['eventsPanel'] };
    const catalog = { panels: [panel], tools: [tool], workQueues: [{ id: 'pending', label: 'Pending events', stateOperation: 'eventsForScope', toolId: 'events' }] };
    expect(pluginPackageManifestSchema.parse(manifest({ operatorConsole: catalog })).operatorConsole.tools).toEqual([tool]);
    for (const change of [{ panelIds: ['foreignPanel'] }, { panelIds: ['eventsPanel', 'eventsPanel'] }, { targets: ['arbitrary'] }]) {
      expect(() => pluginPackageManifestSchema.parse(manifest({ operatorConsole: { ...catalog, tools: [{ ...tool, ...change }] } }))).toThrow();
    }
    expect(() => pluginPackageManifestSchema.parse(manifest({ operatorConsole: { ...catalog,
      historicalRelationships: [{ id: 'former', label: 'Former', stateOperation: 'terminate' }] } }))).toThrow();
  });
  it('accepts a panel that only uses its own builder and declared operations, and renders it generically', () => {
    const parsed = pluginPackageManifestSchema.parse(manifest());
    const [descriptor] = installedPluginPanelDescriptors(parsed as never);
    expect(descriptor).toMatchObject({
      id: 'plugin.vendor.events.eventsPanel', label: 'Events', section: 'Vendor Events', order: 68, configurable: false,
      ui: { widget: 'builder', builderId: 'vendor.events.events.v1', builderEndpoints: panel.builderEndpoints },
      relatedCommandIds: ['/event list']
    });
  });

  it("refuses another plugin's builder, foreign routes, undeclared operations and a mutating state", () => {
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations }, { ...panel, builderId: 'other.plugin.events.v1' }))
      .toEqual([expect.stringContaining('outside vendor.events')]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations },
      { ...panel, builderEndpoints: { state: panel.builderEndpoints.state, leak: '/api/v1/plugins/other.plugin/:scopeId/operations/read' } }))
      .toEqual([expect.stringContaining('Panel endpoint leak')]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations },
      { ...panel, builderEndpoints: { state: '/api/v1/plugins/vendor.events/:scopeId/operations/missing' } }))
      .toEqual([expect.stringContaining('Panel endpoint state')]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations }, { ...panel, stateOperation: 'terminate' }))
      .toEqual([expect.stringContaining('not a declared read operation')]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations }, { ...panel, builderId: 'generic.table.v1' })).toEqual([]);
    // Core API 0.3.49/0.3.50: the workflow action catalog and the chat-archive history fetch are the host endpoints a panel may list.
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations },
      { ...panel, builderEndpoints: { ...panel.builderEndpoints, replay: '/api/v1/operator-console/actions/chatArchive.replayNow' } })).toEqual([]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations },
      { ...panel, builderEndpoints: { ...panel.builderEndpoints, stop: '/api/v1/operator-console/actions/compose.bot.stop' } })).toEqual([expect.stringContaining('Panel endpoint stop')]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations },
      { ...panel, builderEndpoints: { ...panel.builderEndpoints, actions: '/api/v1/operator-console/workflow-actions' } })).toEqual([]);
    expect(pluginPanelProblems({ pluginId: 'vendor.events', consoleOperations: operations },
      { ...panel, builderEndpoints: { ...panel.builderEndpoints, other: '/api/v1/operator-console/plugin-store' } })).toEqual([expect.stringContaining('Panel endpoint other')]);
    expect(() => pluginPackageManifestSchema.parse(manifest({ operatorConsole: { panels: [{ ...panel, builderId: 'other.plugin.events.v1' }] } }))).toThrow();
  });

  it('renders every declared operation permission on the generic card, with no plugin special-cased', () => {
    const parsed = pluginPackageManifestSchema.parse(manifest({
      requiredPermissions: ['events.upload'],
      operationPermissions: [{ id: 'vendor.events.upload', action: 'events.upload', title: 'Upload', description: 'Upload photos.', defaultAccess: 'explicit' }],
      operatorConsole: {}
    }));
    const [permissions] = installedPluginPanelDescriptors(parsed as never);
    expect(permissions).toMatchObject({ id: 'plugin.vendor.events.operationPermissions', ui: { builderId: 'generic.operation-permissions.v1' } });
    expect(permissions?.defaultValue).toEqual([expect.objectContaining({ action: 'events.upload' })]);
  });
});
