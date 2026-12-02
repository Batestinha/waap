import {
  HOST_CONTRACTS,
  hostContractProvider,
  LEGACY_PROVIDERS,
  type HostContractManifest
} from '../pluginRuntime/hostContracts';

export type ArchiveFeature = 'externalAccess' | 'browserLinks' | 'websiteNotices';
export interface ArchiveAccessDecision { allowed: boolean; noticeTemplate?: string }

/**
 * Who owns registration and who decides archive access, from declared host contracts (the plugin ids are only the
 * legacy fallback for plugins that predate the declaration, hostContracts.ts), and the per-scope archive decision.
 *
 * Three shapes:
 * - a registration owner that delegates archive access (the manager) asks the archive-access provider, behind the
 *   manager's own enablement;
 * - a registration owner that decides itself (the bare connector) allows a scope where it is enabled;
 * - WABP's own archive site with no registration owner at all (a standalone install): the archive-access provider
 *   (Chat Archive) decides each scope itself.
 */
export function resolveArchiveAccess(input: {
  manifests: readonly HostContractManifest[];
  loadedPluginIds: ReadonlySet<string>;
  /** WABP serves the members' archive site itself (WABP_ARCHIVE_PUBLIC_URL). */
  nativeSite: boolean;
  /** Scopes the archive website serves; read on every decision (the native list is refreshed in place). */
  allowedScopeIds: () => readonly string[] | undefined;
  isEnabled(pluginId: string, scopeId: string): Promise<boolean>;
  resolveConfig(pluginId: string, scopeId: string): Promise<{ config: { enabled?: unknown } }>;
  callAccessService(pluginId: string, serviceId: string, scopeId: string, feature: ArchiveFeature): Promise<ArchiveAccessDecision>;
}) {
  const { manifests, loadedPluginIds } = input;
  const registrationOwner = hostContractProvider(manifests, HOST_CONTRACTS.workspaceRegistration, LEGACY_PROVIDERS.workspaceRegistration);
  const standalone = input.nativeSite && !registrationOwner;
  const archiveAccessProvider = hostContractProvider(manifests, HOST_CONTRACTS.chatArchiveAccess, standalone
    ? LEGACY_PROVIDERS.standaloneChatArchiveAccess
    : LEGACY_PROVIDERS.chatArchiveAccess(registrationOwner?.pluginId));
  // A registration owner that delegates archive access (the manager) vs one that decides it itself (the bare connector).
  const managerLoaded = Boolean(registrationOwner && (archiveAccessProvider || LEGACY_PROVIDERS.delegatesArchiveAccess(registrationOwner.pluginId)));
  const connectionOwnerId = registrationOwner?.pluginId ?? LEGACY_PROVIDERS.workspaceRegistration[1].pluginId;
  // With a delegating owner but no archive-access provider loaded, no plugin owns archive scopes (as before).
  const archiveOwnerId = standalone || managerLoaded ? archiveAccessProvider?.pluginId ?? '' : connectionOwnerId;
  const archiveAccess = async (scopeId: string, feature: ArchiveFeature): Promise<ArchiveAccessDecision> => {
    const denied = { allowed: false, noticeTemplate: '' };
    if (!input.allowedScopeIds()?.includes(scopeId)) return denied;
    if (standalone) {
      if (!archiveAccessProvider?.serviceId || !loadedPluginIds.has(archiveAccessProvider.pluginId)
        || !await input.isEnabled(archiveAccessProvider.pluginId, scopeId)) return denied;
      return input.callAccessService(archiveAccessProvider.pluginId, archiveAccessProvider.serviceId, scopeId, feature).catch(() => denied);
    }
    if (!managerLoaded) return { allowed: loadedPluginIds.has(connectionOwnerId) && await input.isEnabled(connectionOwnerId, scopeId), noticeTemplate: '' };
    if (!archiveAccessProvider?.serviceId || !loadedPluginIds.has(connectionOwnerId) || !await input.isEnabled(connectionOwnerId, scopeId) ||
      !(await input.resolveConfig(connectionOwnerId, scopeId)).config.enabled) return denied;
    return input.callAccessService(archiveAccessProvider.pluginId, archiveAccessProvider.serviceId, scopeId, feature).catch(() => denied);
  };
  return { registrationOwner, archiveAccessProvider, managerLoaded, connectionOwnerId, archiveOwnerId, archiveAccess };
}
