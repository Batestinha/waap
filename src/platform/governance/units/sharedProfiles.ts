import { type Prisma } from '@prisma/client';

function serves(whatsAppAccountId: string): Prisma.UnitAuthorityWhereInput {
  return { OR: [
    { solo: { whatsAppAccountId } },
    { crew: { members: { some: { bot: { whatsAppAccountId } } } } }
  ] };
}

export function usableProfileWhere(whatsAppAccountId: string): { OR: Prisma.BotProfileWhereInput[] } {
  return { OR: [
    { ownership: { retired: false, unit: { authority: serves(whatsAppAccountId) } } }
  ] };
}

export function usableUnitWhere(whatsAppAccountId: string): { OR: Prisma.UnitWhereInput[] } {
  return { OR: [
    { authority: serves(whatsAppAccountId) }
  ] };
}
