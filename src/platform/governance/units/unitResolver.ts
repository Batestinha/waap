import { activeUnit, chatPool, serving, type AuthorityReader } from './authority';
import { resolveRuntimeBindingId } from '../../tenancy/accountTenant';
import { currentUnitClockContext } from '../scopes/unitClockContext';
import { EnrollmentStatus, type PrismaClient } from '@prisma/client';

type ResolverDb = AuthorityReader & Pick<PrismaClient, 'groupRegistry' | 'unitChat' | 'unit' | 'chatProfile'>;

/** A unit owns chat data. Each serving bot selects its settings through its own chat profile. */
export class UnitResolver {
  constructor(private readonly db: ResolverDb, private readonly runtimeBindingId: string) {}

  /** This bot's Bot Profile in an enrolled group it acts in; null when it stands aside or has none. */
  async profileForChat(chatId: string): Promise<string | null> {
    const group = await this.db.groupRegistry.findUnique({
      where: { runtimeBindingId_chatId: { runtimeBindingId: this.runtimeBindingId, chatId } },
      select: {
        enrollmentStatus: true, whatsAppDeparture: true,
        standsAside: true,
        chatProfiles: { where: { botProfile: { ownership: null } }, select: { botProfileId: true, directlyAttached: true }, orderBy: { id: 'asc' } }
      }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED || group.standsAside || group.whatsAppDeparture) return null;
    const pool = await chatPool(this.db, chatId);
    if (pool && !activeUnit(pool.owner)) return null;
    if (pool) return pool.members.find(m => m.bindingId === this.runtimeBindingId)?.profileId ?? null;
    return selectedChatProfile(group.chatProfiles);
  }

  /** The unit a chat belongs to (whichever bot asks), or null when it belongs to none. */
  async unitForChat(chatId: string): Promise<string | null> {

    const row = await this.db.unitChat.findUnique({ where: { chatId }, select: { unitId: true } });
    return row?.unitId ?? null;
  }

  /**
   * The Bot Profile this bot uses for a unit: in the given chat when it is one of the unit's chats, else in the
   * unit's root chat, else in the unit's first chat where it acts. Null when it acts in none of them.
   */
  async profileForUnit(unitId: string, chatId?: string): Promise<string | null> {

    if (this.db.unitAuthority && this.db.bot) {
      const pool = await serving({ unitAuthority: this.db.unitAuthority, bot: this.db.bot }, unitId);
      if (pool) {
        if (!activeUnit(pool.owner)) return null;
        const member = pool.members.find(m => m.bindingId === this.runtimeBindingId);
        if (!member) return null;
        if (chatId && await this.unitForChat(chatId) === unitId) return this.profileForChat(chatId);
        return member.profileId;
      }
    }
    const unit = await this.db.unit.findUnique({
      where: { id: unitId },
      select: { rootChatId: true, chats: { select: { chatId: true }, orderBy: { createdAt: 'asc' } } }
    });
    if (!unit) return null;
    const chats = unit.chats.map((chat) => chat.chatId);
    const order = [
      ...(chatId && chats.includes(chatId) ? [chatId] : []),
      ...(unit.rootChatId && chats.includes(unit.rootChatId) ? [unit.rootChatId] : []),
      ...chats
    ];
    for (const candidate of new Set(order)) {
      const profile = await this.profileForChat(candidate);
      if (profile) return profile;
    }
    return null;
  }

  /**
   * Bot Profiles v2: every group this bot acts in, with the profile it uses there and the chat's unit (null when the
   * chat belongs to no unit yet).
   */
  async actingChats(runtimeBindingId: string = this.runtimeBindingId): Promise<Array<{ chatId: string; botProfileId: string; unitId: string | null; unitName: string | null; isUnitRoot: boolean }>> {
    const groups = await this.db.groupRegistry.findMany({
      where: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED, standsAside: false, whatsAppDeparture: null },
      select: { chatId: true, chatProfiles: { where: { botProfile: { ownership: null } }, select: { botProfileId: true, directlyAttached: true }, orderBy: { id: 'asc' } } },
      orderBy: { chatId: 'asc' }
    });
    if (this.db.unitAuthority && this.db.bot) {
      const bot = await this.db.bot.findFirst({ where: { account: { runtimeBinding: { id: runtimeBindingId } } },
        select: { id: true, memberships: true } });
      if (!bot) return [];
      const links = await this.db.unitChat.findMany({ where: { chatId: { in: groups.map(g => g.chatId) } },
        select: { chatId: true, unit: { select: { authority: { include: { specialists: { where: { botId: bot.id } } } } } } } });
      for (const link of links) {
        const owner = link.unit.authority;
        if (!owner) continue;
        const group = groups.find(g => g.chatId === link.chatId)!;
        group.chatProfiles = activeUnit(owner) && (owner.soloBotId === bot.id || bot.memberships.some(m => m.crewId === owner.crewId))
          ? [{ botProfileId: owner.specialists[0]?.profileId ?? owner.defaultProfileId, directlyAttached: true }] : [];
      }
    }
    const chats = groups.flatMap((group) => {
      const profile = [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached))[0];
      return profile ? [{ chatId: group.chatId, botProfileId: profile.botProfileId }] : [];
    });
    if (!chats.length) return [];
    const units = await this.db.unitChat.findMany({
      where: { chatId: { in: chats.map((chat) => chat.chatId) } },
      select: { chatId: true, unitId: true, unit: { select: { name: true, rootChatId: true } } }
    });
    const byChat = new Map(units.map((row) => [row.chatId, row]));
    return chats.map((chat) => {
      const unit = byChat.get(chat.chatId);
      return { ...chat, unitId: unit?.unitId ?? null, unitName: unit?.unit.name ?? null, isUnitRoot: unit?.unit.rootChatId === chat.chatId };
    });
  }

  /**
   * The profile for a unit in the operation in progress: the profile the host set for it (a private context, a
   * dispatched group event), else this bot's profile in the operation's chat, else in the unit's root chat.
   */
  async profileInContext(unitId: string): Promise<string | null> {

    const context = currentUnitClockContext(unitId);
    if (context.botProfileId && this.db.unitAuthority) {
      const active = await this.db.unitAuthority.findUnique({ where: { unitId }, select: { unitId: true } });
      if (active) return this.profileForUnit(unitId, context.groupWid);
    }
    return context.botProfileId ?? this.profileForUnit(unitId, context.groupWid);
  }

  /** The chats of a unit this bot acts in (enrolled, not standing aside, with a profile). */
  async chatsBotActsIn(unitId: string): Promise<string[]> {

    const chats = await this.db.unitChat.findMany({ where: { unitId }, select: { chatId: true }, orderBy: { createdAt: 'asc' } });
    const acting: string[] = [];
    for (const { chatId } of chats) if (await this.profileForChat(chatId)) acting.push(chatId);
    return acting;
  }
}

/**
 * For a bot runtime's language lookups: the profile this bot uses for a unit, in the given chat or the chat of the
 * operation in progress.
 */
export function runtimeProfileForUnit(db: ResolverDb, runtimeBindingId: string = resolveRuntimeBindingId()) {
  const units = new UnitResolver(db, runtimeBindingId);
  return (unitId: string, chatId?: string | undefined) => chatId ? units.profileForUnit(unitId, chatId) : units.profileInContext(unitId);
}

/** A single direct choice overrides inherited links. Ambiguous choices grant no access. */
export function selectedChatProfile(links: readonly { directlyAttached: boolean; botProfileId: string }[]): string | null {
  const direct = links.filter(link => link.directlyAttached);
  const applicable = direct.length ? direct : links;
  return applicable.length === 1 ? applicable[0]!.botProfileId : null;
}
