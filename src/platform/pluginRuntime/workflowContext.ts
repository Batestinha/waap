import type { PluginOperationContext, PluginServiceRegistrationContext } from './types';
import { enqueuePluginJob } from '../jobs/queue';

/** Give declared actions the same scoped domain operations as manual commands. */
export function pluginWorkflowOperationContext(context: PluginServiceRegistrationContext): PluginOperationContext {
  if (!context.flowEngine) throw new Error('Plugin workflow runtime is unavailable');
  return { ...context, flowEngine: context.flowEngine,
    releasePollSendReceipt: (chatId, key) => {
      if (!context.platform.transport.releasePollSendReceipt) throw new Error('Poll receipt release is unavailable');
      return context.platform.transport.releasePollSendReceipt(chatId, key, context.pluginId, { requiredProviderId: 'whatsmeow' });
    },
    enqueuePluginJob: (input) => enqueuePluginJob(context.queue, { pluginId: context.pluginId, ...input }) };
}

export function pluginWorkflowGroupCapabilities(context: PluginServiceRegistrationContext, groupWid: string) {
  return context.platform.transport.getGroupCapabilities(groupWid);
}
