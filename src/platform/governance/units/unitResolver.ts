import { activeUnit, serving, type AuthorityReader } from './authority';
import { resolveRuntimeBindingId } from '../../tenancy/accountTenant';
import { currentUnitClockContext } from '../scopes/unitClockContext';
import { type Prisma, type PrismaClient } from '@prisma/client';

type ResolverDb = AuthorityReader & Pick<PrismaClient, 'groupRegistry' | 'unitChat' | 'unit' | 'unitCoverage'>;

/** A unit owns chat data. Each serving bot selects its settings through its unit role. */
export class UnitResolver {
  constructor(private readonly db: ResolverDb, private readonly runtimeBindingId: string) {}

  /** This bot's Bot Profile in an enrolled group it acts in; null when it stands aside or has none. */
  async profileForChat(chatId: string): Promise<string | null> {
    const row = await this.db.unitCoverage.findFirst({
      where: { group: { runtimeBindingId: this.runtimeBindingId, chatId } }, select: { botProfileId: true }
    });
    return row?.botProfileId ?? null;
  }

  /** The unit a chat belongs to (whichever bot asks), or null when it belongs to none. */
  async unitForChat(chatId: string): Promise<string | null> {

    const row = await this.db.unitChat.findUnique({ where: { chatId }, select: { unitId: true } });
    return row?.unitId ?? null;
  }

  async profileForUnit(unitId: string, chatId?: string): Promise<string | null> {
    if (!this.db.unitAuthority || !this.db.bot) return null;
    const pool = await serving({ unitAuthority: this.db.unitAuthority, bot: this.db.bot }, unitId);
    if (!pool || !activeUnit(pool.owner)) return null;
    const member = pool.members.find(m => m.bindingId === this.runtimeBindingId);
    if (!member) return null;
    if (chatId && await this.unitForChat(chatId) === unitId) {
      const row = await this.db.unitCoverage.findFirst({ where: {
        unitId, group: { runtimeBindingId: this.runtimeBindingId, chatId }
      }, select: { botProfileId: true } });
      return row?.botProfileId ?? null;
    }
    return member.profileId;
  }

  async actingChats(runtimeBindingId: string = this.runtimeBindingId) {
    return this.loadActingChats({ group: { runtimeBindingId } });
  }

  /** Registration only uses active group coverage. A private profile alone cannot add a unit. */
  async registrationChats(pluginId: string) {
    if (!pluginId || !this.runtimeBindingId) return [];
    return this.loadActingChats({
      group: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: 'ENROLLED', standsAside: false },
      botProfile: { kind: { not: 'GLOBAL' }, pluginInstances: { some: { pluginId, enabled: true } } }
    });
  }

  private async loadActingChats(where: Prisma.UnitCoverageWhereInput) {
    const rows = await this.db.unitCoverage.findMany({ where,
      select: { unitId: true, botProfileId: true, rootChatId: true, unit: { select: { name: true } },
        group: { select: { chatId: true } } }, orderBy: { group: { chatId: 'asc' } } });
    return rows.map(({ unitId, botProfileId, rootChatId, unit, group }) => ({
      unitId, botProfileId, chatId: group.chatId, unitName: unit.name, isUnitRoot: rootChatId === group.chatId
    }));
  }

  async profileInContext(unitId: string): Promise<string | null> {
    return this.profileForUnit(unitId, currentUnitClockContext(unitId).groupWid);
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
