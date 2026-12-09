import { createHash, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROFILES_V2_SETTING_KEY } from '../src/platform/governance/units/unitResolver';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const ROLLBACK = new Error('rollback');

database('unit bookkeeping triggers with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: string[] = [];
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url! }); });
  afterAll(async () => {
    for (const id of accounts) await db.whatsAppAccount.delete({ where: { id } }).catch(() => undefined);
    await db.$disconnect();
  });

  async function account() {
    const id = `units-${randomUUID()}`; accounts.push(id);
    const owner = await db.waIdentity.create({ data: { wid: `${id}-owner@c.us` } });
    await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}`, wid: owner.wid } } } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    return { id, owner };
  }

  it('keeps a unit with each Bot Profile\'s id until v2 is on: created, renamed and deleted with it', async () => {
    const { id, owner } = await account();
    const profile = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'GROUP_BUNDLE', memberCollection: true, name: 'Walkers' } });
    expect(await db.unit.findUnique({ where: { id: profile.id }, select: { kind: true, name: true, whatsAppAccountId: true } }))
      .toEqual({ kind: 'COMMUNITY', name: 'Walkers', whatsAppAccountId: id });

    await db.botProfile.update({ where: { id: profile.id }, data: { name: 'Walking club', memberCollection: false } });
    expect(await db.unit.findUnique({ where: { id: profile.id }, select: { kind: true, name: true } })).toEqual({ kind: 'GROUP', name: 'Walking club' });

    const role = await db.role.create({ data: { name: `units-role-${id}`, description: 'test' } });
    const grant = await db.roleAssignment.create({ data: { roleId: role.id, identityId: owner.id, scopeId: profile.id } });
    await db.botProfile.delete({ where: { id: profile.id } });
    expect(await db.unit.findUnique({ where: { id: profile.id } })).toBeNull();
    expect(await db.roleAssignment.findUnique({ where: { id: grant.id } })).toBeNull();
    await db.role.delete({ where: { id: role.id } });
  });

  it('with v2 on, a new profile is settings only and a chat that gets a profile outside any unit gets its own', async () => {
    const { id } = await account();
    const chatId = `${id}@g.us`;
    const unitId = `unit-${createHash('md5').update(`unit:${chatId}`).digest('hex')}`;
    // The switch is global: it stays inside this transaction, so tests running alongside never see it.
    await expect(db.$transaction(async (tx) => {
      await tx.botSetting.upsert({ where: { key: PROFILES_V2_SETTING_KEY },
        create: { key: PROFILES_V2_SETTING_KEY, valueJson: { enabled: true } }, update: { valueJson: { enabled: true } } });
      const profile = await tx.botProfile.create({ data: { whatsAppAccountId: id, kind: 'STANDALONE_GROUP', name: 'Chess' } });
      const other = await tx.botProfile.create({ data: { whatsAppAccountId: id, kind: 'STANDALONE_GROUP', name: 'Chess (GIZ)' } });
      expect(await tx.unit.findUnique({ where: { id: profile.id } })).toBeNull();

      const group = await tx.groupRegistry.create({ data: { runtimeBindingId: id, chatId, displayName: 'Chess night', enrollmentStatus: 'ENROLLED' } });
      await tx.chatProfile.create({ data: { botProfileId: profile.id, groupId: group.id } });
      await tx.chatProfile.create({ data: { botProfileId: other.id, groupId: group.id } });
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
