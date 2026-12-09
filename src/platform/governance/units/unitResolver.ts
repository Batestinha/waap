import { resolveRuntimeBindingId } from '../../tenancy/accountTenant';
import { currentScopeClockContext } from '../scopes/scopeClockContext';
import { EnrollmentStatus, type PrismaClient } from '@prisma/client';

/** BotSetting that switches Bot Profiles v2 on for the whole platform (every bot of every crew at once). */
export const PROFILES_V2_SETTING_KEY = 'platform.profiles.v2';
const MODE_CACHE_MS = 30_000;

type ModeDb = Pick<PrismaClient, 'botSetting'>;
type ResolverDb = Pick<PrismaClient, 'botSetting' | 'groupRegistry' | 'unitChat' | 'unit' | 'chatProfile'>;

export interface ProfilesMode {
  v2: boolean;
}

/** Reads the switch; anything but `{ enabled: true }` is v1. A database without settings (a test double) is v1. */
export async function readProfilesMode(db: ModeDb): Promise<ProfilesMode> {
  if (typeof (db as Partial<ModeDb>).botSetting?.findUnique !== 'function') return { v2: false };
  const row = await db.botSetting.findUnique({ where: { key: PROFILES_V2_SETTING_KEY }, select: { valueJson: true } });
  const value = row?.valueJson;
  return { v2: Boolean(value && typeof value === 'object' && !Array.isArray(value) && (value as { enabled?: unknown }).enabled === true) };
}

/** The switch, read at most every 30 s: for services that only need the mode. */
export function cachedProfilesMode(db: ModeDb, now: () => number = Date.now): () => Promise<ProfilesMode> {
  let cached: { value: ProfilesMode; at: number } | undefined;
  return async () => {
    const at = now();
    if (!cached || at - cached.at > MODE_CACHE_MS) cached = { value: await readProfilesMode(db), at };
    return cached.value;
  };
}

/**
 * Where a chat's data lives (its unit) and which Bot Profile this bot uses there.
 *
 * Plugins see the unit id as `scopeId`. Until Bot Profiles v2 is on, a unit is its Bot Profile (same id), so every
 * answer here is the identity map over today's links: a chat's unit is this bot's profile on it, and a unit's
 * profile is the unit id itself. With v2 on, units come from UnitChat (Community Governor and operators decide them)
 * and profiles from this bot's own ChatProfile rows, so bots in one crew can use different profiles in the same unit.
 */
export class UnitResolver {
  private readonly mode: () => Promise<ProfilesMode>;

  constructor(
    private readonly db: ResolverDb,
    private readonly runtimeBindingId: string,
    options: { now?: () => number; mode?: () => Promise<ProfilesMode> } = {}
  ) {
    this.mode = options.mode ?? cachedProfilesMode(db, options.now);
  }

  profilesMode(): Promise<ProfilesMode> {
    return this.mode();
  }

  /** This bot's Bot Profile in an enrolled group it acts in; null when it stands aside or has none. */
  async profileForChat(chatId: string): Promise<string | null> {
    const group = await this.db.groupRegistry.findUnique({
      where: { runtimeBindingId_chatId: { runtimeBindingId: this.runtimeBindingId, chatId } },
      select: {
        enrollmentStatus: true,
        standsAside: true,
        chatProfiles: { select: { botProfileId: true, directlyAttached: true }, orderBy: { id: 'asc' } }
      }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED || group.standsAside) return null;
    // A direct choice wins over a profile Community Governor derived for the chat.
    const ordered = [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached));
    return ordered[0]?.botProfileId ?? null;
  }

  /** The unit a chat belongs to (whichever bot asks), or null when it belongs to none. */
  async unitForChat(chatId: string): Promise<string | null> {
    if (!(await this.profilesMode()).v2) return this.profileForChat(chatId);
    const row = await this.db.unitChat.findUnique({ where: { chatId }, select: { unitId: true } });
    return row?.unitId ?? null;
  }

  /**
   * The Bot Profile this bot uses for a unit: in the given chat when it is one of the unit's chats, else in the
   * unit's root chat, else in the unit's first chat where it acts. Null when it acts in none of them.
   */
  async profileForUnit(unitId: string, chatId?: string): Promise<string | null> {
    if (!(await this.profilesMode()).v2) return unitId;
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
      where: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED, standsAside: false },
      select: { chatId: true, chatProfiles: { select: { botProfileId: true, directlyAttached: true }, orderBy: { id: 'asc' } } },
      orderBy: { chatId: 'asc' }
    });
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
    if (!(await this.profilesMode()).v2) return unitId;
    const context = currentScopeClockContext(unitId);
    return context.botProfileId ?? this.profileForUnit(unitId, context.groupWid);
  }

  /** The chats of a unit this bot acts in (enrolled, not standing aside, with a profile). */
  async chatsBotActsIn(unitId: string): Promise<string[]> {
    if (!(await this.profilesMode()).v2) {
      const links = await this.db.chatProfile.findMany({
        where: { botProfileId: unitId, group: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED, standsAside: false } },
        select: { group: { select: { chatId: true } } },
        orderBy: { id: 'asc' }
      });
      return [...new Set(links.map((link) => link.group.chatId))];
    }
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
export function runtimeProfileForScope(db: ResolverDb, runtimeBindingId: string = resolveRuntimeBindingId()) {
  const units = new UnitResolver(db, runtimeBindingId);
  return (scopeId: string, chatId?: string | undefined) => chatId ? units.profileForUnit(scopeId, chatId) : units.profileInContext(scopeId);
}
