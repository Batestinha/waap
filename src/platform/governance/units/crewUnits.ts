import { EnrollmentStatus, KnownAccessSourceKind, type PrismaClient } from '@prisma/client';
import { readCrews } from '../crews/crewRegistry';

type Db = Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'groupRegistry' | 'unitChat' | 'identityAccessRecord'>;

export interface CrewUnitChat {
  chatId: string;
  displayName: string;
  origin: string | null;
  bots: Array<{ bindingId: string; profile: { id: string; name: string; follows: boolean } | null; acts: boolean }>;
}

export interface CrewUnit {
  /** null: chats that belong to no community or group unit yet (Bot Profiles off, or no bot acts there). */
  id: string | null;
  kind: string | null;
  name: string;
  rootChatId: string | null;
  members: number;
  chats: CrewUnitChat[];
}

/**
 * Bot Profiles v2, the Crews page's Communities tab: the communities and groups the crew's bots manage, each chat in
 * them, and what every crew bot uses there. Members count each person once across the unit's chats.
 */
export async function crewUnits(db: Db, input: { crewId: string }): Promise<{ crewId: string; units: CrewUnit[] }> {
  const document = await readCrews(db);
  const crew = document.crews.find((candidate) => candidate.id === input.crewId);
  if (!crew) throw new Error('Unknown crew.');
  const members = [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)];
  const groups = await db.groupRegistry.findMany({
    where: { runtimeBindingId: { in: members }, enrollmentStatus: EnrollmentStatus.ENROLLED },
    select: { runtimeBindingId: true, chatId: true, displayName: true, standsAside: true,
      chatProfiles: { select: { botProfileId: true, directlyAttached: true, botProfile: { select: { name: true } } }, orderBy: { id: 'asc' } } }
  });
  const chatIds = [...new Set(groups.map((group) => group.chatId))];
  const unitChats = chatIds.length ? await db.unitChat.findMany({
    where: { chatId: { in: chatIds } },
    select: { chatId: true, origin: true, unit: { select: { id: true, kind: true, name: true, rootChatId: true } } }
  }) : [];
  const unitOf = new Map(unitChats.map((row) => [row.chatId, row]));
  const memberRows = chatIds.length ? await db.identityAccessRecord.findMany({
    where: { active: true, sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_MEMBER, KnownAccessSourceKind.MANAGED_GROUP_ADMIN] },
      group: { is: { chatId: { in: chatIds }, runtimeBindingId: { in: members } } } },
    select: { identityId: true, group: { select: { chatId: true } } }
  }) : [];

  const units = new Map<string, CrewUnit & { people: Set<string> }>();
  for (const chatId of chatIds) {
    const row = unitOf.get(chatId);
    const key = row?.unit.id ?? '';
    const unit = units.get(key) ?? { id: row?.unit.id ?? null, kind: row ? String(row.unit.kind) : null, name: row?.unit.name ?? 'Not in a community or group yet',
      rootChatId: row?.unit.rootChatId ?? null, members: 0, chats: [], people: new Set<string>() };
    units.set(key, unit);
    const copies = groups.filter((group) => group.chatId === chatId);
    unit.chats.push({
      chatId,
      displayName: copies.find((group) => group.displayName)?.displayName ?? chatId,
      origin: row ? String(row.origin) : null,
      bots: members.map((bindingId) => {
        const group = copies.find((copy) => copy.runtimeBindingId === bindingId);
        const link = group ? [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached))[0] : undefined;
        return { bindingId, profile: link ? { id: link.botProfileId, name: link.botProfile.name, follows: !link.directlyAttached } : null,
          acts: Boolean(group && !group.standsAside && link) };
      })
    });
    for (const member of memberRows) if (member.group?.chatId === chatId) unit.people.add(member.identityId);
  }
  const ordered = [...units.values()].map(({ people, ...unit }) => ({
    ...unit,
    members: people.size,
    chats: unit.chats.sort((left, right) => Number(right.chatId === unit.rootChatId) - Number(left.chatId === unit.rootChatId)
      || left.displayName.localeCompare(right.displayName))
  }));
  // Communities first, then groups, then chats without a unit.
  const rank = (unit: CrewUnit) => unit.kind === 'COMMUNITY' ? 0 : unit.kind ? 1 : 2;
  return { crewId: crew.id, units: ordered.sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name)) };
}

