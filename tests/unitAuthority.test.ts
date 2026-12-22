import { I18nService } from '../src/platform/i18n/i18nService';
import { unitMenu } from '../src/platform/operatorConsole/unitInbox';
import { assistanceFixture } from './support/crewAssistanceFixture';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import type { TopologyCoverageProvider } from '../src/platform/governance/groups/topologyCoverage';
import { resolveSettingsPanel } from '../src/platform/operatorConsole/pluginExtensionContext';
import { saveRoster } from '../src/platform/governance/crews/crewStore';
import { scopedRegistry, crewPluginDataHome } from '../src/platform/governance/crews/crewPluginData';
import { withUnitClockContext } from '../src/platform/governance/scopes/unitClockContext';
import type { PluginDatabaseRegistry } from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import { pluginCrewCollection } from '../src/platform/pluginRuntime/runtime/pluginCrewCollection';
import { changeAccount } from '../src/platform/bots/botService';
import { describe, it, expect } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { migrateUnits, reviewUnit } from '../src/platform/governance/units/migration';
import { publicContacts } from '../src/platform/governance/units/publicContacts';
import { changeUnit, unitDirectory, repairCoverage } from '../src/platform/operatorConsole/unitDirectory';
import { CrewWorkArbiter } from '../src/platform/governance/crews/crewWork';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { parseCrewDocument, readCrews, CrewRegistry } from '../src/platform/governance/crews/crewRegistry';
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
      const sharedData = { since: '2026-01-01', by: 'fixture' };
      const crews = [{ id: 'first', sharedData, employerBindingId: 'a', workers: [{ bindingId: 'b', duties: ['standby'] }] },
        { id: 'second', sharedData, employerBindingId: 'c', workers: [] }];
      await db.$transaction(tx => saveRoster(tx, parseCrewDocument({ version: 1, crews })));
      expect((await readCrews(db)).crews).toMatchObject(crews);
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
      const chatIds = Array.from({ length: 6 }, (_, index) => 'reviewed-' + index + '@g.us');
      await db.unit.create({ data: { id: 'reviewed', name: 'Six chats', kind: 'COMMUNITY', rootChatId: chatIds[0]!,
        chats: { create: chatIds.map((chatId, i) => ({ chatId, origin: i === 0 ? 'ROOT' : 'GOVERNOR_ADOPTED' })) } } });
      for (const chatId of chatIds) await db.groupRegistry.create({ data: { chatId, displayName: chatId, runtimeBindingId: 'b', enrollmentStatus: 'ENROLLED' } });
      await db.groupRegistry.create({ data: { chatId: chatIds[1]!, displayName: 'Subgroup', runtimeBindingId: 'a', enrollmentStatus: 'ENROLLED',
        chatProfiles: { create: { botProfileId: 'old' } } } });
      const review = { unassigned: ['review'], roots: { reviewed: 'old' }, crews: { reviewed: 'first' }, backupReceipt: 'fixture' };
      await db.unit.create({ data: { id: 'review', name: 'Missing root', kind: 'COMMUNITY' } });
      expect((await migrateUnits(db)).plans).toHaveLength(4);
      await expect(migrateUnits(db, true)).rejects.toThrow('Review unresolved');
      await expect(migrateUnits(db, true, { roots: { review: 'unknown' } })).rejects.toThrow('existing subgroup');
      await expect(migrateUnits(db, true, { ...review, chatCounts: { reviewed: 5 } })).rejects.toThrow('chat count changed');
      expect(await db.unitAuthority.count()).toBe(0);
      await db.pluginCrewItem.create({ data: { key: 'conflict', sourceBindingId: 'b', pluginId: 'schedule', sourceUnitId: 'reviewed', crewId: 'second', value: {} } });
      await expect(migrateUnits(db, true, review)).rejects.toThrow('conflicting plugin');
      expect(await db.unitAuthority.count()).toBe(0);
      expect(await db.unitProfile.count()).toBe(0);
      expect(await db.botSetting.count({ where: { key: { startsWith: 'unit-authority.recovery.' } } })).toBe(0);
      await db.pluginCrewItem.deleteMany({ where: { key: 'conflict' } });
      await migrateUnits(db, true, review);
      await migrateUnits(db, true, review);
      expect(await db.botSetting.count({ where: { key: { startsWith: 'unit-authority.recovery.' } } })).toBe(1);
      const directory = await unitDirectory(db);
      expect(directory.managed).toHaveLength(6);
      expect(directory.managed.some(u => u.id === 'review')).toBe(false);
      const reviewed = directory.managed.find(u => u.id === 'reviewed')!;
      expect(reviewed.owner.crewId).toBe('first');
      expect(reviewed.profiles).toMatchObject([{ importedFrom: 'old', retired: false }]);
      for (const chatId of chatIds)
        expect(await new UnitResolver(db,'b').profileForChat(chatId)).toBe(reviewed.owner.defaultProfileId);
      const one = directory.managed.find(u => u.id === 'one')!;
      const two = directory.managed.find(u => u.id === 'two')!;
      expect(one.owner.defaultProfileId).not.toBe(two.owner.defaultProfileId);
      expect(one.profiles.find(p => p.importedFrom === 'old')?.retired).toBe(true);
      const resolver = new UnitResolver(db, 'b');
      expect(await resolver.profileForChat('sub-one@g.us')).toBe(one.owner.defaultProfileId);
      expect(await resolver.profileForChat('two@g.us')).toBeNull();
      const edit = (body: Parameters<typeof changeUnit>[1]) => changeUnit(db, body, 'test');
      const menu = await unitMenu(db, { chatId: 'sub-one@g.us' });
      expect(menu.selected).toBe(one.id);
      const profile = reviewed.owner.defaultProfileId;
      const sender = new I18nService({ db, whatsAppAccountId: 'a' });
      await sender.installFromDirectory('language-packs/pt-PT', { kind: 'PROFILE', subjectId: profile });
      await sender.setLocalePreference('PROFILE', profile, 'pt-PT');
      const otherBot = new I18nService({ db, whatsAppAccountId: 'b' });
      await otherBot.loadInstalledLanguagePacks();
      expect((await otherBot.resolveUnitLocale(profile)).locale).toBe('pt-PT');
      const picture = 'data:image/jpeg;base64,/9j/2Q==';
      await edit({ action: 'appearance', unitId: reviewed.id, revision: reviewed.owner.revision, name: 'New name', avatar: picture });
      const renamed = (await unitDirectory(db)).managed.find(u => u.id === reviewed.id)!;
      expect(renamed).toMatchObject({ name: 'New name', avatar: picture });
      expect(JSON.stringify(await db.auditLog.findMany({ where: { action: 'unit.appearance' } }))).not.toContain(picture);
      await edit({ action: 'appearance', unitId: reviewed.id, revision: renamed.owner.revision, name: renamed.name, avatar: null });
      expect((await unitDirectory(db)).managed.find(u => u.id === reviewed.id)?.avatar).toBeUndefined();
      const self = directory.managed.find(u => u.kind === 'BOT' && u.owner.soloBotId === 'a')!;
      expect(await db.botRoute.count({ where: { surface: 'self' } })).toBe(0);
      await edit({ action: 'selfChat', unitId: self.id, revision: 1, enabled: true });
      expect(await db.botRoute.findFirst({ where: { botId: 'a', surface: 'self' } })).toMatchObject({
        profileId: self.owner.defaultProfileId, ordinarySelfPlugins: []
      });
      await edit({ action: 'selfChat', unitId: self.id, revision: 2, enabled: false });
      expect(await db.botRoute.count({ where: { surface: 'self' } })).toBe(0);
      const target = await db.waIdentity.create({ data: { wid: 'target@c.us' } });
      await db.whatsAppAccount.update({ where: { id: 'b' }, data: { wid: target.wid, identityId: target.id } });
      let added = 0;
      const request = { unitId: 'one', chatId: 'one@g.us', via: 'a', botId: 'b', revision: 1, action: 'repair', operation: 'add', confirm: true };
      const bridge = {
        groupLiveDetail: async () => ({ observedAt: new Date().toISOString(), participants: [],
          capabilities: { canAddMembers: true, canPromoteDemote: false } }),
        addWhatsappGroupParticipants: async () => { added++; },
        setWhatsappGroupParticipantAdmin: async () => { throw Error('unexpected promotion'); }
      };
      await expect(repairCoverage(db, { ...request, revision: 5 }, bridge)).rejects.toThrow('Review');
      expect(added).toBe(0);
      await expect(repairCoverage(db, request, bridge)).rejects.toThrow('not confirmed');
      expect(added).toBe(1);
      await assistanceFixture(db, target.id);
      const role = { action: 'role' as const, unitId: 'one', botId: 'b', revision: 1 };
      await expect(edit({ ...role, profileId: two.owner.defaultProfileId })).rejects.toThrow();
      await edit({ action: 'newProfile', unitId: 'one', revision: 1, source: one.owner.defaultProfileId, name: 'Events' });
      const specialist = await db.botProfile.findFirstOrThrow({ where: { name: 'Events' } });
      await expect(edit({ ...role, profileId: specialist.id })).rejects.toThrow(/changed/);
      await edit({ ...role, revision: 2, profileId: specialist.id });
      await expect(edit({ action: 'retireProfile', unitId: 'one', revision: 3, profileId: specialist.id })).rejects.toThrow(/Reassign/);
      expect(await resolver.profileForChat('sub-one@g.us')).toBe(specialist.id);
      const fields = { unitId: '_target', profileId: specialist.id, runtimeBindingId: 'b' };
      expect(await resolveSettingsPanel(db, 'b', fields)).toEqual({ profileId: specialist.id, unitId: 'one',
        payload: { runtimeBindingId: 'b', unitId: 'one' } });
      await expect(resolveSettingsPanel(db, 'a', fields)).rejects.toMatchObject({ statusCode: 403 });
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
      const homes = await crewPluginDataHome(db, { runtimeBindingId: 'b', pluginDatabaseDir: '/test' });
      const handle = scopedRegistry(homes!, { rootDir: '/test', owner: 'solo' }, home => ({
        open: () => ({ prepare: () => ({ get: () => ({ owner: home.owner }) }) })
      } as unknown as PluginDatabaseRegistry)).open('plugin').prepare('SELECT owner');
      expect(() => handle.get()).toThrow('assigned unit');
      expect(withUnitClockContext({ unitId: 'one' }, () => handle.get())).toEqual({ owner: 'first' });
      expect(withUnitClockContext({ unitId: 'two' }, () => handle.get())).toEqual({ owner: 'second' });
      const collection = (binding: string) => pluginCrewCollection(db, binding, 'schedule', async () => true);
      expect(await collection('b').put('one', 'same', 'first', 0)).toBe(true);
      expect(await collection('b').put('two', 'same', 'second', 0)).toBe(true);
      expect((await collection('a').get('one','same'))?.value).toBe('first');
      expect((await collection('c').get('two','same'))?.value).toBe('second');
      await expect(collection('c').get('one','same')).rejects.toThrow('no longer serves');
      await registry.removeWorker({ crewId: 'second', workerBindingId: 'b', actor: 'test', reason: 'test', expectedRoster: ['c','b'] });
      expect(await resolver.profileForChat('two@g.us')).toBeNull();
      expect(await resolver.profileForChat('one@g.us')).toBe(specialist.id);
      await expect(registry.removeWorker({ crewId: 'second', workerBindingId: 'c', actor: 'test', reason: 'test', expectedRoster: ['c'] })).rejects.toThrow(/last bot/);
      await expect(collection('b').get('two','same')).rejects.toThrow('no longer serves');
      const identity = await db.waIdentity.create({ data: { wid: 'replacement@c.us' } });
      await db.whatsAppAccount.create({ data: { id: 'd', identityId: identity.id } });
      await db.whatsAppSession.create({ data: { id: 'd', whatsAppAccountId: 'd', localAuthPath: 'd', readyAt: new Date() } });
      await db.runtimeBinding.create({ data: { id: 'd', whatsAppAccountId: 'd', whatsAppSessionId: 'd' } });
      await db.runtimeBinding.update({ where: { id: 'c' }, data: { desiredRunning: false } });
      const bot = await db.bot.findUniqueOrThrow({ where: { id: 'c' } });
      await changeAccount(db, { botId: 'c', accountId: 'd', revision: bot.revision, pluginDatabaseDir: '/nonexistent/waap-fixture', actor: 'test' });
      expect(await new UnitResolver(db,'d').profileForUnit('two')).toBe(two.owner.defaultProfileId);
      expect(await new UnitResolver(db,'d').profileForChat('two@g.us')).toBeNull();
      expect(await new UnitResolver(db,'c').profileForUnit('two')).toBeNull();
      expect((await collection('d').get('two','same'))?.value).toBe('second');

      // No profile ID is the community's data key. A coverage grant can move
      // an automatic child, preserving the specialist on the second sender.
      const root = await db.groupRegistry.update({ where: { runtimeBindingId_chatId: { runtimeBindingId: 'a', chatId: 'one@g.us' } },
        data: { managementMode: 'MANAGE' } });
      const grant = await db.topologyCoverageGrant.create({ data: { rootGroupId: root.id, runtimeBindingId: 'a',
        pluginId: 'schedule', source: 'fixture' } });
      const childId = 'new-child@g.us';
      for (const runtimeBindingId of ['a','b']) await db.groupRegistry.create({ data: { runtimeBindingId,
        chatId: childId, displayName: 'Child', enrollmentStatus: 'ENROLLED', communityMetadata: { create: {
          linkedParentChatId: root.chatId, metadataSource: 'fixture', metadataKeysJson: [] } } } });
      let withdrawn = false;
      const provider: TopologyCoverageProvider = {
        readPolicy: async () => { throw Error('unused'); }, changePolicy: async () => { throw Error('unused'); },
        decide: async input => {
          expect(input.root.attachedUnits).toMatchObject([{ id: 'one', memberCollection: true }]);
          return withdrawn ? { kind: 'withdrawn', pluginId: 'schedule' } :
            { kind: 'decided', pluginId: 'schedule', decision: { unitIds: ['one'], enroll: true, managementMode: 'inherit-root' } };
        }
      };
      const manager = new GroupManager(db, { record: async () => undefined }, 'a', 'a', { topologyCoverage: provider });
      expect(await manager.reconcileTopologyCoverageRoot(root.chatId)).toBe(1);
      expect(await resolver.profileForChat(childId)).toBe(specialist.id);
      await db.topologyCoverageGrant.update({ where: { id: grant.id }, data: { enabled: false } });
      withdrawn = true;
      await manager.reconcileTopologyCoverageRoot(root.chatId);
      expect(await resolver.profileForChat(childId)).toBeNull();

      // Exercise the database directly, bypassing the console and projectUnit.
      await expect(db.unitSpecialist.create({ data: { unitId: 'one', botId: 'c', profileId: specialist.id } }))
        .rejects.toMatchObject({ code: 'P2003' });
      await expect(db.unitAuthority.update({ where: { unitId: 'one' }, data: { crewId: 'second' } }))
        .rejects.toMatchObject({ code: 'P2003' });
      await expect(db.crewMembership.delete({ where: { crewId_botId: { crewId: 'first', botId: 'b' } } }))
        .rejects.toMatchObject({ code: 'P2003' });
      await db.unitSpecialist.delete({ where: { unitId_botId: { unitId: 'one', botId: 'b' } } });
      const attached = () => db.chatProfile.findFirstOrThrow({ where: { group: { runtimeBindingId: 'b', chatId: 'one@g.us' } } });
      const link = await attached();
      expect(link.botProfileId).toBe(one.owner.defaultProfileId);
      await db.chatProfile.update({ where: { id: link.id }, data: { botProfileId: specialist.id } });
      expect((await attached()).botProfileId).toBe(one.owner.defaultProfileId);
      await expect(db.whatsAppSession.delete({ where: { id: 'a' } })).rejects.toMatchObject({ code: 'P2003' });
      await expect(db.runtimeBinding.delete({ where: { id: 'a' } })).rejects.toMatchObject({ code: 'P2003' });
      await db.waMessage.create({ data: { runtimeBindingId: 'c', waMsgId: 'saved', chatId: 'archive',
        timestamp: new Date(), messageType: 'chat' } });
      await expect(db.runtimeBinding.delete({ where: { id: 'c' } })).rejects.toMatchObject({ code: 'P2003' });
      expect(await db.waMessage.count({ where: { runtimeBindingId: 'c' } })).toBe(1);
      const person = await db.waIdentity.create({ data: { wid: 'person@c.us' } });
      await edit({ action: 'personal', identityId: person.id, party: { soloBotId: 'a' } });
      expect(await db.unit.findFirst({ where: { ownerIdentityId: person.id } })).toMatchObject({ kind: 'PERSONAL' });
      await expect(db.waIdentity.delete({ where: { id: person.id } })).rejects.toMatchObject({ code: 'P2003' });
      await expect(db.botPluginRecord.create({ data: { botId: 'missing', unitId: 'one', pluginId: 'schedule',
        key: 'one', value: {} } })).rejects.toMatchObject({ code: 'P2003' });
      for (const [unitId, pluginId] of [['one','missing'], ['missing','schedule']] as const)
        await expect(db.pluginDataRecord.create({ data: { unitId, pluginId, key: 'one', valueJson: {} } }))
          .rejects.toMatchObject({ code: 'P2003' });
      expect(await db.botSetting.count({ where: { key: 'runtime.crews.v1' } })).toBe(0);
    } finally { await db.$disconnect(); }
  }, 25000);
});
