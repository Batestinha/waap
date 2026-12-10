import type { PrismaClient } from '@prisma/client';
import { readCrews } from '../crews/crewRegistry';
import { readProfilesMode } from './unitResolver';

type Db = Pick<PrismaClient, 'chatProfile' | 'privateChatProfile' | 'runtimeBinding'> & Partial<Pick<PrismaClient, 'botSetting'>>;

export interface ProfileUsage {
  botProfileId: string;
  profilesV2: boolean;
  /** Every bot that uses the profile, with the groups it uses it in and how many people have it privately. */
  bots: Array<{
    bindingId: string;
    name: string;
    /** The crew it belongs to (its employer's id), or its own id for a bot that works alone. */
    crewId: string;
    standing: 'employer' | 'worker' | 'solo';
    chats: Array<{ chatId: string; displayName: string; direct: boolean; derived: boolean; acts: boolean }>;
    privatePeople: number;
  }>;
}

/** Bot Profiles v2: where a profile of the shared library is used, by any bot (the Bot Profiles page's "Used in"). */
export async function profileUsage(db: Db, botProfileId: string): Promise<ProfileUsage> {
  const [links, privateRows] = await Promise.all([
    db.chatProfile.findMany({
      where: { botProfileId },
      select: { directlyAttached: true, inheritedFromCommunityGroupId: true,
        group: { select: { runtimeBindingId: true, chatId: true, displayName: true, enrollmentStatus: true, standsAside: true } } },
      orderBy: { id: 'asc' }
    }),
    db.privateChatProfile.groupBy({ by: ['runtimeBindingId'], where: { botProfileId }, _count: { _all: true } })
  ]);
  const bindingIds = [...new Set([...links.map((link) => link.group.runtimeBindingId), ...privateRows.map((row) => row.runtimeBindingId)])];
  const bindings = bindingIds.length ? await db.runtimeBinding.findMany({ where: { id: { in: bindingIds } },
    select: { id: true, displayName: true, account: { select: { displayName: true } } } }) : [];
  const nameOf = new Map(bindings.map((binding) => [binding.id, binding.account?.displayName ?? binding.displayName ?? binding.id]));
  const peopleOf = new Map(privateRows.map((row) => [row.runtimeBindingId, row._count._all]));
  const settings = db.botSetting && typeof db.botSetting.findUnique === 'function' ? db as Pick<PrismaClient, 'botSetting'> : null;
  const crews = settings ? (await readCrews(settings)).crews : [];
  const crewOf = (bindingId: string): { crewId: string; standing: 'employer' | 'worker' | 'solo' } => {
    const crew = crews.find((candidate) => candidate.employerBindingId === bindingId || candidate.workers.some((worker) => worker.bindingId === bindingId));
    return crew ? { crewId: crew.id, standing: crew.employerBindingId === bindingId ? 'employer' : 'worker' } : { crewId: bindingId, standing: 'solo' };
  };
  return {
    botProfileId,
    profilesV2: settings ? (await readProfilesMode(settings)).v2 : false,
    bots: bindingIds.map((bindingId) => ({
      bindingId,
      name: nameOf.get(bindingId) ?? bindingId,
      ...crewOf(bindingId),
      chats: links.filter((link) => link.group.runtimeBindingId === bindingId).map((link) => ({
        chatId: link.group.chatId,
        displayName: link.group.displayName ?? link.group.chatId,
        direct: link.directlyAttached,
        derived: link.inheritedFromCommunityGroupId !== null,
        acts: String(link.group.enrollmentStatus) === 'ENROLLED' && !link.group.standsAside
      })).sort((left, right) => left.displayName.localeCompare(right.displayName)),
      privatePeople: peopleOf.get(bindingId) ?? 0
    })).sort((left, right) => left.name.localeCompare(right.name))
  };
}
