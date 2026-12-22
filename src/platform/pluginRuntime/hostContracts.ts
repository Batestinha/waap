/**
 * Host contracts (Core API 0.3.47, neutral host): the host finds the plugin that fulfils a contract from the
 * manifests (`hostContracts`), not by plugin id. Among loaded plugins declaring a contract the highest `priority`
 * wins; a tie at the top is ambiguous and nobody provides it (fail closed).
 */
export const HOST_CONTRACTS = {
  communityDirectory: 'host.community-directory.v1',
  archiveMembership: 'host.archive-membership.v2',
  /** Owns workspace registration (scope policies, connector installation). */
  workspaceRegistration: 'host.workspace-registration.v1',
  /** Decides archive-website access per scope and feature (service method `resolve`). */
  chatArchiveAccess: 'host.chat-archive.access.v1',
  /** Delivers archived group history to members (manual send, member preferences, automatic history). */
  historyCourier: 'host.history-courier.v1',
  /** Says which chats that left a community are its retired subgroups (service method `retiredSubgroups`): the archive nests
   * them under it only then (USER 12-14: a governance behaviour, never the archive's own outside governed communities). */
  retiredSubgroups: 'host.retired-subgroups.v1'
} as const;

/**
 * The plugin a workflow of this source acts as when it calls a declared workflow action's service: the assistant's
 * runs act as the assistant plugin, poll-outcome runs as the plugin that runs the polls.
 */
export function workflowCallerContract(source: 'assistant' | 'poll_outcome'): string {
  return `host.workflow-caller.${source.replace(/_/g, '-')}.v1`;
}

/** The history courier's plugin id. */
export function historyCourierId(manifests: readonly HostContractManifest[]): string | undefined {
  return hostContractProvider(manifests, HOST_CONTRACTS.historyCourier)?.pluginId;
}

export interface HostContractManifest {
  pluginId: string;
  hostContracts?: Array<{ contract: string; serviceId?: string | undefined; priority?: number | undefined }> | undefined;
}

export interface HostContractProvider {
  pluginId: string;
  serviceId?: string | undefined;
  declared: boolean;
}

export function hostContractProvider(
  manifests: readonly HostContractManifest[],
  contract: string
): HostContractProvider | undefined {
  const declared = manifests.flatMap((manifest) => (manifest.hostContracts ?? [])
    .filter((entry) => entry.contract === contract)
    .map((entry) => ({ pluginId: manifest.pluginId, ...(entry.serviceId ? { serviceId: entry.serviceId } : {}), priority: entry.priority ?? 0 })));
  if (declared.length) {
    const top = Math.max(...declared.map((entry) => entry.priority));
    const winners = declared.filter((entry) => entry.priority === top);
    if (winners.length !== 1) return undefined;
    const { priority: _priority, ...winner } = winners[0]!;
    return { ...winner, declared: true };
  }
  return undefined;
}
