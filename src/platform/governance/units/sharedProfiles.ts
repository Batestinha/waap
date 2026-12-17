import { BotProfileKind, UnitKind, type Prisma } from '@prisma/client';

function serves(whatsAppAccountId: string): Prisma.UnitAuthorityWhereInput {
  return { OR: [
    { solo: { whatsAppAccountId } },
    { crew: { members: { some: { bot: { whatsAppAccountId } } } } }
  ] };
}

/** Keep the legacy reader for unconverted assignments. Owned copies require current responsibility. */
export function usableProfileWhere(whatsAppAccountId: string): { OR: Prisma.BotProfileWhereInput[] } {
  return { OR: [
    { ownership: null, OR: [{ whatsAppAccountId }, { kind: { not: BotProfileKind.GLOBAL } }] },
    { ownership: { retired: false, unit: { authority: serves(whatsAppAccountId) } } }
  ] };
}

export function usableUnitWhere(whatsAppAccountId: string): { OR: Prisma.UnitWhereInput[] } {
  return { OR: [
    { authority: null, OR: [{ kind: { not: UnitKind.ACCOUNT } }, { whatsAppAccountId }] },
    { authority: serves(whatsAppAccountId) }
  ] };
}
