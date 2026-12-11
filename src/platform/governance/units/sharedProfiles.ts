import { BotProfileKind, UnitKind, type Prisma } from '@prisma/client';

/** Shared profile library plus this sender's account defaults. */
export function usableProfileWhere(whatsAppAccountId: string): { OR: Prisma.BotProfileWhereInput[] } {
  return { OR: [{ whatsAppAccountId }, { kind: { not: BotProfileKind.GLOBAL } }] };
}

/**
 * The units a bot may name at runtime. A unit belongs to no bot, so any bot that acts in it may look
 * it up; only an ACCOUNT unit (another bot's own bot-wide level, its former Global profile) stays with that bot.
 */
export function usableUnitWhere(whatsAppAccountId: string): { OR: Prisma.UnitWhereInput[] } {
  return { OR: [{ kind: { not: UnitKind.ACCOUNT } }, { whatsAppAccountId }] };
}
