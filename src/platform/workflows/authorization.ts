import type { PluginOperationContext } from '../pluginRuntime/types';
import type { WorkflowActionCatalogDeps } from './actionCatalog';

export function workflowAuthorizer(input: {
  explainPermission: NonNullable<PluginOperationContext['explainPermission']>;
  capabilitiesFor: NonNullable<PluginOperationContext['botCapabilitiesFor']>;
}): WorkflowActionCatalogDeps['authorize'] {
  return async (principal, pluginId, permissions, capabilities) => {
    for (const action of permissions) {
      const permission = await input.explainPermission({ actorIdentityId: principal.actorIdentityId, action,
        scopeId: principal.scopeId, pluginId, groupId: principal.groupId, groupWid: principal.groupWid });
      if (!permission.allowed) throw new Error(`Workflow permission is unavailable: ${action}`);
    }
    if (capabilities.length) {
      if (!principal.groupWid) throw new Error('This action requires a group target');
      const available = await input.capabilitiesFor(principal.groupWid);
      if (!available || capabilities.some((capability) => (available as unknown as Record<string, unknown>)[capability] !== true)) {
        throw new Error('Required workflow bot capabilities are unavailable');
      }
    }
  };
}
