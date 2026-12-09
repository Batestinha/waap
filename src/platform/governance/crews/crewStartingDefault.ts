import { EnrollmentStatus, type Prisma, type PrismaClient } from '@prisma/client';

/**
 * Bot Profiles v2: a crew's starting default is the setup a bot gets when it joins the crew, or when an operator
 * applies it: the profile it uses in each chat, and in private chats with each person. It is only a starting point:
 * each crew bot's setup is its own afterwards, and applying it never changes what a bot already has.
 */
export interface CrewStartingDefault {
  capturedFrom: string;
  capturedAt: string;
  capturedBy: string;
  /** botProfileId null: the bot does not act in the chat (stands aside). */
  chats: Array<{ chatId: string; botProfileId: string | null }>;
  /** botProfileIds null: the bot does not act in the person's private chat; otherwise their private-only profiles. */
  people: Array<{ identityId: string; botProfileIds: string[] | null }>;
}

export interface StartingDefaultPlan {
  bindingId: string;
  /** `enroll`: the bot only discovered the group; the default's profile enrolls it (an ignored or left group is never touched). */
  chats: Array<{ groupId: string; chatId: string; botProfileId: string | null; enroll?: boolean | undefined }>;
  people: Array<{ identityId: string; botProfileIds: string[] | null }>;
}

type Db = Pick<PrismaClient, 'groupRegistry' | 'privateChatProfile' | 'chatProfile' | 'botProfile'>;

export function parseStartingDefault(value: unknown): CrewStartingDefault | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Partial<CrewStartingDefault>;
  const chats = (Array.isArray(raw.chats) ? raw.chats : []).flatMap((chat) =>
    chat && typeof chat.chatId === 'string' && (chat.botProfileId === null || typeof chat.botProfileId === 'string')
      ? [{ chatId: chat.chatId, botProfileId: chat.botProfileId }] : []);
  const people = (Array.isArray(raw.people) ? raw.people : []).flatMap((person) =>
    person && typeof person.identityId === 'string'
      && (person.botProfileIds === null || (Array.isArray(person.botProfileIds) && person.botProfileIds.every((id) => typeof id === 'string')))
      ? [{ identityId: person.identityId, botProfileIds: person.botProfileIds === null ? null : [...person.botProfileIds] }] : []);
  return { capturedFrom: String(raw.capturedFrom ?? ''), capturedAt: String(raw.capturedAt ?? ''), capturedBy: String(raw.capturedBy ?? ''), chats, people };
}

/** A bot's own choices as a starting default: profiles set on chats directly (not Governor's), stand-asides, private chats. */
export async function captureStartingDefault(db: Db, bindingId: string, actor: string, now: Date): Promise<CrewStartingDefault> {
  const groups = await db.groupRegistry.findMany({
    where: { runtimeBindingId: bindingId, enrollmentStatus: EnrollmentStatus.ENROLLED },
    select: { chatId: true, standsAside: true, chatProfiles: { where: { directlyAttached: true }, select: { botProfileId: true }, orderBy: { id: 'asc' } } },
    orderBy: { chatId: 'asc' }
  });
  const chats = groups.flatMap((group): CrewStartingDefault['chats'] => group.standsAside
    ? [{ chatId: group.chatId, botProfileId: null }]
    : group.chatProfiles[0] ? [{ chatId: group.chatId, botProfileId: group.chatProfiles[0].botProfileId }] : []);
  const rows = await db.privateChatProfile.findMany({ where: { runtimeBindingId: bindingId }, select: { identityId: true, botProfileId: true }, orderBy: { createdAt: 'asc' } });
  const byPerson = new Map<string, string[] | null>();
  for (const row of rows) {
    const current = byPerson.get(row.identityId);
    if (current === null) continue;
    byPerson.set(row.identityId, row.botProfileId === null ? null : [...(current ?? []), row.botProfileId]);
  }
  return { capturedFrom: bindingId, capturedAt: now.toISOString(), capturedBy: actor, chats,
    people: [...byPerson].map(([identityId, botProfileIds]) => ({ identityId, botProfileIds })) };
}

/** What applying the default would add for a bot: chats it is enrolled in without a choice yet, people it has no row for. */
export async function planStartingDefault(db: Db, startingDefault: CrewStartingDefault, bindingId: string): Promise<StartingDefaultPlan> {
  // Profiles deleted since the default was captured are left out.
  const named = [...new Set([...startingDefault.chats.flatMap((chat) => chat.botProfileId ? [chat.botProfileId] : []),
    ...startingDefault.people.flatMap((person) => person.botProfileIds ?? [])])];
  const live = new Set(named.length ? (await db.botProfile.findMany({ where: { id: { in: named } }, select: { id: true } })).map((row) => row.id) : []);
  const wanted = new Map(startingDefault.chats
    .filter((chat) => chat.botProfileId === null || live.has(chat.botProfileId))
    .map((chat) => [chat.chatId, chat.botProfileId]));
  const groups = wanted.size ? await db.groupRegistry.findMany({
    where: { runtimeBindingId: bindingId, enrollmentStatus: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.DISCOVERED] }, chatId: { in: [...wanted.keys()] } },
    select: { id: true, chatId: true, standsAside: true, enrollmentStatus: true, _count: { select: { chatProfiles: true } } }
  }) : [];
  const chats = groups
    .filter((group) => !group.standsAside && group._count.chatProfiles === 0)
    // Standing aside in a group the bot only discovered changes nothing: it doesn't act there anyway.
    .filter((group) => group.enrollmentStatus === EnrollmentStatus.ENROLLED || wanted.get(group.chatId))
    .map((group) => ({ groupId: group.id, chatId: group.chatId, botProfileId: wanted.get(group.chatId) ?? null,
      ...(group.enrollmentStatus === EnrollmentStatus.DISCOVERED ? { enroll: true } : {}) }))
    .sort((left, right) => left.chatId.localeCompare(right.chatId));
  const identityIds = startingDefault.people.map((person) => person.identityId);
  const existing = identityIds.length ? new Set((await db.privateChatProfile.findMany({
    where: { runtimeBindingId: bindingId, identityId: { in: identityIds } }, select: { identityId: true }
  })).map((row) => row.identityId)) : new Set<string>();
  const people = startingDefault.people
    .filter((person) => !existing.has(person.identityId))
    .map((person) => ({ identityId: person.identityId, botProfileIds: person.botProfileIds === null ? null : person.botProfileIds.filter((id) => live.has(id)) }))
    .filter((person) => person.botProfileIds === null || person.botProfileIds.length > 0);
  return { bindingId, chats, people };
}

export async function applyStartingDefault(tx: Prisma.TransactionClient | Db, plan: StartingDefaultPlan): Promise<{ chats: number; people: number }> {
  for (const chat of plan.chats) {
    if (chat.botProfileId === null) {
      await tx.groupRegistry.update({ where: { id: chat.groupId }, data: { standsAside: true } });
    } else {
      await tx.chatProfile.createMany({ data: [{ botProfileId: chat.botProfileId, groupId: chat.groupId, directlyAttached: true }], skipDuplicates: true });
      if (chat.enroll) {
        await tx.groupRegistry.updateMany({ where: { id: chat.groupId, enrollmentStatus: EnrollmentStatus.DISCOVERED }, data: { enrollmentStatus: EnrollmentStatus.ENROLLED } });
      }
    }
  }
  for (const person of plan.people) {
    await tx.privateChatProfile.createMany({
      data: person.botProfileIds === null
        ? [{ runtimeBindingId: plan.bindingId, identityId: person.identityId, botProfileId: null, origin: 'CREW_DEFAULT' }]
        : person.botProfileIds.map((botProfileId) => ({ runtimeBindingId: plan.bindingId, identityId: person.identityId, botProfileId, origin: 'CREW_DEFAULT' })),
      skipDuplicates: true
    });
  }
  return { chats: plan.chats.length, people: plan.people.length };
}
