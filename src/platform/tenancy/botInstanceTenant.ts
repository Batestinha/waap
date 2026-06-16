import type { PrismaClient } from '@prisma/client';

export const DEFAULT_BOT_INSTANCE_ID = 'docker-local';

export function resolveBotInstanceId(botInstanceId?: string | undefined): string {
  return botInstanceId?.trim() || process.env.BOT_INSTANCE_ID?.trim() || DEFAULT_BOT_INSTANCE_ID;
}

export async function ensureBotInstance(db: PrismaClient, botInstanceId: string): Promise<void> {
  const botInstances = (db as PrismaClient & { botInstance?: PrismaClient['botInstance'] }).botInstance;
  if (!botInstances?.upsert) {
    return;
  }
  await botInstances.upsert({
    where: { id: botInstanceId },
    create: { id: botInstanceId },
    update: {}
  });
}
