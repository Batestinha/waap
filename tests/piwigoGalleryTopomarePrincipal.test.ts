import { describe, expect, it, vi } from 'vitest';
import { FederatedTopomareGalleryPrincipalResolver } from '../.cache/official-plugin-tests/piwigo-gallery/src/topomarePrincipal';

const ISSUER = 'https://id.topomare.de/realms/topomare';
const TOPOMARE_USER_ID = '22222222-2222-4222-8222-222222222222';

describe('FederatedTopomareGalleryPrincipalResolver', () => {
  it('returns the permanent Topomare user and stable WABP identity binding', async () => {
    const resolveSubjectForIdentity = vi.fn().mockResolvedValue({
      issuer: ISSUER,
      subject: 'keycloak-subject',
      topomareUserId: TOPOMARE_USER_ID,
      identityId: 'wa-identity-1',
      verifiedAt: new Date('2026-08-17T00:00:00.000Z'),
      revokedAt: null
    });
    const resolver = new FederatedTopomareGalleryPrincipalResolver(
      ISSUER,
      'wabp-production',
      { resolveSubjectForIdentity }
    );

    await expect(resolver.resolveForIdentity('wa-identity-1')).resolves.toEqual({
      topomareUserId: TOPOMARE_USER_ID,
      wabpProviderNamespace: 'wabp-production',
      wabpIdentityId: 'wa-identity-1'
    });
    expect(resolveSubjectForIdentity).toHaveBeenCalledWith({
      issuer: ISSUER,
      identityId: 'wa-identity-1'
    });
  });

  it('has no address lookup path and propagates missing or revoked link failures', async () => {
    const failure = new Error('federated link is missing');
    const resolveSubjectForIdentity = vi.fn().mockRejectedValue(failure);
    const resolver = new FederatedTopomareGalleryPrincipalResolver(
      ISSUER,
      'wabp-production',
      { resolveSubjectForIdentity }
    );

    await expect(resolver.resolveForIdentity('351999999999@c.us')).rejects.toThrow(/not a WhatsApp address/u);
    expect(resolveSubjectForIdentity).not.toHaveBeenCalled();
    await expect(resolver.resolveForIdentity('wa-identity-missing')).rejects.toThrow(/federated link/u);
  });

  it('rejects malformed deployment namespaces and mismatched resolver records', async () => {
    expect(() => new FederatedTopomareGalleryPrincipalResolver(
      ISSUER,
      '   ',
      { resolveSubjectForIdentity: vi.fn() }
    )).toThrow();

    const resolver = new FederatedTopomareGalleryPrincipalResolver(
      ISSUER,
      'wabp-production',
      {
        resolveSubjectForIdentity: vi.fn().mockResolvedValue({
          issuer: ISSUER,
          subject: 'keycloak-subject',
          topomareUserId: TOPOMARE_USER_ID,
          identityId: 'different-identity',
          verifiedAt: new Date('2026-08-17T00:00:00.000Z'),
          revokedAt: null
        })
      }
    );
    await expect(resolver.resolveForIdentity('wa-identity-1')).rejects.toThrow(/did not match/u);
  });
});
