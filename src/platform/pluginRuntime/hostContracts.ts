/**
 * Host contracts (Core API 0.3.47, neutral host): the host finds the plugin that fulfils a contract from the
 * manifests (`hostContracts`), not by plugin id. Exactly one loaded plugin may declare a contract; two declaring it
 * is ambiguous and nobody provides it (fail closed). Until plugins declare their contracts, each caller passes the
 * plugin ids it used before, as an ordered legacy fallback, so nothing changes for installations whose plugins
 * predate the declaration.
 */
export const HOST_CONTRACTS = {
  /** Owns workspace registration (scope policies, connector installation). */
  workspaceRegistration: 'host.workspace-registration.v1',
  /** Decides archive-website access per scope and feature (service method `resolve`). */
  chatArchiveAccess: 'host.chat-archive.access.v1'
} as const;

export interface HostContractManifest {
  pluginId: string;
  hostContracts?: Array<{ contract: string; serviceId?: string | undefined }> | undefined;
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
    .map((entry) => ({ pluginId: manifest.pluginId, ...(entry.serviceId ? { serviceId: entry.serviceId } : {}), declared: true })));
  if (declared.length === 1) return declared[0];
  if (declared.length > 1) return undefined;
  const loaded = new Set(manifests.map((manifest) => manifest.pluginId));
  const fallback = legacy.find((candidate) => loaded.has(candidate.pluginId));
  return fallback ? { ...fallback, declared: false } : undefined;
}
