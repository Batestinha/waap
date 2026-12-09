import type { PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews } from '../crews/crewRegistry';
import { PrivateContextResolver, type PrivateContext } from './privateContextResolver';
import { UnitResolver, readProfilesMode } from './unitResolver';

type Db = PrismaClient;

export interface CrewPersonBot {
  bindingId: string;
  name: string;
  standing: 'employer' | 'worker' | 'solo';
  /** This bot does nothing in the person's private chat. */
  standsAside: boolean;
  /** Profiles given to the person directly (not through a group or community). */
  privateProfiles: Array<{ id: string; name: string; origin: string }>;
  /** Every profile the bot uses with the person: from their groups and communities, and the private-only ones. */
  contexts: PrivateContext[];
}

export interface CrewPersonOverview {
  chatId: string;
  identityId: string | null;
  profilesV2: boolean;
  crewId: string | null;
  bots: CrewPersonBot[];
}

/** The person behind a private chat id (their phone number or @lid, or an alias of either). */
async function identityForChat(db: Pick<Db, 'waIdentity' | 'waIdentityAlias'>, chatId: string): Promise<string | null> {
  const direct = await db.waIdentity.findUnique({ where: { wid: chatId }, select: { id: true } });
  if (direct) return direct.id;
  const alias = await db.waIdentityAlias.findUnique({ where: { wid: chatId }, select: { identityId: true } });
  return alias?.identityId ?? null;
}

async function membersOf(db: Pick<Db, 'botSetting'>, bindingId: string) {
  const membership = crewRoleOf(await readCrews(db), bindingId);
  const crew = membership?.crew;
  return {
    crewId: crew?.id ?? null,
    members: crew
      ? [{ bindingId: crew.employerBindingId, standing: 'employer' as const }, ...crew.workers.map((worker) => ({ bindingId: worker.bindingId, standing: 'worker' as const }))]
      : [{ bindingId, standing: 'solo' as const }]
  };
}

/**
 * Bot Profiles v2, the console's crew view of one person: for every bot of the selected bot's crew, the profiles it
 * uses in their private chat and where each comes from.
 */
export async function crewPersonOverview(db: Db, input: { bindingId: string; chatId: string }): Promise<CrewPersonOverview> {
  const identityId = await identityForChat(db, input.chatId);
  const { crewId, members } = await membersOf(db, input.bindingId);
  const profilesV2 = (await readProfilesMode(db)).v2;
  const bindings = await db.runtimeBinding.findMany({ where: { id: { in: members.map((member) => member.bindingId) } },
    select: { id: true, displayName: true, account: { select: { displayName: true } } } });
  const nameOf = new Map(bindings.map((binding) => [binding.id, binding.account?.displayName ?? binding.displayName ?? binding.id]));
  const rows = identityId ? await db.privateChatProfile.findMany({
    where: { identityId, runtimeBindingId: { in: members.map((member) => member.bindingId) } },
    select: { runtimeBindingId: true, botProfileId: true, origin: true, botProfile: { select: { name: true } } },
    orderBy: { createdAt: 'asc' }
  }) : [];
  const bots: CrewPersonBot[] = [];
  for (const member of members) {
    const own = rows.filter((row) => row.runtimeBindingId === member.bindingId);
    const contexts = identityId && profilesV2
      ? await new PrivateContextResolver(db, member.bindingId, new UnitResolver(db, member.bindingId)).contextsFor(identityId)
      : [];
    bots.push({
      bindingId: member.bindingId, name: nameOf.get(member.bindingId) ?? member.bindingId, standing: member.standing,
      standsAside: own.some((row) => row.botProfileId === null),
      privateProfiles: own.flatMap((row) => row.botProfileId ? [{ id: row.botProfileId, name: row.botProfile?.name ?? row.botProfileId, origin: row.origin }] : []),
      contexts
    });
  }
  return { chatId: input.chatId, identityId, profilesV2, crewId, bots };
}

export type PersonProfileChange =
  | { kind: 'add'; botProfileId: string }
  | { kind: 'remove'; botProfileId: string }
  | { kind: 'stand-aside' }
  | { kind: 'resume' };

/** Gives a person a private-only profile with one bot, takes it away, or makes the bot stay out of their private chat. */
export async function changePersonProfiles(db: Db, input: { bindingId: string; chatId: string; change: PersonProfileChange; actor: string }): Promise<{ ok: true }> {
  const identityId = await identityForChat(db, input.chatId);
  if (!identityId) throw new Error('This chat is not with a known person yet.');
  const where = { runtimeBindingId: input.bindingId, identityId };
  const change = input.change;
  if (change.kind === 'add') {
    const profile = await db.botProfile.findUnique({ where: { id: change.botProfileId }, select: { id: true, kind: true } });
    if (!profile || String(profile.kind) === 'GLOBAL') throw new Error('Choose a Bot Profile from the library.');
    await db.privateChatProfile.createMany({ data: [{ ...where, botProfileId: change.botProfileId, origin: 'DIRECT' }], skipDuplicates: true });
  } else if (change.kind === 'remove') {
    await db.privateChatProfile.deleteMany({ where: { ...where, botProfileId: change.botProfileId } });
  } else if (change.kind === 'stand-aside') {
    await db.privateChatProfile.createMany({ data: [{ ...where, botProfileId: null, origin: 'DIRECT' }], skipDuplicates: true });
  } else {
    await db.privateChatProfile.deleteMany({ where: { ...where, botProfileId: null } });
  }
  await db.auditLog.create({ data: {
    action: `person.profile.${change.kind}`,
    targetJson: { bindingId: input.bindingId, identityId, ...('botProfileId' in change ? { botProfileId: change.botProfileId } : {}) },
    metadataJson: { actor: input.actor }
  } });
  return { ok: true };
}
