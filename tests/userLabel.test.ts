import { describe, expect, it, vi } from 'vitest';
import { UserLabelService } from '../src/platform/identity/userLabel';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('UserLabelService', () => {
  it('resolves display names through persisted WhatsApp identity aliases', async () => {
    const service = userLabelService([{
      wid: '118000720031768:6@lid',
      displayName: 'Diogo Batista',
      aliases: ['118000720031768@lid', '351928338869@c.us']
    }]);

    await expect(service.label({ wid: '118000720031768@lid' }))
      .resolves.toBe('Diogo Batista (118000720031768@lid)');
  });

  it('uses a sibling alias contact name when the identity itself has no display name', async () => {
    const service = userLabelService([{
      wid: '118000720031768:6@lid',
      aliases: ['118000720031768@lid', '351928338869@c.us']
    }]);

    const labels = await service.labels(['118000720031768@lid'], {
      getKnownContacts: async () => [
        { wid: '351928338869@c.us', displayName: 'Diogo Batista' }
      ]
    });

    expect(labels.get('118000720031768@lid')).toBe('Diogo Batista (118000720031768@lid)');
  });

  it('delegates persisted lookup and alias expansion exclusively to IdentityAddressService', async () => {
    const identities = new IdentityAddressTestDouble([{
      wid: '351928338869@c.us',
      aliases: ['351928338869@c.us', '118000720031768@lid'],
      displayName: 'Diogo Batista',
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

    await expect(service.label({ wid: '118000720031768@lid' }))
      .resolves.toBe('Diogo Batista (118000720031768@lid)');
    expect(findByWid).toHaveBeenCalledWith('118000720031768@lid');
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
