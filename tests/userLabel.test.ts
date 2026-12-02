import { describe, expect, it, vi } from 'vitest';
import { UserLabelService } from '../src/platform/identity/userLabel';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('UserLabelService', () => {
  it('resolves display names through persisted WhatsApp identity aliases', async () => {
    const service = userLabelService([{
      wid: '100000000000001:6@lid',
      displayName: 'Bruno Lopes',
      aliases: ['100000000000001@lid', '351900000001@c.us']
    }]);

    await expect(service.label({ wid: '100000000000001@lid' }))
      .resolves.toBe('Bruno Lopes (100000000000001@lid)');
  });

  it('uses a sibling alias contact name when the identity itself has no display name', async () => {
    const service = userLabelService([{
      wid: '100000000000001:6@lid',
      aliases: ['100000000000001@lid', '351900000001@c.us']
    }]);

    const labels = await service.labels(['100000000000001@lid'], {
      getKnownContacts: async () => [
        { wid: '351900000001@c.us', displayName: 'Bruno Lopes' }
      ]
    });

    expect(labels.get('100000000000001@lid')).toBe('Bruno Lopes (100000000000001@lid)');
  });

  it('delegates persisted lookup and alias expansion exclusively to IdentityAddressService', async () => {
    const identities = new IdentityAddressTestDouble([{
      wid: '351900000001@c.us',
      aliases: ['351900000001@c.us', '100000000000001@lid'],
      displayName: 'Bruno Lopes',
      identityId: 'diogo-id'
    }]);
    const findByWid = vi.spyOn(identities, 'findByWid');
    const resolveStableIdentityById = vi.spyOn(identities, 'resolveStableIdentityById');
    const forbiddenDb = new Proxy({}, {
      get: () => {
        throw new Error('UserLabelService must not query identity persistence directly.');
      }
    });
    const service = new UserLabelService(forbiddenDb as never, identities);

    await expect(service.label({ wid: '100000000000001@lid' }))
      .resolves.toBe('Bruno Lopes (100000000000001@lid)');
    expect(findByWid).toHaveBeenCalledWith('100000000000001@lid');
    expect(resolveStableIdentityById).toHaveBeenCalledWith('diogo-id', 'web');
  });
});

function userLabelService(identities: Array<{
  wid: string;
  displayName?: string | undefined;
  aliases: string[];
}>): UserLabelService {
  const identitiesService = new IdentityAddressTestDouble(identities.map((identity, index) => ({
    wid: identity.wid,
    aliases: identity.aliases,
    ...(identity.displayName ? { displayName: identity.displayName } : {}),
    identityId: `identity-${index + 1}`
  })));
  return new UserLabelService({} as never, identitiesService);
}
