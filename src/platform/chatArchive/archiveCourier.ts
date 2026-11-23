import type { ArchiveOptions } from '../../adminBot/commands/chatArchiveOptions';
import type { PrivateManagedTargetResolver } from '../../adminBot/router/privateManagedTargetResolver';
import type { PluginManager } from '../pluginRuntime/manager/pluginManager';
import type { PluginExternalActionRegistry } from '../pluginRuntime/runtime/pluginExternalActionRegistry';

const courierId = 'official.send-group-history';
const manualSend = courierId + '.manualSend';

export function archiveCourier(input: {
  targets: Pick<PrivateManagedTargetResolver, 'list'>;
  plugins: Pick<PluginManager, 'resolveConfig' | 'isEnabled' | 'configureIdentity' | 'listEnabledScopes' | 'listManifests'>;
  actions: Pick<PluginExternalActionRegistry, 'execute' | 'handles'>;
  isBotAdmin(identityId: string): Promise<boolean>;
  webAvailable: ArchiveOptions['webAvailable'];
  webLink: ArchiveOptions['webLink'];
}): ArchiveOptions {
  const supportsPreferences = () => input.actions.handles(manualSend) && input.plugins.listManifests().some(manifest =>
    manifest.pluginId === courierId && Object.hasOwn(manifest.configSchema.safeParse({}).data ?? {}, 'automaticHistory'));
  const memberScopes: ArchiveOptions['memberScopes'] = async identityId => {
    if (!supportsPreferences()) return [];
    const targets = await input.targets.list({ actorIdentityId: identityId, pluginId: courierId, collapseCommunities: true,
      enabledFor: (id, scope) => input.plugins.isEnabled(id, scope),
      available: async target => (await input.plugins.resolveConfig(courierId, target.scopeId)).config.enabled === true });
    const ids = new Set(targets.map(target => target.scopeId));
    return (await input.plugins.listEnabledScopes(courierId))
      .filter(scope => ids.has(scope.scopeId)).map(scope => ({ id: scope.scopeId, name: scope.name || scope.scopeId }));
  };
  return {
    memberScopes,
    webAvailable: input.webAvailable,
    webLink: input.webLink,
    canSend: async id => supportsPreferences() && await input.isBotAdmin(id),
    async preference(scopeId, identityId, value) {
      if (!(await memberScopes(identityId)).some(scope => scope.id === scopeId)) throw new Error('No active Courier membership in this scope.');
      const current = (await input.plugins.resolveConfig(courierId, scopeId, identityId)).config.automaticHistory !== false;
      if (value === undefined || value === current) return current;
      const result = await input.plugins.configureIdentity(courierId, scopeId, identityId, { automaticHistory: value }, identityId);
      if (result.kind !== 'updated') throw new Error('Unable to save the archive delivery preference.');
      return value;
    },
    async send(scopeId, chatId, recipientWid, requestId) {
      const result = await input.actions.execute(manualSend, { scopeId, chatId, recipientWids: [recipientWid], requestId }) as {
        results?: Array<{ status?: string; sent?: boolean; messageId?: string; deliveryChatId?: string; omitted?: boolean; skipped?: boolean; failed?: boolean }>;
      };
      return result.results?.some(row => row.deliveryChatId && !row.omitted && !row.skipped && !row.failed) === true;
    }
  };
}

export function authorizeArrivalArchive(input: {
  plugins: Pick<PluginManager, 'isEnabled' | 'resolveConfig'>;
  covers(scopeId: string, chatId: string): Promise<boolean>;
  identityId(wid: string): Promise<string>;
  canRead(wid: string, chatId: string): Promise<boolean>;
}) {
  return async (scopeId: string, chatId: string, wid: string) => {
    if (!await input.plugins.isEnabled(courierId, scopeId) || !await input.covers(scopeId, chatId) || !await input.canRead(wid, chatId)) return false;
    const identityId = await input.identityId(wid);
    const settings = (await input.plugins.resolveConfig(courierId, scopeId, identityId)).config;
    return settings.enabled === true && settings.automaticHistory !== false;
  };
}
