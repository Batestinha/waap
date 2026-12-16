import type { PrismaClient } from '@prisma/client';
import { readCrews } from '../crews/crewRegistry';

type Db = Pick<PrismaClient, 'chatProfile' | 'privateChatProfile' | 'runtimeBinding'> & Partial<Pick<PrismaClient, 'botSetting' | 'botRoute' | 'crewProfileRule'>>;

export interface ProfileUsage {
  botProfileId: string;
  crewRules?: number;

  /** Every bot that uses the profile, with the groups it uses it in and how many people have it privately. */
  bots: Array<{
    bindingId: string;
    name: string;
    /** The crew it belongs to (its employer's id), or its own id for a bot that works alone. */
    crewId: string;
    standing: 'employer' | 'worker' | 'solo';
    chats: Array<{ chatId: string; displayName: string; direct: boolean; derived: boolean; acts: boolean }>;
    privatePeople: number;
    routes?: Array<{ surface: string; inherited: boolean }>;
  }>;
}

/** Bot Profiles v2: where a profile of the shared library is used, by any bot (the Bot Profiles page's "Used in"). */
export async function profileUsage(db: Db, botProfileId: string): Promise<ProfileUsage> {
  const [links, privateRows, routes, ruleCount] = await Promise.all([
    db.chatProfile.findMany({
      where: { botProfileId },
      select: { directlyAttached: true, inheritedFromCommunityGroupId: true,
        group: { select: { runtimeBindingId: true, chatId: true, displayName: true, enrollmentStatus: true, standsAside: true } } },
      orderBy: { id: 'asc' }
    }),
    db.privateChatProfile.groupBy({ by: ['runtimeBindingId'], where: { botProfileId }, _count: { _all: true } }),
    db.botRoute?.findMany({ where: { profileId: botProfileId }, select: { surface: true, inheritedCrewId: true,
      bot: { select: { account: { select: { runtimeBinding: { select: { id: true } } } } } } } }) ?? [],
    db.crewProfileRule?.count({ where: { profileId: botProfileId } }) ?? 0
  ]);
  const bindingIds = [...new Set([...links.map((link) => link.group.runtimeBindingId), ...privateRows.map((row) => row.runtimeBindingId),
    ...routes.flatMap(r => r.bot.account.runtimeBinding?.id ? [r.bot.account.runtimeBinding.id] : [])])];
  const bindings = bindingIds.length ? await db.runtimeBinding.findMany({ where: { id: { in: bindingIds } },
    select: { id: true, displayName: true, account: { select: { displayName: true, bot: { select: { name: true } } } } } }) : [];
  const nameOf = new Map(bindings.map((binding) => [binding.id, binding.account?.bot?.name ?? binding.account?.displayName ?? binding.displayName ?? binding.id]));
  const peopleOf = new Map(privateRows.map((row) => [row.runtimeBindingId, row._count._all]));
  const settings = db.botSetting && typeof db.botSetting.findUnique === 'function' ? db as Pick<PrismaClient, 'botSetting'> : null;
  const crews = settings ? (await readCrews(settings)).crews : [];
  const crewOf = (bindingId: string): { crewId: string; standing: 'employer' | 'worker' | 'solo' } => {
    const crew = crews.find((candidate) => candidate.employerBindingId === bindingId || candidate.workers.some((worker) => worker.bindingId === bindingId));
    return crew ? { crewId: crew.id, standing: crew.employerBindingId === bindingId ? 'employer' : 'worker' } : { crewId: bindingId, standing: 'solo' };
  };
  return {
    botProfileId, ...(ruleCount ? { crewRules: ruleCount } : {}),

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
      ...(routes.length ? { routes: routes.filter(r => r.bot.account.runtimeBinding?.id === bindingId)
        .map(r => ({ surface: r.surface, inherited: !!r.inheritedCrewId })) } : {}),
      privatePeople: peopleOf.get(bindingId) ?? 0
    })).sort((left, right) => left.name.localeCompare(right.name))
  };
}
