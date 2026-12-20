import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { expect, it } from 'vitest';

const url = process.env.WABP_DOMAIN_TEST_DATABASE_URL;

it.skipIf(!url)('reads both new row shapes with the compatibility client after a rollback', async () => {
  const db = new PrismaClient({ datasourceUrl: url! });
  const id = randomUUID();
  const rollback = new Error('test complete');
  try {
    await expect(db.$transaction(async tx => {
      await tx.$executeRaw`INSERT INTO "BotProfile" (id,kind,name) VALUES (${id},'GROUP_BUNDLE','Independent')`;
      await tx.$executeRaw`INSERT INTO "Unit" (id,kind,name,"updatedAt") VALUES (${id},'PERSONAL','Personal',now())`;
      const profile = await tx.botProfile.findUniqueOrThrow({ where: { id }, include: { account: true } });
      expect(profile.whatsAppAccountId).toBeNull();
      expect(profile.account).toBeNull();
      expect((await tx.unit.findUniqueOrThrow({ where: { id } })).kind).toBe('PERSONAL');
      throw rollback;
    })).rejects.toBe(rollback);
  } finally {
    await db.$disconnect();
  }
});
