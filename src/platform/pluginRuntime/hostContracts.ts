/**
 * Host contracts (Core API 0.3.47, neutral host): the host finds the plugin that fulfils a contract from the
 * manifests (`hostContracts`), not by plugin id. Among loaded plugins declaring a contract the highest `priority`
 * wins; a tie at the top is ambiguous and nobody provides it (fail closed). Until plugins declare their contracts, each caller passes the
 * plugin ids it used before, as an ordered legacy fallback, so nothing changes for installations whose plugins
 * predate the declaration.
 */
export const HOST_CONTRACTS = {
  /** Owns workspace registration (scope policies, connector installation). */
  workspaceRegistration: 'host.workspace-registration.v1',
  /** Decides archive-website access per scope and feature (service method `resolve`). */
  chatArchiveAccess: 'host.chat-archive.access.v1',
  /** Delivers archived group history to members (manual send, member preferences, automatic history). */
  historyCourier: 'host.history-courier.v1'
} as const;

/** The history courier's plugin id (legacy fallback: the official one). */
export function historyCourierId(manifests: readonly HostContractManifest[]): string | undefined {
  return hostContractProvider(manifests, HOST_CONTRACTS.historyCourier, [{ pluginId: 'official.send-group-history' }])?.pluginId;
}

export interface HostContractManifest {
  pluginId: string;
  hostContracts?: Array<{ contract: string; serviceId?: string | undefined; priority?: number | undefined }> | undefined;
}

export interface HostContractProvider {
  pluginId: string;
  serviceId?: string | undefined;
  /** Found through a declaration (true) or the legacy plugin-id fallback (false). */
  declared: boolean;
}

export function hostContractProvider(
  manifests: readonly HostContractManifest[],
  contract: string,
  legacy: ReadonlyArray<{ pluginId: string; serviceId?: string | undefined }> = []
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
  const loaded = new Set(manifests.map((manifest) => manifest.pluginId));
  const fallback = legacy.find((candidate) => loaded.has(candidate.pluginId));
  return fallback ? { ...fallback, declared: false } : undefined;
}
