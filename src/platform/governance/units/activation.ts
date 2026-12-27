import type { Prisma } from '@prisma/client';
import { copyProfileIn } from '../../bots/botService';
import { projectUnit } from './authority';

type Party = { crewId: string } | { soloBotId: string };
export async function activate(tx: Prisma.TransactionClient, unitId: string, party: Party,
  plan?: { primary: string; copies: { id: string; inactive: boolean; specialists: string[] }[] }) {
  const profiles = new Map<string,string>();
  for (const source of plan?.copies ?? []) {
    const original = await tx.botProfile.findUniqueOrThrow({ where: { id: source.id } });
    const copy = await copyProfileIn(tx, source.id, original.name);
    await tx.unitProfile.create({ data: { unitId, profileId: copy.id, importedFrom: source.id, retired: source.inactive } });
    profiles.set(source.id, copy.id);
  }
  const defaultProfileId = plan ? profiles.get(plan.primary)! : (await tx.botProfile.create({
    data: { name: 'Default', kind: 'GROUP_BUNDLE', ownership: { create: { unitId } } }
  })).id;
  await tx.unitAuthority.create({ data: { unitId, ...party, defaultProfileId } });
  for (const source of plan?.copies ?? []) for (const botId of source.specialists)
    await tx.unitSpecialist.create({ data: { unitId, botId, profileId: profiles.get(source.id)! } });
  // Retain item and receipt IDs. A collection moves only with a verified source unit and party.
  const legacyParty = 'crewId' in party ? party.crewId : 'solo/' + (await tx.bot.findUniqueOrThrow({
    where: { id: party.soloBotId }, select: { account: { select: { runtimeBinding: { select: { id: true } } } } }
  })).account.runtimeBinding?.id;
  if (await tx.pluginCrewItem.count({ where: { sourceUnitId: unitId, crewId: { not: legacyParty } } }))
    throw new Error('Review conflicting plugin collection owners before activation.');
  await tx.pluginCrewItem.updateMany({ where: { sourceUnitId: unitId, crewId: legacyParty }, data: { crewId: 'unit/' + unitId } });
  await projectUnit(tx, unitId);
}
