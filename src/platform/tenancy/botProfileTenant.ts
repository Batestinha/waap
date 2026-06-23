import type { PrismaClient } from '@prisma/client';

export const DEFAULT_BOT_PROFILE_ID = 'docker-local';

export function resolveBotAccountId(botAccountId?: string | undefined, botProfileId?: string | undefined): string {
  return botAccountId?.trim() || process.env.BOT_ACCOUNT_ID?.trim() || resolveBotProfileId(botProfileId);
}

export function resolveBotProfileId(botProfileId?: string | undefined): string {
  return botProfileId?.trim() || process.env.BOT_PROFILE_ID?.trim() || DEFAULT_BOT_PROFILE_ID;
}

export async function ensureBotAccount(db: PrismaClient, botAccountId: string): Promise<void> {
  const botAccounts = (db as PrismaClient & { botAccount?: PrismaClient['botAccount'] }).botAccount;
  if (!botAccounts?.upsert) {
    return;
  }
  await botAccounts.upsert({
    where: { id: botAccountId },
    create: { id: botAccountId },
    update: {}
  });
}

export async function ensureBotProfile(
  db: PrismaClient,
  botProfileId: string,
  botAccountId = resolveBotAccountId(undefined, botProfileId)
): Promise<void> {
  const botProfiles = (db as PrismaClient & { botProfile?: PrismaClient['botProfile'] }).botProfile;
  if (!botProfiles?.upsert) {
    return;
  }
  await ensureBotAccount(db, botAccountId);
  await botProfiles.upsert({
    where: { id: botProfileId },
    create: { id: botProfileId, botAccountId },
    update: { botAccountId }
  });
}
