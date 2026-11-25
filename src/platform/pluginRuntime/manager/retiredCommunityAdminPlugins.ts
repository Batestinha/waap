/** Plugins absorbed by official.community-admin. Loading one beside it registers the same service and exits the account runtime. */
export const RETIRED_COMMUNITY_ADMIN_PLUGIN_IDS = [
  'official.moderation',
  'official.doas',
  'official.community-subgroups'
] as const;

const retired = new Set<string>(RETIRED_COMMUNITY_ADMIN_PLUGIN_IDS);

export function isRetiredCommunityAdminPlugin(pluginId: string): boolean {
  return retired.has(pluginId);
}

export function retiredCommunityAdminPluginMessage(pluginId: string): string {
  return `Plugin ${pluginId} was replaced by official.community-admin and cannot be installed.`;
}

export function assertCommunityAdminPredecessorNotInstallable(pluginId: string): void {
  if (retired.has(pluginId)) throw new Error(retiredCommunityAdminPluginMessage(pluginId));
}
