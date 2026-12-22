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
      const owner = await tx.waIdentity.create({ data: { wid: id + '@c.us' } });
      await tx.$executeRaw`INSERT INTO "Unit" (id,kind,name,"ownerIdentityId","updatedAt")
        VALUES (${id},'PERSONAL','Personal',${owner.id},now())`;
      const profile = await tx.botProfile.findUniqueOrThrow({ where: { id }, include: { account: true } });
      expect(profile.whatsAppAccountId).toBeNull();
      expect(profile.account).toBeNull();
      expect(await tx.unit.findUniqueOrThrow({ where: { id } })).toMatchObject({ kind: 'PERSONAL', ownerIdentityId: owner.id });
      throw rollback;
    })).rejects.toBe(rollback);
  } finally {
    await db.$disconnect();
  }
});
