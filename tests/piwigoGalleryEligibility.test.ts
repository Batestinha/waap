import { describe, expect, it, vi } from 'vitest';
import type { PluginIdentityAccess } from '../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/identity-access';
import { assertPiwigoGalleryEligibleIdentity, isPiwigoGalleryEligibleIdentity, listConfiguredPiwigoGalleryEligibleScopes } from '../.cache/official-plugin-tests/piwigo-gallery/src/eligibility';

const defaults = {
  piwigoBaseUrl: 'https://gallery.example', topomareOidcIssuer: 'https://id.example/realms/topomare',
  topomareWabpProviderNamespace: 'wabp-production', topomarePiwigoProviderNamespace: 'piwigo-production',
  serviceOidcClientId: 'topomare-wabp-gallery-service', serviceOidcClientSecret: '0123456789abcdef'
};
function access(): PluginIdentityAccess {
  return { listEnabledScopeMemberships: vi.fn(async () => []), resolveSubjectForIdentity: vi.fn() };
}
describe('Piwigo gallery host identity capabilities', () => {
  it('uses the authoritative identity without resolving addresses and skips blank input', async () => {
    const identityAccess = access();
    await expect(listConfiguredPiwigoGalleryEligibleScopes('identity-1', { ...defaults, identityAccess })).resolves.toEqual([]);
    expect(identityAccess.listEnabledScopeMemberships).toHaveBeenCalledWith('identity-1');
    await expect(listConfiguredPiwigoGalleryEligibleScopes('  ', { ...defaults, identityAccess })).resolves.toEqual([]);
    expect(identityAccess.listEnabledScopeMemberships).toHaveBeenCalledTimes(1);
    await expect(listConfiguredPiwigoGalleryEligibleScopes('identity-1', defaults)).rejects.toThrow('Host identity membership');
  });

  it('preserves enabled configuration layer ordering, custom values and logical labels', async () => {
    const identityAccess = access();
    const membership = { scopeId: 'scope', groupId: 'group', groupWid: 'group@g.us', label: 'Group', scopeLabel: 'Gallery scope',
      enabledConfigLayers: [{ enabled: true, maxFileBytes: 4096, autoFinalizeMinutes: 9 }, { autoFinalizeMinutes: 17 }] };
    vi.mocked(identityAccess.listEnabledScopeMemberships).mockResolvedValue([membership]);
    const before = JSON.stringify(membership);
    const result = await listConfiguredPiwigoGalleryEligibleScopes('identity-1', { ...defaults, identityAccess });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ scopeLabel: 'Gallery scope', config: { enabled: true, maxFileBytes: 4096, autoFinalizeMinutes: 17 },
      connection: { piwigoBaseUrl: defaults.piwigoBaseUrl } });
    expect(JSON.stringify(membership)).toBe(before);
    await expect(isPiwigoGalleryEligibleIdentity('identity-1', identityAccess)).resolves.toBe(true);
  });

  it('rejects missing membership and omits scopes whose plugin configuration disables gallery behavior', async () => {
    const identityAccess = access();
    await expect(isPiwigoGalleryEligibleIdentity('identity-1', identityAccess)).resolves.toBe(false);
    await expect(assertPiwigoGalleryEligibleIdentity('identity-1', identityAccess)).rejects.toThrow('not a member');
    vi.mocked(identityAccess.listEnabledScopeMemberships).mockResolvedValue([{ scopeId: 'scope', groupId: 'group', groupWid: 'group@g.us', label: 'Group', enabledConfigLayers: [{ enabled: false }] }]);
    await expect(listConfiguredPiwigoGalleryEligibleScopes('identity-1', { ...defaults, identityAccess })).resolves.toEqual([]);
  });
});
