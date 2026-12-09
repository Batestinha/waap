import { BotProfileKind, UnitKind, type Prisma, type PrismaClient } from '@prisma/client';

type UnitDb = Pick<PrismaClient, 'unit'> | Pick<Prisma.TransactionClient, 'unit'>;

/**
 * Until Bot Profiles v2 is on, every Bot Profile has a unit with the same id that holds its roles, permission
 * overrides and access records (as the profile itself did before release B). The Global profile's unit is the bot's
 * bot-wide level; a member collection is a community.
 */
export function legacyUnitKind(profile: { kind: BotProfileKind; memberCollection?: boolean | null | undefined }): UnitKind {
  if (profile.kind === BotProfileKind.GLOBAL) return UnitKind.ACCOUNT;
  return profile.memberCollection ? UnitKind.COMMUNITY : UnitKind.GROUP;
}

export async function ensureLegacyUnit(db: UnitDb, profile: {
  id: string;
  kind: BotProfileKind;
  name: string;
  whatsAppAccountId: string;
  memberCollection?: boolean | null | undefined;
}): Promise<void> {
  const kind = legacyUnitKind(profile);
  await db.unit.upsert({
    where: { id: profile.id },
    create: { id: profile.id, kind, name: profile.name, whatsAppAccountId: profile.whatsAppAccountId },
    update: {}
  });
}

/** The units paired with deleted Bot Profiles go with them, and their roles and overrides with those. */
export async function deleteLegacyUnits(db: UnitDb, profileIds: readonly string[]): Promise<void> {
  if (!profileIds.length) return;
  await db.unit.deleteMany({ where: { id: { in: [...profileIds] } } });
}
