import { CrewWorkArbiter } from '../src/platform/governance/crews/crewWork';
import { contactsFor } from '../src/platform/governance/units/publicContacts';
import * as consoleSources from '../src/platform/operatorConsole/consolePluginSource';
import { mkdirSync } from 'node:fs';
import { cleanupDir, makeTempDir } from './pluginLifecycleTestUtils';
import { pluginDatabaseDirectory } from './fixtures/historicalDatabase';
import { automationHold, observeRestriction } from '../src/platform/transport/accountRestrictions';
import { CrewRegistry } from '../src/platform/governance/crews/crewRegistry';
import { changeUnit } from '../src/platform/operatorConsole/unitDirectory';
import { BotDirectory } from '../src/platform/operatorConsole/botDirectory';
import { personalAssistant } from '../.cache/official-plugin-tests/legacy-assistant/personal';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { heartbeat, notes, support, registration } from '../examples/bot-plugins/examples';
import { validatePluginManifest } from '../packages/plugin-sdk/src/manifest';
import { pluginPackageManifestSchema, assertRuntimeManifestMatchesPackage, assertRegistryRelationshipsMatchPackage } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { acceptsInput, runBotTask, verifiedSelfChat } from '../src/platform/bots/execution';
import { createBot, copyProfile, changeAccount, editBotPresentation, setSelfChat } from '../src/platform/bots/botService';
import { readPresentation, syncBotPresentation } from '../src/platform/bots/presentationSync';
import { dispatchConversation } from '../src/platform/bots/conversations';
import { PrivateContextResolver } from '../src/platform/governance/units/privateContextResolver';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { selectedVoice } from '../src/platform/nlAssistant/namedVoices';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

const message: NormalizedMessage = { id: 'm1', chatId: 'private@c.us', authorWid: 'private@c.us', senderWid: 'private@c.us', timestamp: new Date(),
  fromMe: true, fromPrimaryPhone: true, body: '/note test', context: 'private', type: 'chat', hasMedia: false, links: [], mentions: [] };

it('validates matching SDK and package declarations for the four examples', () => {
  for (const { manifest } of [heartbeat, support, notes, registration]) {
    expect(validatePluginManifest(manifest)).toBe(manifest);
    const pkg = pluginPackageManifestSchema.parse({ ...manifest, description: manifest.name, entrypoint: 'index.js', schemaVersion: 3 });
    assertRuntimeManifestMatchesPackage(manifest, pkg);
    assertRegistryRelationshipsMatchPackage(pkg, pkg);
    expect(() => assertRegistryRelationshipsMatchPackage({ ...pkg, execution: undefined }, pkg)).toThrow();
    expect(() => assertRuntimeManifestMatchesPackage({ ...manifest, execution: { version: 1, environments: ['console'] } }, pkg)).toThrow();
  }
  expect(() => validatePluginManifest({ ...heartbeat.manifest, coreApiRange: '*' })).toThrow();
  expect(() => validatePluginManifest({ ...heartbeat.manifest, execution: { version: 1, environments: [] } })).toThrow();
});

it('limits self-chat to verified fresh non-echo messages and explicit plugin commands by default', () => {
  expect(verifiedSelfChat(message, 'me', 'me', false)).toBe(true);
  for (const patch of [{ isHistoryMessage: true }, { fromPrimaryPhone: false }, { fromMe: false }]) {
    expect(verifiedSelfChat({ ...message, ...patch }, 'me', 'me', false)).toBe(false);
  }
  expect(verifiedSelfChat(message, 'me', 'other', false)).toBe(false);
  expect(verifiedSelfChat(message, 'me', 'me', true)).toBe(false);
  expect(acceptsInput(notes, 'self', '/note hello', false, false)).toBe(true);
  expect(acceptsInput(notes, 'self', 'private', false, false)).toBe(false);
  expect(acceptsInput(notes, 'self', 'private', true, false)).toBe(true);
  expect(acceptsInput(notes, 'private', '/note hello', true, false)).toBe(false);
});

const url = process.env.WABP_DOMAIN_TEST_DATABASE_URL;
describe.skipIf(!url)('persistent bots with a disposable database', () => {
  const db = new PrismaClient({ datasourceUrl: url ?? 'postgresql://unused@localhost:1/unused' });
  let pluginDatabaseDir: string;
  beforeAll(() => { pluginDatabaseDir = makeTempDir(); });
  afterAll(async () => { if (pluginDatabaseDir) cleanupDir(pluginDatabaseDir); await db.$disconnect(); });
  async function sender() {
    const id = randomUUID();
    const actor = await db.waIdentity.create({ data: { wid: id + '@c.us' } });
    const account = await db.whatsAppAccount.create({ data: { id, identityId: actor.id } });
    await db.whatsAppSession.create({ data: { id, whatsAppAccountId: id, localAuthPath: '', readyAt: new Date() } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    return { id: account.id, actor: actor.id };
  }
  async function unitBot(accountId: string) {
    return db.bot.create({ data: { name: 'Mag', whatsAppAccountId: accountId,
      changes: { create: { actor: 'test', toAccountId: accountId } },
      units: { create: { kind: 'BOT', name: 'Mag', whatsAppAccountId: accountId } } } });
  }
  async function setup() {
    const bot = await unitBot((await sender()).id);
    const profile = await db.botProfile.create({ data: { kind: 'GROUP_BUNDLE', name: 'Independent',
      pluginInstances: { create: [heartbeat, notes, support, registration].map(p => ({ pluginId: p.manifest.pluginId, enabled: true })) } } });
    const unit = await db.unit.findFirstOrThrow({ where: { ownerBotId: bot.id } });
    await db.unitProfile.create({ data: { unitId: unit.id, profileId: profile.id } });
    await db.unitAuthority.create({ data: { unitId: unit.id, soloBotId: bot.id, defaultProfileId: profile.id } });
    return { bot, profile };
  }
  it('requires a prior linked identity and prevents concurrent claims of a spare', async () => {
    const { id } = await sender();
    await db.whatsAppSession.update({ where: { id }, data: { readyAt: null } });
    await expect(createBot(db, { name: 'Pending', accountId: id })).rejects.toThrow('verified');
    await db.whatsAppSession.update({ where: { id }, data: { readyAt: new Date() } });
    const results = await Promise.allSettled(['One','Two'].map(name => createBot(db, { name, accountId: id })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.bot.count({ where: { whatsAppAccountId: id } })).toBe(1);
  });
  it('separates account notices from local pauses and waits for a connected companion after clearance', async () => {
    const { bot, profile } = await setup();
    const id = bot.whatsAppAccountId;
    await observeRestriction(db, id, { kind: 'first-contact', source: 'WAAP', active: true, observedAt: 1, endsAt: 10000 });
    await observeRestriction(db, id, { kind: 'warning', source: 'primary', active: true, observedAt: 1 });
    expect(await automationHold(db, id, 100)).toBeNull();
    await observeRestriction(db, id, { kind: 'linked', source: 'primary', active: true, observedAt: 2, endsAt: 2000 });
    expect(await automationHold(db, id, 100)).toEqual(new Date(2000));
    expect(await automationHold(db, id, 3000)).not.toBeNull();
    await db.whatsAppSession.update({ where: { id }, data: { state: 'READY' } });
    expect(await automationHold(db, id, 3000)).toBeNull();
    await observeRestriction(db, id, { kind: 'temporary', source: 'whatsmeow', active: true, observedAt: 3 });
    await expect(runBotTask(db, heartbeat, bot.id, 'background')).rejects.toThrow('paused');
    await observeRestriction(db, id, { kind: 'temporary', source: 'whatsmeow', active: false, observedAt: 5 });
    await observeRestriction(db, id, { kind: 'temporary', source: 'whatsmeow', active: true, observedAt: 4 });
    expect(await automationHold(db, id, 3000)).toBeNull();
    expect((await db.accountRestriction.findFirstOrThrow({ where: { accountId: id, kind: 'first-contact' } })).active).toBe(true);
  });
  it('applies each part of the presentation, retries a failed photo and carries it to the replacement', async () => {
    const { bot } = await setup();
    const avatar = 'data:image/jpeg;base64,AA==';
    let edited = await editBotPresentation(db, { botId: bot.id, revision: bot.revision, name: 'New name', avatar });
    const setAccountDisplayName = vi.fn(async (_value: string) => {});
    const operateNativeAccount = vi.fn(async (_operation: unknown) => {}).mockRejectedValueOnce(new Error('photo refused'));
    const sync = (accountId = bot.whatsAppAccountId, ready = true) => syncBotPresentation({
      db, accountId, ready: () => ready, transport: { setAccountDisplayName, operateNativeAccount }
    });
    await sync(bot.whatsAppAccountId, false);
    expect(setAccountDisplayName).not.toHaveBeenCalled();
    await sync();
    expect(setAccountDisplayName).toHaveBeenCalledWith('New name');
    expect(await readPresentation(db, bot.whatsAppAccountId, bot.id)).toMatchObject({ namePending: false, picturePending: true, failed: true });
    await sync();
    expect(operateNativeAccount).toHaveBeenCalledTimes(1);

    edited = await editBotPresentation(db, { botId: bot.id, revision: edited.revision, name: edited.name });
    await sync();
    expect(setAccountDisplayName).toHaveBeenCalledTimes(1);
    expect(operateNativeAccount).toHaveBeenLastCalledWith({ kind: 'profile.picture.set', picture: 'AA==' });

    const spare = await sender();
    await changeAccount(db, { botId: bot.id, accountId: spare.id, revision: edited.revision, actor: 'operator', pluginDatabaseDir });
    await sync();
    expect(setAccountDisplayName).toHaveBeenCalledTimes(1);
    await sync(spare.id);
    expect(setAccountDisplayName).toHaveBeenCalledTimes(2);
    expect(operateNativeAccount).toHaveBeenCalledTimes(3);

    const latest = await db.bot.findUniqueOrThrow({ where: { id: bot.id } });
    await editBotPresentation(db, { botId: bot.id, revision: latest.revision, name: latest.name, avatar: null });
    await sync(spare.id);
    expect(operateNativeAccount).toHaveBeenLastCalledWith({ kind: 'profile.picture.clear' });
  });

  it('runs without a group and separates shared configuration from data', async () => {
    const { bot, profile } = await setup();
    const { bot: second } = await setup();
    const run = await runBotTask(db, heartbeat, bot.id, 'background');
    expect(run?.reply).toMatch(/^\d{4}-/);
    expect(await runBotTask(db, heartbeat, bot.id, 'console')).toEqual(run);
    expect((await runBotTask(db, heartbeat, second.id, 'console'))?.reply).toEqual('No check recorded.');
    const copy = await copyProfile(db, profile.id, 'Independent copy');
    await db.pluginInstance.updateMany({ where: { botProfileId: profile.id }, data: { enabled: false } });
    expect(await runBotTask(db, heartbeat, bot.id, 'background')).toBeUndefined();
    expect(await db.pluginInstance.count({ where: { botProfileId: copy.id, enabled: true } })).toBe(4);
  });
  it('keeps voice and duties across account replacement and rejects stale handovers', async () => {
    const { bot, profile } = await setup();
    const a = await sender(), b = await sender();
    const swap = (accountId: string, revision: number) => changeAccount(db, { pluginDatabaseDir, actor: 'operator', botId: bot.id, accountId, revision });
    await swap(a.id, 1);
    const unit = await db.unit.findFirstOrThrow({ where: { ownerBotId: bot.id } });
    const voice = await db.assistantUnitPersonality.create({ data: { ownerBotId: bot.id, unitId: unit.id, mode: 'ACTIVE' } });
    await setSelfChat(db, { botId: bot.id, profileId: profile.id });
    await expect(swap(b.id, 1)).rejects.toThrow();
    const outbox = await db.outboxMessage.create({ data: {
      runtimeBindingId: a.id, dedupeKey: randomUUID(), chatId: message.chatId, payloadJson: {}
    } });
    await expect(swap(b.id, 3)).rejects.toThrow('Drain queued deliveries');
    await db.outboxMessage.update({ where: { id: outbox.id }, data: { status: 'SENT' } });
    for (const account of [a, b]) {
      const dir = pluginDatabaseDirectory(pluginDatabaseDir, account.id, 'example.notes');
      mkdirSync(dir, { recursive: true });
      await expect(swap(b.id, 3)).rejects.toThrow('Reconcile account-owned plugin databases');
      cleanupDir(dir);
    }
    await swap(b.id, 3);
    expect((await db.whatsAppAccount.findUniqueOrThrow({ where: { id: a.id } })).retiredAt).toBeTruthy();
    await expect(createBot(db, { accountId: a.id, name: 'Reuse' })).rejects.toThrow('unassigned');
    expect((await db.outboxMessage.findUniqueOrThrow({ where: { id: outbox.id } })).runtimeBindingId).toBe(a.id);
    expect((await selectedVoice(db, { botIdentityId: b.actor, unitId: unit.id }))?.id).toBe(voice.id);
    expect(await selectedVoice(db, { botIdentityId: a.actor, unitId: unit.id })).toBeNull();
    expect(await db.botUnitSurface.count({ where: { botId: bot.id, profileId: profile.id, surface: 'self' } })).toBe(1);
    expect(await db.botAccountChange.count({ where: { botId: bot.id } })).toBe(3);
    await expect(db.whatsAppAccount.delete({ where: { id: a.id } })).rejects.toThrow();
    await new BotDirectory(db, {} as AppConfig).change({ action: 'restore', accountId: a.id, confirm: true }, 'operator');
    expect(await db.whatsAppAccount.findUnique({ where: { id: a.id }, include: { bot: true } }))
      .toMatchObject({ retiredAt: null, bot: null });
    await expect(createBot(db, { accountId: b.id, name: 'Already used' })).rejects.toThrow('unassigned');
  });
  it('serves independently without membership, gates registration and carries a linked event privately', async () => {
    const a = await sender(), person = await sender();
    const bot = await createBot(db, { name: 'Reception', accountId: a.id });
    const party = { soloBotId: bot.id };
    const edit = (body: Parameters<typeof changeUnit>[1]) => changeUnit(db, body, 'test');
    const { unitId } = await edit({ action: 'createUnit', name: 'Support', kind: 'SERVICE', party });
    const owner = await db.unitAuthority.findUniqueOrThrow({ where: { unitId } });
    expect(owner).toMatchObject({ state: 'DRAFT', admission: 'PRIVATE' });
    const profileId = owner.defaultProfileId;
    for (const plugin of [heartbeat, support, registration])
      await db.pluginInstance.create({ data: { botProfileId: profileId, pluginId: plugin.manifest.pluginId, enabled: true } });
    const sendText = vi.fn(async (_chatId: string, _body: string) => ({ messageId: randomUUID() }));
    const contexts = new PrivateContextResolver(db, a.id, new UnitResolver(db, a.id));
    const receive = (body: string, groupProfile?: string) => dispatchConversation({
      db, accountId: a.id, bindingId: a.id, actorId: person.actor, selfId: a.actor, peer: async () => person.actor,
      message: { ...message, id: randomUUID(), fromMe: false, fromPrimaryPhone: false, body,
        ...(groupProfile ? { chatId, context: 'group' as const } : {}) },
      plugins: [support, registration], groupProfile, translator: async () => key => support.manifest.defaultMessages[key] ?? registration.manifest.defaultMessages[key] ?? key, transport: { sendText },
      contexts, origins: { record: async () => {}, lookup: async () => new Map() } });
    const chatId = randomUUID() + '@g.us';
    const contact = { action: 'admission', unitId, publicName: 'Reception', enquiryReply: 'Welcome', confirm: true } as const;
    const lifecycle = { action: 'lifecycle', unitId, startsAt: null, endsAt: null, confirm: true } as const;
    await edit({ ...contact, revision: 1, admission: 'OPEN' });
    expect(await receive('Hi')).toBe(false);
    await edit({ ...lifecycle, revision: 2, state: 'ACTIVE' });
    expect(await receive('/support')).toBe(true);
    expect(await db.botPluginRecord.count({ where: { unitId, key: 'lastRequest' } })).toBe(1);
    expect(await receive('Hi')).toBe(true);
    expect(sendText.mock.calls.at(-1)?.[1]).toBe('We received your request.');
    expect(await db.unitGrant.count({ where: { unitId } })).toBe(0);
    expect(await runBotTask(db, heartbeat, bot.id, 'background', undefined, unitId)).toHaveProperty('reply');
    await edit({ ...contact, revision: 3, admission: 'ENQUIRY' });
    await receive('/support');
    expect(sendText.mock.calls.at(-1)?.[1]).toBe('Welcome');
    await edit({ ...contact, revision: 4, admission: 'APPROVAL' });
    await receive('Hi');
    expect(sendText.mock.calls.at(-1)?.[1]).toBe('/request Reception');
    await receive('/request Reception');
    const key = { unitId, identityId: person.actor };
    expect(await db.unitGrant.findFirst({ where: key })).toMatchObject({ access: 'REQUESTED' });
    const grant = { action: 'grant', ...key, confirm: true } as const;
    await edit({ ...grant, revision: 5, access: 'APPROVED' });
    expect(await receive('/support')).toBe(true);
    await edit({ ...contact, revision: 6, admission: 'VERIFIED' });
    expect(await receive('/support')).toBe(false);
    await edit({ ...grant, revision: 7, access: 'VERIFIED' });
    expect(await receive('/support')).toBe(true);
    await edit({ ...grant, revision: 8, access: null });
    await edit({ ...contact, revision: 9, admission: 'REGISTER' });
    await receive('/register Reception');
    expect(await db.unitGrant.findFirst({ where: key })).toMatchObject({ access: 'REGISTERED' });
    await db.groupRegistry.create({ data: { chatId, runtimeBindingId: a.id, displayName: 'Club', enrollmentStatus: 'ENROLLED' } });
    const primary = await edit({ action: 'manage', chatId, party });
    const group = await db.unitAuthority.findUniqueOrThrow({ where: primary });
    await db.runtimeBinding.update({ where: { id: a.id }, data: { desiredRunning: true, whatsAppSession: { update: { state: 'READY' } } } });
    await db.groupRegistry.update({ where: { runtimeBindingId_chatId: { runtimeBindingId: a.id, chatId } },
      data: { capabilitySnapshots: { create: { botIsMember: true, canSend: true } } } });
    await edit({ action: 'link', unitId, revision: 10, type: 'channel', target: chatId, enabled: true, confirm: true });
    const arbiter = new CrewWorkArbiter(db, a.id);
    const claim = { chatId, channelUnitId: unitId, workKey: 'fixture', pluginId: registration.manifest.pluginId };
    expect(await arbiter.decide(claim)).toBe('mine');
    expect(await arbiter.decide(claim)).toBe('theirs');
    expect(await receive('/unit Reception /join', group.defaultProfileId)).toBe(true);
    const token = sendText.mock.calls.at(-1)?.[1].match(/\/confirm w1-\w+/)?.[0];
    expect(token).toBeTruthy();
    await receive(token!);
    expect(await db.botPluginRecord.findFirst({ where: { unitId, key: 'registration-' + person.actor } })).toMatchObject({ value: 'confirmed' });
    expect(await db.unitChat.findUnique({ where: { chatId } })).toMatchObject(primary);
    const shared = await edit({ action: 'createUnit', name: 'Team', kind: 'SHARED', party });
    await edit({ ...lifecycle, ...shared, revision: 1, state: 'ACTIVE' });
    await edit({ action: 'link', ...shared, revision: 2, target: unitId, type: 'audience', enabled: true, confirm: true });
    const access = async () => (await contactsFor(db, bot.id, { id: person.actor, binding: a.id })).map(c => c.unitId);
    expect(await access()).toContain(shared.unitId);
    await edit({ ...grant, revision: 11, access: 'BLOCKED' });
    expect(await access()).toEqual([]);
    await edit({ ...lifecycle, revision: 12, state: 'SUSPENDED' });
    await expect(runBotTask(db, heartbeat, bot.id, 'console', undefined, unitId)).rejects.toThrow('active');
    await edit({ ...lifecycle, revision: 13, state: 'ARCHIVED' });
    expect(await db.botPluginRecord.count({ where: { unitId, key: 'lastRequest' } })).toBe(1);
  }, 20000);

  it('keeps separate personal workspaces and respects a binding-wide opt-out', async () => {
    const a = await sender(), person = await sender();
    const bot = await createBot(db, { name: 'Private', accountId: a.id });
    const create = (name: string) => changeUnit(db, { action: 'personal', identityId: person.actor, name,
      party: { soloBotId: bot.id } }, 'test');
    const first = await create('Notebook'), second = await create('Budget');
    const read = () => new PrivateContextResolver(db, a.id, new UnitResolver(db, a.id)).contextsFor(person.actor);
    expect((await read()).map(c => c.unitId)).toEqual([second.unitId, first.unitId]);
    await changeUnit(db, { ...first, action: 'lifecycle', state: 'SUSPENDED', revision: 1,
      startsAt: null, endsAt: null, confirm: true }, 'test');
    expect((await read()).map(c => c.unitId)).toEqual([second.unitId]);
    await db.privateExclusion.create({ data: { runtimeBindingId: a.id, identityId: person.actor } });
    expect(await read()).toEqual([]);
  });
  it('keeps public PMs closed by default, honours explicit opt-out and handles self input independently', async () => {
    const { bot, profile } = await setup();
    const a = await sender(), person = await sender();
    await changeAccount(db, { pluginDatabaseDir, actor: 'operator', botId: bot.id, accountId: a.id, revision: 1 });
    const sendText = vi.fn(async (_chatId: string, _body: string) => ({ messageId: randomUUID() }));
    const contexts = new PrivateContextResolver(db, a.id, new UnitResolver(db, a.id));
    const receive = (msg: NormalizedMessage) => dispatchConversation({ db, accountId: a.id, bindingId: a.id,
      actorId: msg.fromMe ? a.actor : person.actor, selfId: a.actor, peer: async () => a.actor,
      message: msg, plugins: [notes, support], translator: async () => key => key, transport: { sendText },
      contexts, origins: { record: async () => {}, lookup: async () => new Map() } });
    const pm = { ...message, fromMe: false, fromPrimaryPhone: false, body: '/support' };
    expect(await receive(pm)).toBe(false);
    const chatId = randomUUID() + '@g.us';
    await db.groupRegistry.create({ data: { chatId, runtimeBindingId: a.id, displayName: 'Welcome', enrollmentStatus: 'ENROLLED' } });
    const { unitId } = await changeUnit(db, { action: 'manage', chatId, party: { soloBotId: bot.id } }, 'test');
    const unit = await db.unitAuthority.findUniqueOrThrow({ where: { unitId } });
    await db.pluginInstance.create({ data: { botProfileId: unit.defaultProfileId, pluginId: support.manifest.pluginId, enabled: true } });
    expect(await receive(pm)).toBe(false);
    await changeUnit(db, { action: 'settings', unitId, revision: 1, name: 'Welcome', publicName: 'Welcome', acceptStrangers: true }, 'test');
    expect(await receive(pm)).toBe(true);
    for (const [label, accept] of [['Desk',true],['Not public',false]] as const) {
      const other = randomUUID() + '@g.us';
      await db.groupRegistry.create({ data: { chatId: other, runtimeBindingId: a.id, displayName: label, enrollmentStatus: 'ENROLLED' } });
      const created = await changeUnit(db, { action: 'manage', chatId: other, party: { soloBotId: bot.id } }, 'test');
      await changeUnit(db, { action: 'settings', unitId: created.unitId, revision: 1, name: label, publicName: label, acceptStrangers: accept }, 'test');
    }
    expect(await receive(pm)).toBe(true);
    const prompt = sendText.mock.calls.at(-1)?.[1];
    expect(prompt).toContain('Welcome');
    expect(prompt).toContain('Desk');
    expect(prompt).not.toContain('Not public');
    expect(await receive({ ...pm, body: '/service Welcome' })).toBe(true);
    expect(await receive(pm)).toBe(true);
    expect(await db.unit.count({ where: { id: 'direct:person:' + person.actor } })).toBe(0);
    expect(await db.identityAccessRecord.count({ where: { identityId: person.actor } })).toBe(0);
    await db.privateExclusion.create({ data: { runtimeBindingId: a.id, identityId: person.actor } });
    expect(await receive(pm)).toBe(false);
    await setSelfChat(db, { botId: bot.id, profileId: profile.id });
    expect(await receive(message)).toBe(true);
    expect(await receive({ ...message, body: 'unrelated note' })).toBe(false);
    expect(sendText).toHaveBeenCalledTimes(5);
  });
  it('restricts a quoted self prompt to its original plugin, chat and profile exactly once', async () => {
    const { bot, profile } = await setup();
    const a = await sender();
    await changeAccount(db, { pluginDatabaseDir, actor: 'operator', botId: bot.id, accountId: a.id, revision: 1 });
    const assign = (profileId: string) => setSelfChat(db, { botId: bot.id, profileId });
    await assign(profile.id);
    const promptId = randomUUID();
    const ask = vi.fn(async () => ({ reply: 'Question', expectReply: true }));
    const other = vi.fn(async () => ({ reply: 'Other' }));
    const plugins = [
      { ...notes, onExecution: ask },
      { manifest: { ...notes.manifest, pluginId: support.manifest.pluginId, commands: ['/other'] }, onExecution: other }
    ];
    const sendText = vi.fn(async () => ({ messageId: randomUUID() })).mockResolvedValueOnce({ messageId: promptId });
    const receive = (msg: NormalizedMessage) => dispatchConversation({ db, accountId: a.id, bindingId: a.id,
      actorId: a.actor, selfId: a.actor, peer: async () => a.actor, message: msg, plugins,
      translator: async () => key => key, transport: { sendText },
      contexts: new PrivateContextResolver(db, a.id, new UnitResolver(db, a.id)),
      origins: { record: async () => {}, lookup: async () => new Map() } });
    expect(await receive(message)).toBe(true);
    const reply = { ...message, body: 'answer', replyTo: { messageId: promptId } };
    await receive({ ...reply, chatId: 'other@c.us' });
    await receive({ ...reply, body: '/other' });
    const unit = await db.unit.findFirstOrThrow({ where: { ownerBotId: bot.id } });
    const copy = await copyProfile(db, profile.id, 'Other');
    await db.unitProfile.create({ data: { unitId: unit.id, profileId: copy.id } });
    await db.unitAuthority.update({ where: { unitId: unit.id }, data: { defaultProfileId: copy.id } });
    await receive(reply);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    await db.unitAuthority.update({ where: { unitId: unit.id }, data: { defaultProfileId: profile.id } });
    await Promise.all([receive(reply), receive(reply)]);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(await receive(reply)).toBe(false);
  });
  it('binds a private continuation to one actor and unit across distinct unit profiles and rechecks access', async () => {
    const { bot, profile } = await setup();
    const a = await sender(), person = await sender();
    await changeAccount(db, { pluginDatabaseDir, actor: 'operator', botId: bot.id, accountId: a.id, revision: 1 });
    const contexts = new PrivateContextResolver(db, a.id, new UnitResolver(db, a.id));
    const replies: string[] = [];
    async function receive(chatId: string, body: string, actorId = person.actor) {
      return dispatchConversation({ db, accountId: a.id, bindingId: a.id, actorId, selfId: a.actor, peer: async () => actorId,
        message: { ...message, id: randomUUID(), fromMe: false, fromPrimaryPhone: false, body, chatId,
          context: chatId.endsWith('@g.us') ? 'group' : 'private' }, plugins: [registration], groupProfile: await new UnitResolver(db, a.id).profileForChat(chatId) ?? undefined,
        translator: async () => key => registration.manifest.defaultMessages[key] ?? key,
        transport: { sendText: async (_, text) => { replies.push(text); return { messageId: randomUUID() }; } },
        contexts, origins: { record: async () => {}, lookup: async () => new Map() } });
    }
    const invite = async () => {
      const chatId = randomUUID() + '@g.us';
      const unit = await db.unit.create({ data: { kind: 'COMMUNITY', name: chatId,
        chats: { create: { chatId, origin: 'ROOT' } } } });
      const group = await db.groupRegistry.create({ data: { chatId, displayName: chatId, enrollmentStatus: 'ENROLLED',
        runtimeBindingId: a.id } });
      const owned = await db.botProfile.create({ data: { name: chatId, kind: 'GROUP_BUNDLE',
        ownership: { create: { unitId: unit.id } }, pluginInstances: { create: { pluginId: registration.manifest.pluginId, enabled: true } } } });
      await db.unitAuthority.create({ data: { unitId: unit.id, soloBotId: bot.id, defaultProfileId: owned.id } });
      const access = await db.identityAccessRecord.create({ data: { runtimeBindingId: a.id, identityId: person.actor,
        plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER', groupId: group.id, unitId: unit.id } });
      const voice = await db.assistantUnitPersonality.create({ data: { ownerBotId: bot.id, unitId: unit.id, mode: 'REVIEW' } });
      expect(await receive(chatId, '/join')).toBe(true);
      const command = replies.at(-1)!.match(/\/confirm w1-\w+/)![0];
      return { unit, access, command, voice };
    };
    const first = await invite(), second = await invite();
    expect((await selectedVoice(db, { unitId: second.unit.id, botIdentityId: a.actor }))?.id).toBe(second.voice.id);
    expect(first.voice.id).not.toBe(second.voice.id);
    await receive(message.chatId, first.command, a.actor);
    expect(replies).toHaveLength(2);
    await receive(message.chatId, first.command);
    expect(replies.at(-1)).toBe('You are registered.');
    await receive(message.chatId, first.command);
    await db.identityAccessRecord.update({ where: { id: second.access.id }, data: { active: false } });
    await receive(message.chatId, second.command);
    expect(replies).toHaveLength(3);
    const records = await db.botPluginRecord.findMany({ where: { botId: bot.id, pluginId: registration.manifest.pluginId } });
    expect(records.find(r => r.unitId === first.unit.id)?.value).toBe('confirmed');
    expect(records.find(r => r.unitId === second.unit.id)?.value).toBe('pending');
  });
  it('lets an operator enable personal assistance without a group, with ordinary notes kept private', async () => {
    const a = await sender();
    const app = { WHATSAPP_ACCOUNT_ID: a.id, RUNTIME_BINDING_ID: a.id } as AppConfig;
    const directory = new BotDirectory(db, app);
    const change = (value: unknown) => directory.change(value, 'operator');
    const bot = await change({ action: 'create', name: 'Private assistant', accountId: a.id }) as { id: string };
    const profile = await db.botProfile.findFirstOrThrow({ where: { ownership: { unit: { ownerBotId: bot.id } } } });
    await expect(change({ action: 'profile', name: 'Personal' })).rejects.toThrow();
    await change({ action: 'account', botId: bot.id, accountId: a.id, revision: 1, confirm: true });
    await change({ action: 'selfChat', botId: bot.id, profileId: profile.id });
    const directAssistant = personalAssistant(db, app);
    const enable = (enabled: boolean) => change({ action: 'enable', profileId: profile.id,
      pluginId: directAssistant.manifest.pluginId, enabled });
    const sendText = vi.fn(async () => ({ messageId: randomUUID() }));
    const receive = (body: string) => dispatchConversation({ db, accountId: a.id, bindingId: a.id, actorId: a.actor,
      selfId: a.actor, peer: async () => a.actor, message: { ...message, body }, plugins: [], directAssistant,
      translator: async () => key => key, transport: { sendText },
      contexts: new PrivateContextResolver(db, a.id, new UnitResolver(db, a.id)),
      origins: { record: async () => {}, lookup: async () => new Map() } });
    const question = '/assistant ' + 'x'.repeat(801);
    expect(await receive(question)).toBe(false);
    const source = vi.spyOn(consoleSources, 'loadConsolePluginSource').mockResolvedValue({
      verifiedConversation: true, plugin: directAssistant
    } as Awaited<ReturnType<typeof consoleSources.loadConsolePluginSource>>);
    try {
      await enable(true);
      expect((await directory.read()).profiles.find(p => p.id === profile.id)?.pluginInstances).toHaveLength(1);
      expect(await receive('a private note')).toBe(false);
      expect(await receive(question)).toBe(true);
      expect(sendText).toHaveBeenCalledWith(message.chatId, 'official.nl-assistant.questionTooLong');
      await enable(false);
      expect(await receive(question)).toBe(false);
      expect(sendText).toHaveBeenCalledTimes(1);
    } finally { source.mockRestore(); }
  });
});
