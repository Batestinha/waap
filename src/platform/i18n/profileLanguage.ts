import type { PrismaClient } from '@prisma/client';

/** Unit-owned profiles can outlive a handover. All serving bots must read the same preference. */
export async function profileLanguageAccount(db: PrismaClient, profileId: string, fallback: string) {
  const profile = await db.botProfile.findUnique({ where: { id: profileId }, select: { whatsAppAccountId: true } });
  if (profile?.whatsAppAccountId || !profile || !db.localePreference?.findFirst) return profile?.whatsAppAccountId ?? fallback;
  const preference = await db.localePreference.findFirst({
    where: { subjectKind: 'PROFILE', subjectId: profileId },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], select: { whatsAppAccountId: true }
  });
  return preference?.whatsAppAccountId ?? fallback;
}
