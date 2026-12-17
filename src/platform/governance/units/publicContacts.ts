import type { PrismaClient } from '@prisma/client';
import type { PrivateContext } from './privateContextResolver';
import { partyFilter } from './authority';

// Only the direct-message dispatcher calls this. Public contacts are never membership evidence.
export async function publicContacts(db: PrismaClient, botId: string): Promise<PrivateContext[]> {
  const memberships = await db.crewMembership.findMany({ where: { botId } });
  const units = await db.unitAuthority.findMany({ where: {
    ...partyFilter(botId, memberships.map(m => m.crewId)), acceptStrangers: true,
    unit: { kind: { in: ['COMMUNITY','GROUP'] } }
  }, include: { specialists: { where: { botId } } }, orderBy: [{ publicName: 'asc' }, { unitId: 'asc' }] });
  return units.flatMap(u => u.publicName ? [{ key: 'contact:' + u.unitId, unitId: u.unitId,
    source: 'PRIVATE' as const, label: u.publicName, botProfileId: u.specialists[0]?.profileId ?? u.defaultProfileId }] : []);
}
