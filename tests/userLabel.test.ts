import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { UserLabelService } from '../src/platform/identity/userLabel';

describe('UserLabelService', () => {
  it('resolves display names through persisted WhatsApp identity aliases', async () => {
    const service = new UserLabelService(fakeDbWithIdentities([{
      wid: '118000720031768:6@lid',
      displayName: 'Diogo Batista',
      aliases: ['118000720031768@lid', '351928338869@c.us']
    }]));

    await expect(service.label({ wid: '118000720031768@lid' }))
      .resolves.toBe('Diogo Batista (118000720031768@lid)');
  });

  it('uses a sibling alias contact name when the identity itself has no display name', async () => {
    const service = new UserLabelService(fakeDbWithIdentities([{
      wid: '118000720031768:6@lid',
      displayName: null,
      aliases: ['118000720031768@lid', '351928338869@c.us']
    }]));

    const labels = await service.labels(['118000720031768@lid'], {
      getKnownContacts: async () => [
        { wid: '351928338869@c.us', displayName: 'Diogo Batista' }
      ]
    });

    expect(labels.get('118000720031768@lid')).toBe('Diogo Batista (118000720031768@lid)');
  });
});

function fakeDbWithIdentities(identities: Array<{
  wid: string;
  displayName: string | null;
  aliases: string[];
}>): PrismaClient {
  return {
    waIdentity: {
      findMany: async (args: { where?: { OR?: Array<Record<string, unknown>> } }) => {
        const requested = requestedWids(args.where?.OR ?? []);
        return identities
          .filter((identity) => requested.has(identity.wid) || identity.aliases.some((wid) => requested.has(wid)))
          .map((identity) => ({
            wid: identity.wid,
            displayName: identity.displayName,
            aliases: identity.aliases.map((wid) => ({ wid }))
          }));
      }
    }
  } as unknown as PrismaClient;
}

function requestedWids(conditions: Array<Record<string, unknown>>): Set<string> {
  const wids = new Set<string>();
  for (const condition of conditions) {
    const direct = condition.wid as { in?: unknown } | undefined;
    if (Array.isArray(direct?.in)) {
      direct.in.forEach((wid) => wids.add(String(wid)));
    }
    const alias = condition.aliases as { some?: { wid?: { in?: unknown } } } | undefined;
    if (Array.isArray(alias?.some?.wid?.in)) {
      alias.some.wid.in.forEach((wid) => wids.add(String(wid)));
    }
  }
  return wids;
}
