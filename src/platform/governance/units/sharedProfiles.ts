import { BotProfileKind, UnitKind, type Prisma } from '@prisma/client';

/**
 * The Bot Profiles a bot may use. Until Bot Profiles v2, only its own; with v2, the shared library: every profile
 * except another bot's own defaults (GLOBAL). The same rule GroupManager.attach and ScopeManager.loadScopes apply.
 */
export function usableProfileWhere(whatsAppAccountId: string, v2: boolean): { OR: Prisma.BotProfileWhereInput[] } | { whatsAppAccountId: string } {
  return v2 ? { OR: [{ whatsAppAccountId }, { kind: { not: BotProfileKind.GLOBAL } }] } : { whatsAppAccountId };
}

/**
 * Bot Profiles v2: the units a bot may name at runtime. A unit belongs to no bot, so any bot that acts in it may look
 * it up; only an ACCOUNT unit (another bot's own bot-wide level, its former Global profile) stays with that bot.
 */
export function usableUnitWhere(whatsAppAccountId: string): { OR: Prisma.UnitWhereInput[] } {
  return { OR: [{ kind: { not: UnitKind.ACCOUNT } }, { whatsAppAccountId }] };
}
