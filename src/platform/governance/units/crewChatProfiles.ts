import { chatPool, type AuthorityReader } from './authority';
import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews } from '../crews/crewRegistry';

type Db = AuthorityReader & Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'runtimeBinding' | 'groupRegistry' | 'unitChat' | 'pluginInstance' | 'botProfile' | 'auditLog' | 'operationalAssignment'>;

export interface CrewChatBot {
  bindingId: string;
  name: string;
  standing: 'employer' | 'worker' | 'solo';
  /** null: this bot is not in the group (or never saw it). */
  enrollmentStatus: EnrollmentStatus | null;
  standsAside: boolean;
  /** The profile this bot uses here; `derived` when Community Governor gave it (no direct choice). */
  inheritedCrewId?: string | null | undefined;
  profile: { id: string; name: string; direct: boolean; derived: boolean } | null;
  /** Whether this bot acts in the chat now (enrolled, not standing aside, with a profile). */
  acts: boolean;
  enabledPluginIds: string[];
}

export interface CrewChatOverview {
  chatId: string;

  crewId: string | null;
  unit: { id: string; kind: string; name: string; origin: string } | null;
  assignments: Array<{ id: string; profileId: string; name: string; routeKind: string; routeId: string; revision: number }>;
  routeOptions: Array<{ kind: 'solo' | 'crew'; id: string; name: string }>;
  bots: CrewChatBot[];
  /** Plugins two or more acting crew bots run here: each piece of work goes to one of them (synergetic, crewWork.ts). */
  sharedPluginIds: string[];
}

/**
 * Bot Profiles v2, the console's crew view of one group: every bot of the selected bot's crew (or the bot alone),
 * what each one uses there, and where their plugins overlap.
 */
export async function crewChatOverview(db: Db, input: { bindingId: string; chatId: string }): Promise<CrewChatOverview> {
  const document = await readCrews(db);
  const pool = await chatPool(db, input.chatId);
  const membership = pool && !pool.owner.crewId ? undefined : crewRoleOf(document, input.bindingId, pool?.owner.crewId ?? undefined);
  const crew = membership?.crew;
  const members: Array<{ bindingId: string; standing: CrewChatBot['standing'] }> = crew
    ? [{ bindingId: crew.employerBindingId, standing: 'employer' }, ...crew.workers.map((worker) => ({ bindingId: worker.bindingId, standing: 'worker' as const }))]
    : [{ bindingId: input.bindingId, standing: 'solo' }];
  const ids = members.map((member) => member.bindingId);
  const [bindings, groups, unitChat, assignments] = await Promise.all([
    db.runtimeBinding.findMany({ where: { account: { retiredAt: null, bot: { isNot: null } } }, select: { id: true, displayName: true, account: { select: { displayName: true, bot: { select: { name: true } } } } } }),
    db.groupRegistry.findMany({
      where: { runtimeBindingId: { in: ids }, chatId: input.chatId },
      select: { inheritedCrewId: true, runtimeBindingId: true, enrollmentStatus: true, standsAside: true,
        chatProfiles: { select: { botProfileId: true, directlyAttached: true, inheritedFromCommunityGroupId: true, botProfile: { select: { name: true } } }, orderBy: { id: 'asc' } } }
    }),
    db.unitChat.findUnique({ where: { chatId: input.chatId }, select: { origin: true, unit: { select: { id: true, kind: true, name: true } } } }),
    db.operationalAssignment.findMany({ where: { targetId: input.chatId, targetKind: { in: ['group', 'community'] }, active: true }, orderBy: { profileId: 'asc' } })
  ]);
  const bindingName = new Map(bindings.map((binding) => [binding.id, binding.account?.bot?.name ?? binding.account?.displayName ?? binding.displayName ?? binding.id]));
  const roster = document.crews.map(crew => ({ kind: 'crew' as const, id: crew.id, name: crew.name ?? [crew.employerBindingId, ...crew.workers.map(w => w.bindingId)]
    .map(id => bindingName.get(id) ?? id).sort().join(' + ') }));
  const solo = bindings.filter(binding => !crewRoleOf(document, binding.id)).map(binding => ({ kind: 'solo' as const, id: binding.id, name: bindingName.get(binding.id)! }));
  const assignedProfiles = assignments.length ? await db.botProfile.findMany({ where: { id: { in: assignments.map(assignment => assignment.profileId) } },
    select: { id: true, name: true } }) : [];
  const groupOf = new Map(groups.map((group) => [group.runtimeBindingId, group]));
  const profileIds = [...new Set(groups.flatMap((group) => group.chatProfiles.map((link) => link.botProfileId)))];
  const instances = profileIds.length
    ? await db.pluginInstance.findMany({ where: { botProfileId: { in: profileIds }, enabled: true }, select: { pluginId: true, botProfileId: true } })
    : [];
  const pluginsOf = (profileId: string) => instances.filter((row) => row.botProfileId === profileId).map((row) => row.pluginId).sort();

  const bots = members.map((member): CrewChatBot => {
    const group = groupOf.get(member.bindingId);
    const link = group ? [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached))[0] : undefined;
    const profile = link ? { id: link.botProfileId, name: link.botProfile.name, direct: link.directlyAttached, derived: link.inheritedFromCommunityGroupId !== null } : null;
    const acts = Boolean(group && group.enrollmentStatus === EnrollmentStatus.ENROLLED && !group.standsAside && profile);
    return {
      bindingId: member.bindingId, name: bindingName.get(member.bindingId) ?? member.bindingId, standing: member.standing,
      inheritedCrewId: group?.inheritedCrewId, enrollmentStatus: group?.enrollmentStatus ?? null, standsAside: group?.standsAside ?? false, profile, acts,
      enabledPluginIds: acts && profile ? pluginsOf(profile.id) : []
    };
  });
  const counts = new Map<string, number>();
  for (const bot of bots) for (const pluginId of bot.enabledPluginIds) counts.set(pluginId, (counts.get(pluginId) ?? 0) + 1);
  return {
    chatId: input.chatId,

    assignments: assignments.map(({ id, profileId, routeKind, routeId, revision }) => ({ id, profileId, routeKind, routeId, revision,
      name: assignedProfiles.find(row => row.id === profileId)?.name ?? profileId })),
    routeOptions: [...roster, ...solo],
    crewId: crew?.id ?? null,
    unit: unitChat ? { ...unitChat.unit, kind: String(unitChat.unit.kind), origin: String(unitChat.origin) } : null,
    bots,
    sharedPluginIds: [...counts].filter(([, count]) => count > 1).map(([pluginId]) => pluginId).sort()
  };
}

/**
 * A crew bot stops or resumes acting in a group without losing its profile choice (Bot Profiles v2: "doesn't act").
 */
export async function setChatStandsAside(db: Pick<PrismaClient, 'groupRegistry' | 'auditLog'>, input: {
  bindingId: string; chatId: string; standsAside: boolean; actor: string;
}): Promise<{ standsAside: boolean }> {
  const group = await db.groupRegistry.findUnique({
    where: { runtimeBindingId_chatId: { runtimeBindingId: input.bindingId, chatId: input.chatId } },
    select: { id: true, standsAside: true }
  });
  if (!group) throw new Error('That bot is not in this group.');
  if (group.standsAside !== input.standsAside) {
    await db.groupRegistry.update({ where: { id: group.id }, data: { standsAside: input.standsAside } });
    await db.auditLog.create({ data: {
      action: input.standsAside ? 'chat.profile.stood_aside' : 'chat.profile.resumed',
      groupId: group.id,
      targetJson: { chatId: input.chatId, bindingId: input.bindingId },
      metadataJson: { actor: input.actor }
    } });
  }
  return { standsAside: input.standsAside };
}
