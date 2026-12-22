import { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import type { CrewDocument } from './crewRegistry';
import { projectUnit } from '../units/authority';

/** Called under the roster lock. Sender IDs exist only at the API boundary. */
export async function saveRoster(tx: Prisma.TransactionClient, document: CrewDocument, afterWrite?: () => Promise<void>) {
  const bots = await tx.bot.findMany({ select: { id: true, binding: { select: { id: true } } } });
  const byBinding = new Map(bots.map(b => [b.binding.id, b.id]));
  const current = await tx.crewMembership.findMany();
  const identities = await tx.crewIdentity.findMany();
  const changed = new Set<string>();
  const json = (value: unknown) => value == null ? Prisma.DbNull : value as Prisma.InputJsonValue;

  for (const [index, crew] of document.crews.entries()) {
    const { id, createdAt, createdBy } = crew;
    const metadata = { id, createdAt, createdBy, position: index + 1, name: crew.name ?? null,
      sharedData: crew.sharedData ?? null, startingDefault: crew.startingDefault ?? null };
    if (!isDeepStrictEqual(identities.find(c => c.id === id), metadata)) {
      const data = { ...metadata, sharedData: json(crew.sharedData), startingDefault: json(crew.startingDefault) };
      await tx.crewIdentity.upsert({ where: { id }, create: data, update: data });
    }
    const employer = { bindingId: crew.employerBindingId, addedAt: createdAt, addedBy: createdBy, duties: [] };
    for (const [position, member] of [employer, ...crew.workers].entries()) {
      const botId = byBinding.get(member.bindingId);
      if (!botId) throw new Error('Review the crew’s unlinked sender.');
      const key = { crewId: id, botId };
      const previous = current.findIndex(m => m.crewId === id && m.botId === botId);
      const data = { ...key, position, duties: member.duties, addedAt: member.addedAt, addedBy: member.addedBy };
      if (previous < 0) {
        changed.add(id);
        await tx.crewMembership.create({ data });
      } else if (!isDeepStrictEqual(current.splice(previous, 1)[0], data)) {
        await tx.crewMembership.update({ where: { crewId_botId: key }, data });
      }
    }
  }
  for (const { botId, crewId } of current) {
    changed.add(crewId);
    await tx.unitSpecialist.deleteMany({ where: { botId, authority: { crewId } } });
    await tx.crewMembership.delete({ where: { crewId_botId: { crewId, botId } } });
  }
  if (current.length) await tx.bot.updateMany({ where: { id: { in: current.map(m => m.botId) } },
    data: { revision: { increment: 1 } } });
  // Verify the reviewed join before bumping the affected unit revisions.
  await afterWrite?.();
  if (changed.size) {
    const units = await tx.unitAuthority.findMany({ where: { crewId: { in: [...changed] } } });
    for (const { unitId } of units) {
      await tx.unitAuthority.update({ where: { unitId }, data: { revision: { increment: 1 } } });
      await projectUnit(tx, unitId);
    }
  }
  for (const { id } of identities) if (!document.crews.some(c => c.id === id))
    await tx.crewIdentity.delete({ where: { id } });
}
