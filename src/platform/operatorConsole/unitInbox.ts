import type { PrismaClient } from '@prisma/client';
import { unitAvatars } from './unitDirectory';
import { readInboxListState } from '../chatState/chatStateReads';
import type { InboxAccountRead } from '../governance/units/crewInbox';
import type { InboxChat } from './crewInboxContract';

export const UNASSIGNED = 'unassigned';
export interface UnitSummary {
  id: string;
  name: string;
  kind: string;
  owner: string;
  avatar?: string | undefined;
  members?: string[];
  bindings: string[];
  crewId: string;
  latest: string | null;
  unread: number;
}
export interface UnitMenu {
  units: UnitSummary[];
  selected: string;
  matches: string[];
  elsewhere: number;
}

const normalize = (address: string) => address.replace(/:\d+@/, '@').replace(/@s\.whatsapp\.net$/, '@c.us');
const thread = (binding: string, address: string) => binding + '|' + normalize(address);

/** A projection of relationships, never a grant. A thread stays on the account that received it. */
export class UnitThreads {
  readonly groups = new Map<string, string>();
  readonly privateLinks = new Map<string, Set<string>>();
  readonly linkedHistory = new Map<string, Set<string>>();

  link(unit: string, binding: string, address: string, historical = false) {
    const key = thread(binding, address);
    const links = this.privateLinks.get(key) ?? new Set<string>();
    links.add(unit);
    this.privateLinks.set(key, links);
    if (historical) {
      const accounts = this.linkedHistory.get(unit) ?? new Set<string>();
      accounts.add(binding);
      this.linkedHistory.set(unit, accounts);
    }
  }

  owners(chatId: string, bindings: string[], aliases: string[] = []) {
    if (chatId.endsWith('@g.us')) return new Set([this.groups.get(chatId) ?? UNASSIGNED]);
    const links = new Set<string>();
    for (const binding of bindings) for (const address of [chatId, ...aliases]) {
      for (const unit of this.privateLinks.get(thread(binding, address)) ?? []) links.add(unit);
    }
    if (!links.size) links.add(UNASSIGNED);
    return links;
  }

  contains(unit: UnitSummary, chat: InboxChat) {
    if (chat.kind === 'community' && chat.unitId && this.groups.has(chat.id)) return this.groups.get(chat.id) === unit.id;
    const ids = this.owners(chat.id, chat.threadBindingId ? [chat.threadBindingId] : unit.bindings, chat.aliases);
    if (ids.size > 1) chat.shared = true;
    return ids.has(unit.id);
  }

  searchKeys(unit: UnitSummary, bindings: string[]) {
    const unassigned = unit.id === UNASSIGNED;
    const groups = [...this.groups].filter(([, id]) => unassigned || id === unit.id).map(([id]) => id);
    const threads = [...this.privateLinks].filter(([, ids]) => unassigned || ids.has(unit.id))
      .map(([key]) => key).filter(key => bindings.includes(key.split('|')[0]!));
    return { groups, threads, unassigned };
  }
}

/** Build relationships in batches. Do not fetch a crew inbox, transcript or plugin catalog per unit. */
export async function unitIndex(db: PrismaClient) {
  const [rows, bots, links, former] = await Promise.all([
    db.unit.findMany({ where: { authority: { isNot: null } }, select: {
      id: true, name: true, kind: true, chats: { select: { chatId: true } },
      authority: { select: { crewId: true, soloBotId: true, crew: { select: { name: true } } } }
    }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    db.bot.findMany({ select: { id: true, name: true, binding: { select: { id: true } },
      memberships: { select: { crewId: true, position: true } } }, orderBy: { id: 'asc' } }),
    db.$queryRaw<Array<{ unit: string; binding: string; address: string; direct: boolean }>>`
      WITH serving AS (
        SELECT a."unitId" AS unit, r.id AS binding, w."identityId" AS self
        FROM "UnitAuthority" a LEFT JOIN "CrewMembership" c ON c."crewId"=a."crewId"
        JOIN "Bot" b ON b.id=COALESCE(a."soloBotId",c."botId")
        JOIN "WhatsAppAccount" w ON w.id=b."whatsAppAccountId"
        JOIN "RuntimeBinding" r ON r."whatsAppAccountId"=w.id
      ), people AS (
        SELECT unit,binding,u."ownerIdentityId" AS person,false AS direct FROM serving JOIN "Unit" u ON u.id=unit WHERE u.kind='PERSONAL'
        UNION SELECT unit,binding,self,false FROM serving JOIN "Unit" u ON u.id=unit WHERE u.kind='BOT'
        UNION SELECT unit,binding,g."identityId",false FROM serving JOIN "UnitGrant" g ON g."unitId"=unit
          WHERE g.access IN ('INVITED','APPROVED','REGISTERED','VERIFIED')
        UNION SELECT unit,binding,m."identityId",false FROM serving
          JOIN "IdentityAccessRecord" m ON m."unitId"=unit
          JOIN "GroupRegistry" g ON g.id=m."groupId" AND g."enrollmentStatus"='ENROLLED'
          JOIN "UnitChat" uc ON uc."chatId"=g."chatId" AND uc."unitId"=unit
          WHERE m.active AND m."sourceKind" IN ('MANAGED_GROUP_MEMBER','MANAGED_GROUP_ADMIN')
        UNION SELECT p."unitId",c."runtimeBindingId",c."identityId",true
          FROM "PrivateChatProfile" c JOIN "UnitProfile" p ON p."profileId"=c."botProfileId" WHERE c.origin='DIRECT'
        UNION SELECT "unitId","runtimeBindingId","identityId",true FROM "FlowSession"
          WHERE "unitId" IS NOT NULL AND ("conversationContext"='PRIVATE' OR "chatId" NOT LIKE '%@g.us')
        UNION SELECT "unitId","runtimeBindingId","identityId",true FROM "PrivateContextChoice" WHERE "unitId" IS NOT NULL
      )
      SELECT DISTINCT unit,binding,address,direct FROM people p JOIN "WaIdentity" i ON i.id=p.person
        CROSS JOIN LATERAL (SELECT i.wid AS address UNION SELECT a.wid FROM "WaIdentityAlias" a WHERE a."identityId"=p.person) addr
      WHERE NOT EXISTS (SELECT 1 FROM "UnitGrant" g WHERE g."unitId"=unit AND g."identityId"=p.person AND g.access='BLOCKED')`,
    db.dismantledChat.findMany({ where: { formerUnitId: { not: null } }, select: { formerUnitId: true, chatId: true } })
  ]);
  const threads = new UnitThreads();
  const units = new Map<string, UnitSummary>();
  const all = bots.map(b => b.binding.id);
  for (const row of rows) {
    const a = row.authority!;
    const pool = bots.flatMap(bot => {
      const rank = a.crewId ? bot.memberships.find(m => m.crewId === a.crewId)?.position : bot.id === a.soloBotId ? 0 : undefined;
      return rank === undefined ? [] : [{ bot, rank }];
    }).sort((a,b) => a.rank - b.rank);
    const bindings = pool.map(m => m.bot.binding.id);
    units.set(row.id, { id: row.id, name: row.name, kind: row.kind, owner: a.crew?.name || pool.map(m => m.bot.name).join(' + '),
      members: pool.map(m => m.bot.name), bindings, crewId: a.crewId ?? bindings[0] ?? '', latest: null, unread: 0 });
    for (const chat of row.chats) threads.groups.set(chat.chatId, row.id);
  }
  for (const chat of former) if (chat.formerUnitId && units.has(chat.formerUnitId) && !threads.groups.has(chat.chatId))
    threads.groups.set(chat.chatId, chat.formerUnitId);
  for (const link of links) if (units.has(link.unit)) threads.link(link.unit, link.binding, link.address, link.direct);
  units.set(UNASSIGNED, { id: UNASSIGNED, name: 'Unassigned', kind: 'UNASSIGNED', owner: '', bindings: all,
    crewId: all[0] ?? '', latest: null, unread: 0 });
  return { units, threads, all };
}

export async function unitMenu(db: PrismaClient, options: { selected?: string | undefined; chatId?: string | undefined; binding?: string | undefined }): Promise<UnitMenu> {
  const { units, threads, all } = await unitIndex(db);
  const avatars = await unitAvatars(db);
  for (const unit of units.values()) unit.avatar = avatars.get(unit.id);
  const chats = await db.waChat.findMany({ where: { runtimeBindingId: { in: all }, lastMessageAt: { not: null } },
    select: { runtimeBindingId: true, chatId: true, lastMessageAt: true } });
  const unread = new Map<string, Set<string>>();
  const batches = new Map<string, InboxAccountRead[]>();
  for (const c of chats) {
    const batch = batches.get(c.runtimeBindingId) ?? [];
    batch.push({ chatId: c.chatId, bindingId: c.runtimeBindingId, aliases: [] });
    batches.set(c.runtimeBindingId, batch);
    const time = c.lastMessageAt!.toISOString();
    for (const id of threads.owners(c.chatId, [c.runtimeBindingId])) {
      const unit = units.get(id);
      if (unit && (!unit.latest || time > unit.latest)) unit.latest = time;
    }
  }
  for (const [binding, batch] of batches) {
    const states = await readInboxListState(db, batch, true);
    for (const [chat, state] of states) if (state.markedUnread || state.unreadCount) {
      unread.set(chat.endsWith('@g.us') ? chat : thread(binding, chat), threads.owners(chat, [binding]));
    }
  }
  for (const owners of unread.values()) for (const id of owners) {
    const unit = units.get(id);
    if (unit) unit.unread++;
  }
  const list = [...units.values()].sort((a,b) => (b.latest ?? '').localeCompare(a.latest ?? ''));
  const matches = options.chatId ? [...threads.owners(options.chatId, options.binding ? [options.binding] : all)] : [];
  const selected = options.selected && units.has(options.selected) ? options.selected :
    matches.length === 1 ? matches[0]! : list.find(u => u.latest)?.id ?? '';
  return { units: list, matches, selected, elsewhere: [...unread.values()].filter(ids => !ids.has(selected)).length };
}
