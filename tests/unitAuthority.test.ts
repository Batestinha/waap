import { describe, it, expect } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { migrateUnits, reviewUnit } from '../src/platform/governance/units/migration';
import { publicContacts } from '../src/platform/governance/units/publicContacts';
import { changeUnit, unitDirectory } from '../src/platform/operatorConsole/unitDirectory';
import { CrewWorkArbiter } from '../src/platform/governance/crews/crewWork';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { CREWS_SETTING_KEY, CrewRegistry } from '../src/platform/governance/crews/crewRegistry';
import { joinPreview } from '../src/platform/governance/crews/profileRules';

const link = { botId: 'a', profileId: 'main', root: true };
it('requires a root and unambiguous responsibility', () => {
  expect(reviewUnit([{ ...link, root: false }], [])).toHaveProperty('issue');
  expect(reviewUnit([link], [{ id: 'x', bots: ['a'] }, { id: 'y', bots: ['a'] }])).toHaveProperty('issue');
  expect(reviewUnit([link, { ...link, profileId: 'old', root: false }], [])).toMatchObject({
    primary: 'main', copies: [{ inactive: false }, { id: 'old', inactive: true }]
  });
});

const url = process.env.WAAP_UNIT_FIXTURE_URL;
describe.skipIf(!url)('empty, disposable unit authority database', () => {
  it('migrates once, isolates units, routes one responder, checks concurrent writes and crew changes', async () => {
    if (!url || !/^\/waap_unit_fixture_[a-z0-9_]+$/.test(new URL(url).pathname)) throw Error('Use an empty fixture database.');
    const db = new PrismaClient({ datasourceUrl: url });
    try {
      expect(await db.bot.count()).toBe(0);
      for (const id of ['a','b','c']) {
        await db.whatsAppAccount.create({ data: { id } });
        await db.whatsAppSession.create({ data: { id, localAuthPath: id, whatsAppAccountId: id, state: 'READY' } });
        await db.runtimeBinding.create({ data: { id, whatsAppSessionId: id, whatsAppAccountId: id, desiredRunning: true } });
        await db.bot.create({ data: { id, name: id, whatsAppAccountId: id } });
      }
      const crews = [{ id: 'first', employerBindingId: 'a', workers: [{ bindingId: 'b', duties: ['standby'] }] },
        { id: 'second', employerBindingId: 'c', workers: [] }];
      await db.botSetting.create({ data: { key: CREWS_SETTING_KEY, valueJson: { version: 1, crews } } });
      for (const id of ['main','old']) await db.botProfile.create({ data: { id, name: id, kind: 'GROUP_BUNDLE',
        pluginInstances: { create: { pluginId: 'schedule', enabled: true, configJson: { title: id } } } } });
      for (const id of ['one','two']) {
        const rootChatId = id + '@g.us';
        const chats = [rootChatId, 'sub-' + rootChatId];
        await db.unit.create({ data: { id, rootChatId, name: id, kind: 'COMMUNITY',
          chats: { create: chats.map(chatId => ({ chatId, origin: 'ROOT' })) } } });
        for (const runtimeBindingId of ['a','b','c']) for (const chatId of chats) {
          const serves = id === 'one' ? runtimeBindingId !== 'c' : runtimeBindingId === 'c';
          await db.groupRegistry.create({ data: { chatId, displayName: chatId, runtimeBindingId, enrollmentStatus: 'ENROLLED',
            capabilitySnapshots: { create: { botIsMember: true, canSend: true } },
            ...(serves && { chatProfiles: { create: { botProfileId: chatId === rootChatId ? 'main' : 'old' } } }) } });
        }
      }
      expect((await migrateUnits(db)).plans).toHaveLength(2);
      expect(await db.unitAuthority.count()).toBe(0);
      await migrateUnits(db, true);
      await migrateUnits(db, true);
      const directory = await unitDirectory(db);
      expect(directory.managed).toHaveLength(5);
      const one = directory.managed.find(u => u.id === 'one')!;
      const two = directory.managed.find(u => u.id === 'two')!;
      expect(one.owner.defaultProfileId).not.toBe(two.owner.defaultProfileId);
      expect(one.profiles.find(p => p.importedFrom === 'old')?.retired).toBe(true);
      const resolver = new UnitResolver(db, 'b');
      expect(await resolver.profileForChat('sub-one@g.us')).toBe(one.owner.defaultProfileId);
      expect(await resolver.profileForChat('two@g.us')).toBeNull();
      const edit = (body: Parameters<typeof changeUnit>[1]) => changeUnit(db, body, 'test');
      const role = { action: 'role' as const, unitId: 'one', botId: 'b', revision: 1 };
      await expect(edit({ ...role, profileId: two.owner.defaultProfileId })).rejects.toThrow();
      await edit({ action: 'newProfile', unitId: 'one', revision: 1, source: one.owner.defaultProfileId, name: 'Events' });
      const specialist = await db.botProfile.findFirstOrThrow({ where: { name: 'Events' } });
      await expect(edit({ ...role, profileId: specialist.id })).rejects.toThrow(/changed/);
      await edit({ ...role, revision: 2, profileId: specialist.id });
      await expect(edit({ action: 'retireProfile', unitId: 'one', revision: 3, profileId: specialist.id })).rejects.toThrow(/Reassign/);
      expect(await resolver.profileForChat('sub-one@g.us')).toBe(specialist.id);
      const claim = (binding: string, workKey: string) => new CrewWorkArbiter(db, binding, { stepMs: 100 })
        .decide({ chatId: 'one@g.us', pluginId: 'schedule', workKey });
      expect(await Promise.all([claim('a','1'), claim('b','1')])).toEqual(['theirs','mine']);
      await db.runtimeBinding.update({ where: { id: 'b' }, data: { desiredRunning: false } });
      expect(await claim('a','2')).toBe('mine');
      expect(await claim('b','2')).toBe('theirs');
      expect(await publicContacts(db,'b')).toEqual([]);
      await edit({ action: 'settings', unitId: 'one', revision: 3, publicName: 'Welcome', acceptStrangers: true, name: 'one' });
      expect(await publicContacts(db,'a')).toMatchObject([{ label: 'Welcome', unitId: 'one' }]);
      const registry = new CrewRegistry(db, { record: async () => undefined });
      const preview = await joinPreview(db, 'second', 'b');
      expect(preview.units.map(u => u.unitId)).toEqual(['two']);
      await registry.addWorker({ crewId: 'second', workerBindingId: 'b', actor: 'test', expected: preview.revision });
      expect(await resolver.profileForChat('two@g.us')).toBe(two.owner.defaultProfileId);
      expect(await resolver.profileForChat('one@g.us')).toBe(specialist.id);
      await registry.removeWorker({ crewId: 'second', workerBindingId: 'b', actor: 'test', reason: 'test', expectedRoster: ['c','b'] });
      expect(await resolver.profileForChat('two@g.us')).toBeNull();
      expect(await resolver.profileForChat('one@g.us')).toBe(specialist.id);
      await expect(registry.removeWorker({ crewId: 'second', workerBindingId: 'c', actor: 'test', reason: 'test', expectedRoster: ['c'] })).rejects.toThrow(/last bot/);
    } finally { await db.$disconnect(); }
  }, 25000);
});
