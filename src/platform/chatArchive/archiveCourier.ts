import type { ArchiveOptions } from '../../adminBot/commands/chatArchiveOptions';
import type { PluginManager } from '../pluginRuntime/manager/pluginManager';
import type { PluginExternalActionRegistry } from '../pluginRuntime/runtime/pluginExternalActionRegistry';

import { historyCourierId } from '../pluginRuntime/hostContracts';

export function archiveCourier(input: {
  plugins: Pick<PluginManager, 'listManifests'>;
  actions: Pick<PluginExternalActionRegistry, 'execute' | 'handles'>;
  isBotAdmin(identityId: string): Promise<boolean>;
  explainAccess(input: {
    actorIdentityId: string; action: string; scopeId: string; pluginId?: string | undefined;
    resourceVisibilityGrantsAccess?: boolean;
  }): Promise<{ allowed: boolean }>;
  webChats: ArchiveOptions['webChats'];
  webLink: ArchiveOptions['webLink'];
}): ArchiveOptions {
  // Neutral host: the courier is whichever plugin declares the history-courier contract (hostContracts.ts).
  const courier = () => historyCourierId(input.plugins.listManifests()) ?? '';
  const supportsManualSend = () => {
    const courierId = courier();
    return Boolean(courierId) && input.actions.handles(courierId + '.manualSend');
  };
  const access = async (operation: 'get' | 'send', identityId: string, scopeId?: string) => {
    const courierId = courier();
    const declared = input.plugins.listManifests().find(manifest => manifest.pluginId === courierId)
      ?.operationPermissions?.find(row => row.id === courierId + '.' + operation);
    if (!scopeId || !declared) return operation === 'get' || await input.isBotAdmin(identityId);
    return (await input.explainAccess({
      actorIdentityId: identityId, action: declared.action, scopeId,
      ...(operation === 'get' ? { pluginId: courierId, resourceVisibilityGrantsAccess: true } : {})
    })).allowed;
  };
  return {
    webChats: input.webChats,
    webLink: input.webLink,
    canSend: async (id, scopeId) => supportsManualSend() && await access('send', id, scopeId),
    canGet: (id, scopeId) => access('get', id, scopeId),
    async send(scopeId, chatId, recipientWid, requestId) {
      const result = await input.actions.execute(courier() + '.manualSend', { scopeId, chatId, recipientWids: [recipientWid], requestId }) as {
        results?: Array<{ status?: string; sent?: boolean; messageId?: string; deliveryChatId?: string; omitted?: boolean; skipped?: boolean; failed?: boolean }>;
      };
      return result.results?.some(row => row.deliveryChatId && !row.omitted && !row.skipped && !row.failed) === true;
    }
  };
}

export type DeliveryPlannerDecision = 'allowed' | 'denied' | 'unavailable';

/**
 * Send-time check for an automatic history delivery. The host checks what it owns: the planning
 * plugin is enabled, the scope covers the chat and the recipient may read it. Then the planning
 * plugin decides (Core API 0.3.39, `delivery.authorize`). A plugin that does not take that
 * decision keeps the host's historical Archive Courier rule.
 */
export function authorizeArrivalArchive(input: {
  plugins: Pick<PluginManager, 'isEnabled' | 'resolveConfig'>;
  covers(scopeId: string, chatId: string): Promise<boolean>;
  identityId(wid: string): Promise<string>;
  memberScope(scopeId: string): Promise<{ id: string; name: string }>;
  canRead(wid: string, chatId: string): Promise<boolean>;
  planner?: ((pluginId: string, delivery: { scopeId: string; sourceChatId: string; recipientIdentityId: string; recipientWid: string }) => Promise<DeliveryPlannerDecision>) | undefined;
}) {
  return async (pluginId: string, scopeId: string, chatId: string, wid: string) => {
    if (!await input.covers(scopeId, chatId) || !await input.canRead(wid, chatId)) return false;
    const identityId = await input.identityId(wid);
    if (await input.plugins.isEnabled(pluginId, scopeId)) {
      const decision = await input.planner?.(pluginId, { scopeId, sourceChatId: chatId, recipientIdentityId: identityId, recipientWid: wid }) ?? 'unavailable';
      if (decision !== 'unavailable') return decision === 'allowed';
    }
    return legacyCourierRule(input, pluginId, scopeId, identityId);
  };
}

/** Historical rule for planners released before Core API 0.3.39 (the courier that planned the delivery). Retired with them. */
async function legacyCourierRule(input: Pick<Parameters<typeof authorizeArrivalArchive>[0], 'plugins' | 'memberScope'>, courierId: string, scopeId: string, identityId: string): Promise<boolean> {
  if (!await input.plugins.isEnabled(courierId, scopeId)) return false;
  const owner = await input.memberScope(scopeId);
  const settings = (await input.plugins.resolveConfig(courierId, scopeId)).config;
  const preference = (await input.plugins.resolveConfig(courierId, owner.id, identityId)).config;
  return settings.enabled === true && preference.automaticHistory !== false;
}

/** The planning plugin's send-time answer, bounded: a failure or timeout denies the delivery. */
export function deliveryPlanner(
  dispatcher: () => Pick<import('../pluginRuntime/runtime/pluginEventDispatcher').PluginEventDispatcher, 'authorizeDelivery'> | undefined,
  timeoutMs = 5_000
): NonNullable<Parameters<typeof authorizeArrivalArchive>[0]['planner']> {
  return async (pluginId, delivery) => {
    const events = dispatcher();
    if (!events) return 'unavailable';
    const result = await events.authorizeDelivery(pluginId, { kind: 'history-delivery', ...delivery, checkedAt: new Date() }, timeoutMs);
    if (result.kind === 'unavailable') return 'unavailable';
    return result.kind === 'answered' && result.value ? 'allowed' : 'denied';
  };
}
