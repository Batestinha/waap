import { createHash, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const ROLLBACK = new Error('rollback');

database('unit bookkeeping triggers with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: Array<{ id: string; identityId: string }> = [];
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url! }); });
  afterAll(async () => {
    for (const { id, identityId } of accounts) {
      await db.runtimeBinding.delete({ where: { id } });
      await db.whatsAppAccount.delete({ where: { id } });
      await db.waIdentity.delete({ where: { id: identityId } });
    }
    await db.$disconnect();
  });

  async function account() {
    const id = `units-${randomUUID()}`;
    const owner = await db.waIdentity.create({ data: { wid: `${id}-owner@c.us` } });
    accounts.push({ id, identityId: owner.id });
    await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}`, wid: owner.wid } } } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    return { id, owner };
  }

  it('keeps plugin data with the unit across profile renames and deletion', async () => {
    const { id } = await account();
    const profile = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'GROUP_BUNDLE', name: 'Walkers' } });
    expect(await db.unit.findUnique({ where: { id: profile.id } })).toBeNull();
    const unit = await db.unit.create({ data: { kind: 'GROUP', name: 'Walkers', whatsAppAccountId: id } });
    const record = await db.pluginDataRecord.create({ data: { unitId: unit.id, pluginId: '$private', key: id, valueJson: {} } });
    await db.botProfile.update({ where: { id: profile.id }, data: { name: 'Walking club' } });
    await db.botProfile.delete({ where: { id: profile.id } });
    expect(await db.unit.findUnique({ where: { id: unit.id } })).toMatchObject({ name: 'Walkers' });
    expect(await db.pluginDataRecord.findUnique({ where: { id: record.id } })).toMatchObject({ unitId: unit.id });
    await db.pluginDataRecord.delete({ where: { id: record.id } });
  });

  it('creates a single unit for a newly linked chat independently of its profiles', async () => {
    const { id } = await account();
    const chatId = `${id}@g.us`;
    const unitId = `unit-${createHash('md5').update(`unit:${chatId}`).digest('hex')}`;
    await expect(db.$transaction(async (tx) => {
      const profile = await tx.botProfile.create({ data: { whatsAppAccountId: id, kind: 'STANDALONE_GROUP', name: 'Chess' } });
      const other = await tx.botProfile.create({ data: { whatsAppAccountId: id, kind: 'STANDALONE_GROUP', name: 'Chess (GIZ)' } });
      expect(await tx.unit.findUnique({ where: { id: profile.id } })).toBeNull();

      const group = await tx.groupRegistry.create({ data: { runtimeBindingId: id, chatId, displayName: 'Chess night', enrollmentStatus: 'ENROLLED' } });
      expect(await tx.unitCoverage.count({ where: { groupId: group.id } })).toBe(0);
      await tx.unit.create({ data: { id: unitId, rootChatId: chatId, name: group.displayName, kind: 'GROUP',
        whatsAppAccountId: id, chats: { create: { chatId, origin: 'DIRECT' } } } });
      expect(await tx.unitCoverage.count({ where: { groupId: group.id } })).toBe(0);
      expect(await tx.unit.findMany({ where: { whatsAppAccountId: id }, select: { id: true, kind: true, name: true, rootChatId: true } }))
        .toEqual([{ id: unitId, kind: 'GROUP', name: 'Chess night', rootChatId: chatId }]);
      expect(await tx.unitChat.findMany({ where: { chatId }, select: { unitId: true, origin: true } })).toEqual([{ unitId, origin: 'DIRECT' }]);

      await tx.botProfile.delete({ where: { id: profile.id } });
      expect(await tx.unit.findUnique({ where: { id: unitId } })).not.toBeNull();
      throw ROLLBACK;
    })).rejects.toBe(ROLLBACK);
    expect(await db.unit.findUnique({ where: { id: unitId } })).toBeNull();
  });
});
