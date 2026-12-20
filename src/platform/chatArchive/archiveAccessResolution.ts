import {
  HOST_CONTRACTS,
  hostContractProvider,
  type HostContractManifest
} from '../pluginRuntime/hostContracts';

export type ArchiveFeature = 'externalAccess' | 'browserLinks' | 'websiteNotices';
export interface ArchiveAccessDecision { allowed: boolean; noticeTemplate?: string }

export function resolveArchiveAccess(input: {
  manifests: readonly HostContractManifest[];
  loadedPluginIds: ReadonlySet<string>;
  /** WABP serves the members' archive site itself (WABP_ARCHIVE_PUBLIC_URL). */
  nativeSite: boolean;
  /** Scopes the archive website serves; read on every decision (the native list is refreshed in place). */
  allowedUnitIds: () => readonly string[] | undefined;
  isEnabled(pluginId: string, unitId: string): Promise<boolean>;
  resolveConfig(pluginId: string, unitId: string): Promise<{ config: { enabled?: unknown } }>;
  callAccessService(pluginId: string, serviceId: string, unitId: string, feature: ArchiveFeature): Promise<ArchiveAccessDecision>;
}) {
  const { manifests, loadedPluginIds } = input;
  const registrationOwner = hostContractProvider(manifests, HOST_CONTRACTS.workspaceRegistration);
  const archiveAccessProvider = hostContractProvider(manifests, HOST_CONTRACTS.chatArchiveAccess);
  const managerLoaded = Boolean(registrationOwner);
  const connectionOwnerId = registrationOwner?.pluginId ?? '';
  const archiveOwnerId = archiveAccessProvider?.pluginId ?? '';
  const archiveAccess = async (unitId: string, feature: ArchiveFeature): Promise<ArchiveAccessDecision> => {
    const denied = { allowed: false, noticeTemplate: '' };
    try {
      if (!input.allowedUnitIds()?.includes(unitId) || !archiveAccessProvider?.serviceId ||
        !loadedPluginIds.has(archiveOwnerId) || !await input.isEnabled(archiveOwnerId, unitId)) return denied;
      if (registrationOwner) {
        if (!loadedPluginIds.has(connectionOwnerId) || !await input.isEnabled(connectionOwnerId, unitId)
          || !(await input.resolveConfig(connectionOwnerId, unitId)).config.enabled) return denied;
      } else if (!input.nativeSite || manifests.some(m => m.hostContracts?.some(c => c.contract === HOST_CONTRACTS.workspaceRegistration))) return denied;
      return await input.callAccessService(archiveOwnerId, archiveAccessProvider.serviceId, unitId, feature);
    } catch { return denied; }
  };
  return { registrationOwner, archiveAccessProvider, managerLoaded, connectionOwnerId, archiveOwnerId, archiveAccess };
}
