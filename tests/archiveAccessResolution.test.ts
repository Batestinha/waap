import { describe, expect, it, vi } from 'vitest';
import { resolveArchiveAccess } from '../src/platform/chatArchive/archiveAccessResolution';

const ARCHIVE = 'official.chat-archive';
const MANAGER = 'official.integration-manager';
const CONNECTOR = 'official.workspace-connector';

function setup(input: { loaded: string[]; nativeSite: boolean; enabled?: Record<string, boolean>; managerEnabledConfig?: boolean }) {
  const callAccessService = vi.fn(async () => ({ allowed: true, noticeTemplate: 'tpl' }));
  const resolved = resolveArchiveAccess({
    manifests: input.loaded.map((pluginId) => ({ pluginId, hostContracts: pluginId === ARCHIVE
      ? [{ contract: 'host.chat-archive.access.v1', serviceId: ARCHIVE + '.access.v1' }]
      : [{ contract: 'host.workspace-registration.v1' }] })),
    loadedPluginIds: new Set(input.loaded),
    nativeSite: input.nativeSite,
    allowedScopeIds: () => ['s1'],
    isEnabled: async (pluginId) => input.enabled?.[pluginId] ?? true,
    resolveConfig: async () => ({ config: { enabled: input.managerEnabledConfig ?? true } }),
    callAccessService
  });
  return { ...resolved, callAccessService };
}

describe('archive access resolution', () => {
  it('lets Chat Archive decide on WABP\'s own site when no registration owner is installed', async () => {
    const r = setup({ loaded: [ARCHIVE], nativeSite: true });
    expect(r.archiveOwnerId).toBe(ARCHIVE);
    expect(r.managerLoaded).toBe(false);
    await expect(r.archiveAccess('s1', 'browserLinks')).resolves.toEqual({ allowed: true, noticeTemplate: 'tpl' });
    expect(r.callAccessService).toHaveBeenCalledWith(ARCHIVE, 'official.chat-archive.access.v1', 's1', 'browserLinks');
    await expect(r.archiveAccess('other-scope', 'browserLinks')).resolves.toMatchObject({ allowed: false });
  });

  it('denies a standalone scope where Chat Archive is disabled or not installed', async () => {
    await expect(setup({ loaded: [ARCHIVE], nativeSite: true, enabled: { [ARCHIVE]: false }}).archiveAccess('s1', 'externalAccess'))
      .resolves.toMatchObject({ allowed: false });
    const none = setup({ loaded: [], nativeSite: true });
    expect(none.archiveOwnerId).toBe('');
    await expect(none.archiveAccess('s1', 'externalAccess')).resolves.toMatchObject({ allowed: false });
  });

  it('keeps the manager path: the manager\'s enablement gates the archive provider', async () => {
    const r = setup({ loaded: [MANAGER, ARCHIVE], nativeSite: true });
    expect(r.managerLoaded).toBe(true);
    expect(r.archiveOwnerId).toBe(ARCHIVE);
    expect(r.connectionOwnerId).toBe(MANAGER);
    await expect(r.archiveAccess('s1', 'websiteNotices')).resolves.toMatchObject({ allowed: true });
    const off = setup({ loaded: [MANAGER, ARCHIVE], nativeSite: false, managerEnabledConfig: false });
    await expect(off.archiveAccess('s1', 'websiteNotices')).resolves.toMatchObject({ allowed: false });
    expect(off.callAccessService).not.toHaveBeenCalled();
  });

  it('requires the declared provider behind a connector and rejects an unowned external site', async () => {
    const connector = setup({ loaded: [CONNECTOR, ARCHIVE], nativeSite: false });
    expect(connector.archiveOwnerId).toBe(ARCHIVE);
    await expect(connector.archiveAccess('s1', 'browserLinks')).resolves.toEqual({ allowed: true, noticeTemplate: 'tpl' });
    expect(connector.callAccessService).toHaveBeenCalledOnce();
    const external = setup({ loaded: [ARCHIVE], nativeSite: false });
    expect(external.archiveOwnerId).toBe(ARCHIVE);
    await expect(external.archiveAccess('s1', 'browserLinks')).resolves.toMatchObject({ allowed: false });
  });
});
