import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { type CrewDocument } from './crewRegistry';
import { crewMembers } from './crewWork';

type Tx = Prisma.TransactionClient;
const fingerprint = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export async function joinPreview(tx: Tx, crewId: string, bindingId: string) {
  const units = await tx.unitAuthority?.findMany({ where: { crewId }, orderBy: { unitId: 'asc' },
    select: { revision: true, unitId: true, defaultProfileId: true, unit: { select: { name: true, profiles: {
      where: { retired: false }, orderBy: { profileId: 'asc' }, select: { profileId: true, profile: { select: { name: true } } }
    } } } }
  }) ?? [];
  return { units, revision: fingerprint({ units, bindingId, crewId }) };
}

export async function reconcileJoins(tx: Tx, before: CrewDocument, after: CrewDocument, actor: string, expected?: string) {
  for (const current of after.crews) {
    const previous = before.crews.find(c => c.id === current.id);
    const members = previous ? crewMembers(previous) : [];
    for (const id of crewMembers(current).filter(id => !members.includes(id))) {
      await tx.bot.findFirstOrThrow({ where: { account: { retiredAt: null, runtimeBinding: { id } } }, select: { id: true } });
      const preview = await joinPreview(tx, current.id, id);
      if ((preview.units.length) && preview.revision !== expected) throw new Error('Review the inherited assignments before adding this member.');
    }
  }
}
