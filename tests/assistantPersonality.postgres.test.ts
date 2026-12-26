import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AssistantPersonalityService } from '../src/platform/operatorConsole/assistantPersonalityService';
import { humourEvents, semanticHumourExchange } from '../src/platform/nlAssistant/palhacoteCoreArchive';
import { humourEstablished, scopedHumour } from '../src/platform/nlAssistant/palhacoteCore';
import { AssistantPersonalityStore } from '../src/platform/nlAssistant/personalityStore';
import { AssistantArchiveLearner, conversationSetting, readConversationSetting } from '../src/platform/nlAssistant/personalityArchiveLearning';
import { AssistantSemanticHumourWorker } from '../src/platform/nlAssistant/palhacoteCoreSemanticWorker';
import { semanticHumourConfig } from '../src/platform/nlAssistant/palhacoteCoreSemanticConfig';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { type PersonalityAddress } from '../src/platform/nlAssistant/personality';
import { DeterministicAssistantModel } from '../src/platform/nlAssistant/model';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { interpretFeedback, personalizeReply } from '../.cache/official-plugin-tests/legacy-assistant/personality';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

const url = process.env.WABP_PERSONALITY_TEST_DATABASE_URL;
describe.skipIf(!url)('scoped personality in PostgreSQL', () => {
  const db = new PrismaClient({ datasourceUrl: url ?? 'postgresql://unused@localhost:1/unused' });
  const members: string[] = [];
  const created: { account: string; identity: string; binding: string }[] = [];
  const model = new DeterministicAssistantModel();
  const config = parseAssistantConfig({ enabled: true });
  const crews: string[] = [];
  async function share(unitId: string, ...bots: string[]) {
    crews.push(unitId);
    await db.crewIdentity.create({ data: { id: unitId, createdBy: 'test', createdAt: '', position: crews.length,
      members: { create: bots.map((botId, position) => ({ botId, position, addedAt: '', addedBy: 'test' })) } } });
    await db.unitAuthority.update({ where: { unitId }, data: { soloBotId: null, crewId: unitId } });
  }
  afterAll(async () => {
    await db.unitAuthority.deleteMany({ where: { crewId: { in: crews } } });
    await db.$transaction([
      db.crewMembership.deleteMany({ where: { crewId: { in: crews } } }),
      db.crewIdentity.deleteMany({ where: { id: { in: crews } } }),
    ]);
    for (const row of created) {
      await db.waMessage.deleteMany({ where: { runtimeBindingId: row.binding } });
      await db.assistantUnitPersonality.deleteMany({ where: { ownerBot: { whatsAppAccountId: row.account } } });
      await db.unitAuthority.deleteMany({ where: { solo: { whatsAppAccountId: row.account } } });
      await db.bot.deleteMany({ where: { whatsAppAccountId: row.account } });
      await db.runtimeBinding.deleteMany({ where: { whatsAppAccountId: row.account } });
      await db.whatsAppAccount.deleteMany({ where: { id: row.account } });
      await db.waIdentity.deleteMany({ where: { id: row.identity } });
    }
    await db.waIdentity.deleteMany({ where: { id: { in: members } } });
    await db.$disconnect();
  });

  async function identity() {
    const id = randomUUID();
    const bot = await db.waIdentity.create({ data: { wid: id+'@c.us' } });
    const account = await db.whatsAppAccount.create({ data: { identityId: bot.id } });
    created.push({ account: account.id, identity: bot.id, binding: id });
    const session = await db.whatsAppSession.create({ data: { id, whatsAppAccountId: account.id, localAuthPath: '' } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: account.id, whatsAppSessionId: session.id } });
    const persistent = await db.bot.create({ data: { name: 'Test bot', whatsAppAccountId: account.id } });
    const fresh = () => new AssistantPersonalityStore(db, new MemoryPluginEphemeralStore(), id, account.id, () => bot.id);
    const store = fresh();
    async function group(chat: string, unitId?: string) {
      const scope = unitId ?? (await db.botProfile.create({ data: { kind: 'GROUP_BUNDLE', name: chat, whatsAppAccountId: account.id } })).id;
      // A plugin's scope id is its unit's: a unit made from a release-A profile shares the profile's id (12-14).
      if (!unitId) await db.unit.create({ data: { id: scope, kind: 'GROUP', name: chat, whatsAppAccountId: account.id } });
      const groupWid = chat + '@g.us';
      await db.unitChat.upsert({ where: { chatId: groupWid }, create: { unitId: scope, chatId: groupWid, origin: 'ROOT' }, update: { unitId: scope } });
      const group = await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: groupWid, displayName: chat, enrollmentStatus: 'ENROLLED' } });
      if (!unitId) {
        await db.unitProfile.create({ data: { unitId: scope, profileId: scope } });
        await db.unitAuthority.create({ data: { unitId: scope, soloBotId: persistent.id, defaultProfileId: scope } });
      }
      return { a: { botIdentityId: bot.id, unitId: scope, groupWid }, group: group.id };
    }
    async function member(groupId: string, unitId: string) {
      const person = await db.waIdentity.create({ data: { wid: randomUUID() + '@c.us' } });
      members.push(person.id);
      return db.identityAccessRecord.create({ data: { runtimeBindingId: id, identityId: person.id, unitId, groupId,
        plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER' } });
    }
    return { persistent, store, fresh, group, member, bot: bot.id, runtimeBindingId: id, accountId: account.id };
  }
  it('learns an operator-demonstrated joke from one self mark, verifies both devices, and withdraws replaced marks', async () => {
    const owner = await identity();
    const { a } = await owner.group('operator-joke-' + randomUUID());
    const location = { runtimeBindingId: owner.runtimeBindingId, chatId: a.groupWid };
    const authorWid = (await db.waIdentity.findUniqueOrThrow({ where: { id: owner.bot } })).wid;
    await db.waChat.create({ data: { ...location, context: 'GROUP' } });
    const now = new Date();
    const timestamp = new Date(+now - 1000), since = new Date(+now - 10_000);
    const data = { ...location, fromMe: true, authorWid, timestamp, messageType: 'chat' };
    const text = 'Pardon the pun!';
    const target = await db.waMessage.create({ data: { ...data, waMsgId: randomUUID(), fromPrimaryPhone: true,
      searchDocument: { create: { ...data, bodyText: text, searchText: '', bodyLength: text.length, paginationTimestamp: timestamp } } } });
    const marker = await db.waMessage.create({ data: { ...location, fromMe: true, fromPrimaryPhone: true, waMsgId: randomUUID(),
      messageType: 'reaction', timestamp: now, archiveDisposition: 'semantic_system', reaction: { create: {
        runtimeBindingId: owner.runtimeBindingId, targetWaMsgId: target.waMsgId, reactorWid: authorWid, emoji: '🤣', reactedAt: now } } } });
    const observe = () => humourEvents(db, location, a.unitId, [marker.waMsgId], since, now, true);
    const lessons = async () => (await observe()).flatMap(event => event.votes.map(v => v.practice));
    const lesson = 'humour|operator|wordplay';
    expect(await lessons()).toContain(lesson);
    const summary = [{ practice: lesson, people: 1, days: 1, span: 0, score: 2 }];
    expect(humourEstablished(summary[0]!)).toBe(true);
    expect(scopedHumour(summary, 'Olá!')).toMatchObject({ observations: [{ kind: 'operator', members: 0 }] });
    expect(scopedHumour(summary, 'No jokes please')).toEqual({ keepSerious: true });
    const exchange = () => semanticHumourExchange(db, location, target.waMsgId, since, now);
    expect(await exchange()).toMatchObject({ operatorTaught: true, sourceIds: [target.waMsgId, marker.waMsgId] });
    await db.waMessage.update({ where: { id: target.id }, data: { fromPrimaryPhone: false } });
    expect(await lessons()).toEqual([]);
    await db.outboxMessage.create({ data: { ...location, dedupeKey: randomUUID(), providerMessageId: target.waMsgId, status: 'SENT',
      operatorPrincipalId: 'operator', payloadJson: { kind: 'operator-message', content: { kind: 'text', text } } } });
    expect(await lessons()).toContain(lesson);
    await db.waMessage.update({ where: { id: marker.id }, data: { fromPrimaryPhone: false } });
    expect(await lessons()).toEqual([]);
    await db.waMessage.update({ where: { id: target.id }, data: { operatorReactionId: 'true_' + a.groupWid + '_' + marker.waMsgId } });
    expect(await lessons()).toContain(lesson);
    await db.waMessageReaction.update({ where: { sourceWaMessageId: marker.id }, data: { emoji: '👍' } });
    expect(await lessons()).toEqual([]);
    await db.waMessageReaction.update({ where: { sourceWaMessageId: marker.id }, data: { emoji: '😂', removed: true } });
    expect(await lessons()).toEqual([]);
    expect(await exchange()).toBeUndefined();
    await db.waMessageReaction.update({ where: { sourceWaMessageId: marker.id }, data: { removed: false } });
    await db.waMessageSearchDocument.update({ where: { waMessageId: target.id }, data: { expiresAt: timestamp } });
    expect(await lessons()).toEqual([]);
    expect(await humourEvents(db, { ...location, chatId: 'unrelated@g.us' }, a.unitId, [marker.waMsgId], since, now)).toEqual([]);
  });

  it('excludes linked senders from human learning evidence even after linking an existing person', async () => {
    // Core role tables were retired in 20261213165900. The assistant checks actual account links.
    const { personalityHumanAuthors } = await import('../src/platform/nlAssistant/personalitySources');
    const person = await db.waIdentity.create({ data: { wid: randomUUID() + '@c.us' } });
    members.push(person.id);
    const authors = () => personalityHumanAuthors(db, [person.wid]);
    expect([...(await authors()).values()]).toContain(person.id);
    const linked = await db.whatsAppAccount.create({ data: { identityId: person.id } });
    expect([...(await authors()).values()]).not.toContain(person.id);
    await db.whatsAppAccount.delete({ where: { id: linked.id } });
  });

  async function record(store: AssistantPersonalityStore, a: PersonalityAddress, n: number, answer: string, body: string, actor = 'm' + n % 2) {
    const room = (await store.groupProfile(a))!;
    await store.sent(a, room, 'reply' + n, answer);
    const message: NormalizedMessage = { id: 'feedback'+n, chatId: a.groupWid, body, authorWid: actor, senderWid: actor,
      fromMe: false, timestamp: new Date(Date.UTC(2026, 1, 1 + n)), context: 'group', hasMedia: false, type: 'chat', links: [], mentions: [],
      replyTo: { messageId: 'true_' + a.groupWid + '_reply' + n } };
    const jobs: unknown[] = [];
    await store.observe(a, actor, message, async job => { jobs.push(job.payload); });
    expect(jobs).toHaveLength(1);
    const reflect = () => store.reflect(a, jobs[0], input => interpretFeedback(input, model, config));
    await Promise.all([reflect(), reflect()]);
    return { jobs, message };
  }
  async function reply(store: AssistantPersonalityStore, a: PersonalityAddress, text: string, memberId?: string) {
    return personalizeReply({ store, botIdentityId: a.botIdentityId, unitId: a.unitId,
      audience: memberId ? { memberIdentityId: memberId } : { groupWid: a.groupWid }, model, config,
      question: 'Where do we stand?', result: { kind: 'final', text, history: [] } });
  }

  it('controls one bot and scope, rejects stale group forms, and erases its current and historical evidence', async () => {
    const first = await identity(), second = await identity();
    const origin = await first.group('chosen'), { a } = origin;
    const neighbor = await first.group('neighbor', a.unitId), elsewhere = await first.group('elsewhere');
    const service = new AssistantPersonalityService(db);
    const ctx = { runtimeBindingId: first.runtimeBindingId, unitId: a.unitId };
    const actor = randomUUID();
    expect(await service.state(ctx)).toMatchObject({ scope: { id: a.unitId }, mode: 'OFF', expected: null });
    const target = { botIdentityId: first.bot, unitId: a.unitId, expected: null };
    await expect(service.state({ ...ctx, runtimeBindingId: second.runtimeBindingId })).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.update(ctx, { ...target, mode: 'ACTIVE', botIdentityId: second.bot }, actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.update({ ...ctx, unitId: elsewhere.a.unitId }, { ...target, mode: 'ACTIVE' }, actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.update(ctx, { ...target, mode: 'ACTIVE', linkId: randomUUID() }, actor)).rejects.toThrow();
    const review = await service.update(ctx, { ...target, mode: 'REVIEW' }, actor);
    expect((await first.store.groupProfile(neighbor.a))?.mode).toBe('REVIEW');
    const renamed = await db.bot.update({ where: { id: first.persistent.id }, data: { name: 'Renamed test bot' } });
    expect(await service.state(ctx)).toMatchObject({ bot: { identityId: first.bot, label: renamed.name }, expected: review.expected, mode: 'REVIEW' });
    await expect(service.update(ctx, { ...target, mode: 'ACTIVE' }, actor)).rejects.toMatchObject({ statusCode: 409 });
    await record(first.store, a, 1, 'The hall is free.', 'Give a concrete example.');
    expect((await service.state(ctx)).practices).toEqual([expect.objectContaining({ established: false, people: 1, days: 1 })]);
    await record(first.store, neighbor.a, 2, 'The hall is free.', 'Give a concrete example.');
    const active = await service.update(ctx, { ...target, expected: review.expected, mode: 'ACTIVE' }, actor);
    expect(active.practices).toEqual([expect.objectContaining({ key: 'worked_example', kind: 'reply', established: true, people: 2, days: 2 })]);
    const paused = await service.update(ctx, { ...target, expected: active.expected, mode: 'PAUSED' }, actor);
    expect(paused.practices).toEqual(active.practices);
    const legacy = await db.assistantPersonalityRoom.create({ data: { ...a, mode: 'LOCAL' } });
    await db.assistantPracticeEvidence.create({ data: { roomId: legacy.id, sourceKey: 'old', memberKey: 'one', practice: 'next_step', weight: 1, occurredAt: new Date() } });
    const forget = { ...target, expected: paused.expected, mode: 'FORGET' };
    await expect(service.update(ctx, forget, actor)).rejects.toThrow();
    expect((await service.update(ctx, { ...forget, confirm: true }, actor)).mode).toBe('OFF');
    expect(await first.store.groupProfile(a)).toBeUndefined();
    expect(await first.store.groupProfile(neighbor.a)).toBeUndefined();
    expect(await db.assistantUnitEvidence.count({ where: { profileId: paused.expected!.id } })).toBe(0);
    expect(await db.assistantPracticeEvidence.count({ where: { roomId: legacy.id } })).toBe(0);
    expect((await service.state({ ...ctx, unitId: elsewhere.a.unitId })).mode).toBe('OFF');
    const log = await db.auditLog.findMany({ where: { unitId: ctx.unitId, action: 'operator_console.assistant.personality' } });
    expect(log).toHaveLength(4);
    expect(log.every(row => (row.metadataJson as {topomareUserId: string}).topomareUserId === actor)).toBe(true);
  });

  it('replaces and retracts a reaction once, and ignores another bot and a revoked job', async () => {
    const identityA = await identity(), identityB = await identity();
    const { store } = identityA;
    const { a } = await identityA.group('reaction-test');
    await store.configure(a, 'ACTIVE');
    const room = (await store.groupProfile(a))!;
    await store.sent(a, room, 'original', 'For example, use the hall.');
    const jobs: unknown[] = [];
    const enqueue = async (job: {payload: unknown}) => { jobs.push(job.payload); };
    const incoming = (id: string, emoji: string, at: number): NormalizedMessage => ({
      id, chatId: a.groupWid, authorWid: 'member', senderWid: 'member', timestamp: new Date(at), type: 'reaction', context: 'group',
      body: '', fromMe: false, links: [], mentions: [], hasMedia: false, reaction: { targetMessageId: 'original', emoji, removed: emoji === '' }
    });
    await store.observe(a, identityB.bot, incoming('bot', '👍', 1000), enqueue);
    await store.observe(a, 'member', { ...incoming('self', '👍', 1000), fromMe: true }, enqueue);
    expect(jobs).toEqual([]);
    await store.observe(a, 'member', incoming('pos', '👍', 2000), enqueue);
    await store.observe(a, 'member', incoming('neg', '👎', 3000), enqueue);
    await store.observe(a, 'member', incoming('withdraw', '', 3000), enqueue);
    const reflect = (job: unknown) => store.reflect(a, job, input => interpretFeedback(input, model, config));
    await reflect(jobs[1]);
    await reflect(jobs[0]);
    expect((await store.groupProfile(a))!.summary[0]?.score).toBe(-1);
    await reflect(jobs[2]);
    expect((await store.groupProfile(a))!.summary).toEqual([]);
    await store.observe(a, 'member', incoming('new', '👍', 4000), enqueue);
    await store.configure(a, 'PAUSED');
    await store.configure(a, 'ACTIVE');
    await store.reflect(a, jobs[3], async () => { throw new Error('stale generation'); });
    expect((await store.groupProfile(a))!.summary).toEqual([]);
  });

  it('keeps personality on its unit even when the profile has a different id', async () => {
    const first = await identity(), second = await identity();
    // The profile has its own id; the plugin names the unit, whose id is no profile's.
    const { a, group } = await first.group('unit-room');
    const unit = await db.unit.create({ data: { kind: 'GROUP', name: 'Unit room', whatsAppAccountId: first.accountId } });
    await db.unitChat.upsert({ where: { chatId: a.groupWid }, update: { unitId: unit.id },
      create: { unitId: unit.id, chatId: a.groupWid, origin: 'ROOT' } });
    await db.unitAuthority.delete({ where: { unitId: a.unitId } });
    await db.unitProfile.updateMany({ where: { profileId: a.unitId }, data: { unitId: unit.id } });
    await db.unitAuthority.create({ data: { unitId: unit.id, soloBotId: first.persistent.id, defaultProfileId: a.unitId } });
    const elsewhere = await first.group('unit-elsewhere');
    const member = await first.member(group, unit.id);
    await db.pluginInstance.create({ data: { pluginId: 'official.nl-assistant', botProfileId: a.unitId, enabled: true,
      configJson: { replyStyle: { tone: 'professional', emoji: 'off', warmth: 'default' } } } });
    const address = await first.store.address(unit.id, a.groupWid);
    expect(address).toEqual({ botIdentityId: first.bot, unitId: unit.id, profileId: a.unitId, groupWid: a.groupWid });
    expect(await first.store.address(a.unitId, a.groupWid)).toBeUndefined();
    expect(await first.store.address(unit.id, elsewhere.a.groupWid)).toBeUndefined();
    expect(await second.store.address(unit.id, a.groupWid)).toBeUndefined();
    const style = { tone: 'professional', emoji: 'off' };
    await db.assistantUnitPersonality.create({ data: { ownerBotId: first.persistent.id, unitId: unit.id, mode: 'REVIEW', replyStyle: style } });
    expect(await first.store.replyStyle(unit.id, first.bot, { groupWid: a.groupWid })).toEqual(style);
    expect(await first.store.replyStyle(unit.id, first.bot, { memberIdentityId: member.identityId })).toEqual(style);
    expect(await first.store.replyStyle(unit.id, first.bot, { groupWid: elsewhere.a.groupWid })).toBeUndefined();
    // Learning modes are kept for the bot and unit, read back through the unit in the room and in a member PM.
    expect(await first.store.configure(address!, 'ACTIVE')).toBe(true);
    expect(await db.assistantUnitPersonality.findMany({ where: { ownerBotId: first.persistent.id }, select: { unitId: true, mode: true } }))
      .toEqual([{ unitId: unit.id, mode: 'ACTIVE' }]);
    expect(await first.store.groupProfile(address!)).toMatchObject({ mode: 'ACTIVE' });
    expect(await first.store.memberProfile(unit.id, member.identityId, first.bot)).toMatchObject({ mode: 'ACTIVE' });
  });

  it('reads the same reply style in enrolled rooms and scoped PMs independently of learning', async () => {
    const first = await identity(), second = await identity();
    const { a, group } = await first.group('style-one');
    const other = await first.group('style-two', a.unitId);
    const unrelated = await first.group('style-three');
    const member = await first.member(group, a.unitId);
    await db.pluginInstance.create({ data: {
      pluginId: 'official.nl-assistant', botProfileId: a.unitId, enabled: true,
      configJson: { replyStyle: { tone: 'professional', emoji: 'off', warmth: 'default' } }
    } });
    const style = { tone: 'professional', emoji: 'off' };
    await db.assistantUnitPersonality.create({ data: { ownerBotId: first.persistent.id, unitId: a.unitId, mode: 'REVIEW', replyStyle: style } });
    const current = () => first.store.replyStyle(a.unitId, first.bot, { memberIdentityId: member.identityId });
    expect(await current()).toEqual(style);
    expect(await first.store.replyStyle(a.unitId, first.bot, { groupWid: other.a.groupWid })).toEqual(style);
    expect(await first.store.replyStyle(a.unitId, first.bot, { groupWid: unrelated.a.groupWid })).toBeUndefined();
    expect(await second.store.replyStyle(a.unitId, second.bot, { groupWid: a.groupWid })).toBeUndefined();
    expect(await first.store.replyStyle(a.unitId, first.bot, { memberIdentityId: second.bot })).toBeUndefined();
    await first.store.configure(a, 'ACTIVE');
    await first.store.configure(a, 'PAUSED');
    await first.store.configure(a, 'FORGET');
    expect(await current()).toBeUndefined();
    await db.identityAccessRecord.update({ where: { id: member.id }, data: { active: false } });
    expect(await current()).toBeUndefined();
  });

  it('keeps archive consent, queued work and evidence independent when two bots serve the same unit', async () => {
    const first = await identity(), second = await identity();
    const chat = 'shared-voice-' + randomUUID();
    const { a } = await first.group(chat);
    const { a: b } = await second.group(chat, a.unitId);
    await share(a.unitId, first.persistent.id, second.persistent.id);
    const ca = { runtimeBindingId: first.runtimeBindingId, unitId: a.unitId };
    const cb = { runtimeBindingId: second.runtimeBindingId, unitId: b.unitId };
    const service = new AssistantPersonalityService(db);
    const apply = async (context: typeof ca, botIdentityId: string, action: Record<string, unknown>) => service.update(context, {
      unitId: context.unitId, botIdentityId, expected: (await service.state(context)).expected, ...action
    }, 'operator');
    const voice = (await apply(ca, first.bot, { mode: 'CREATE_VOICE', name: 'Group guide' })).expected!.id;
    await apply(ca, first.bot, { mode: 'VOICE_STYLE', style: { tone: 'direct' } });
    await db.pluginInstance.create({ data: { pluginId: 'official.nl-assistant', botProfileId: b.unitId, enabled: true,
      configJson: { replyStyle: { tone: 'professional' } } } });
    await expect(apply(cb, second.bot, { mode: 'ASSIGN_VOICE', voiceId: voice })).rejects.toThrow();
    expect(await second.store.replyStyle(b.unitId, b.botIdentityId, { groupWid: b.groupWid })).toBeUndefined();
    await apply(ca, first.bot, { mode: 'LEARN_FROM_CONVERSATIONS', enabled: true });
    const secondVoice = (await apply(cb, second.bot, { mode: 'CREATE_VOICE', name: 'Guide' })).expected!.id;
    expect(secondVoice).not.toBe(voice);
    expect((await service.state(cb)).conversationLearning).toBeNull();
    await apply(cb, second.bot, { mode: 'LEARN_FROM_CONVERSATIONS', enabled: true });

    const now = new Date();
    for (const [owner, address, label] of [[first, a, 'first example'], [second, b, 'second example']] as const) {
      const location = { runtimeBindingId: owner.runtimeBindingId, chatId: address.groupWid };
      const bodyText = `Please give a concrete ${label}.`;
      const waMsgId = `${label.replace(' ', '-')}-message`;
      await db.waChat.create({ data: { ...location, context: 'GROUP' } });
      const data = { ...location, fromMe: false, timestamp: now, messageType: 'chat' };
      await db.waMessage.create({ data: { ...data, waMsgId, searchDocument: { create: {
        ...data, bodyText, searchText: '', bodyLength: bodyText.length, paginationTimestamp: now
      } } } });
      await db.assistantUnitEvidence.create({ data: { profileId: owner === first ? voice : secondVoice, sourceKey: (owner === first ? '1' : '2').repeat(64),
        memberKey: label, practice: 'worked_example', weight: 2, occurredAt: now, sourceChatId: address.groupWid, sourceMessageId: waMsgId,
        sourceBotIdentityId: owner.bot, sourceUnitId: address.unitId } });
    }
    await db.assistantUnitPersonality.updateMany({ where: { id: { in: [voice, secondVoice] } }, data: {
      summary: [{ practice: 'worked_example', people: 2, days: 1, score: 4, span: 0 }]
    } });
    const evidence = { profileId: voice, practice: 'worked_example', view: 'all' };
    const local = await service.evidence(ca, evidence);
    expect(local.total).toBe(1);
    expect(local.entries[0]?.excerpt).toContain('first example');
    expect((await service.evidence(cb, { ...evidence, profileId: secondVoice })).entries[0]?.excerpt).toContain('second example');

    const candidate = await db.assistantHumourCandidate.create({ data: { profileId: secondVoice, chatId: b.groupWid, targetId: 'second-target',
      nextCheckAt: now, sourceBotIdentityId: second.bot, sourceUnitId: b.unitId } });
    const worker = new AssistantSemanticHumourWorker(db, {} as AppConfig, first.runtimeBindingId, first.accountId, () => first.bot);
    const since = (await service.state(ca)).conversationLearning?.since;
    if (!since) throw new Error('Expected the first bot’s archive learning to be active');
    await worker.advance({ profileId: voice, botIdentityId: first.bot, unitId: a.unitId, archiveSince: new Date(since) },
      { enabledAt: since, config: semanticHumourConfig.parse({ mode: 'semantic', dailyEscalations: 0 }) }, now);
    expect(await db.assistantHumourCandidate.findUnique({ where: { profileId_id: { profileId: secondVoice, id: candidate.id } } }))
      .toMatchObject({ status: 'pending', leaseUntil: null });
    await apply(ca, first.bot, { mode: 'LEARN_FROM_CONVERSATIONS', enabled: false });
    expect((await service.state(cb)).conversationLearning).not.toBeNull();
    expect(await db.assistantHumourCandidate.count({ where: { profileId: secondVoice, sourceBotIdentityId: second.bot } })).toBe(1);
    await apply(ca, first.bot, { mode: 'FORGET', confirm: true });
    expect(await db.assistantUnitEvidence.count({ where: { profileId: voice, sourceBotIdentityId: first.bot } })).toBe(0);
    expect((await service.evidence(cb, { ...evidence, profileId: secondVoice })).total).toBe(1);
    await db.assistantUnitPersonality.delete({ where: { id: secondVoice } });
  });

  it('learns across enrolled groups, applies the same habits in current member PMs, and isolates bots and scopes', async () => {
    const first = await identity(), second = await identity();
    const origin = await first.group('walk'), sibling = await first.group('workshop', origin.a.unitId);
    const elsewhere = await first.group('other-scope'), otherBot = await second.group('walk', origin.a.unitId);
    await share(origin.a.unitId, first.persistent.id, second.persistent.id);
    const membership = await first.member(sibling.group, sibling.a.unitId);
    await first.store.configure(origin.a, 'REVIEW');
    await first.store.configure(elsewhere.a, 'ACTIVE');
    await second.store.configure(otherBot.a, 'ACTIVE');
    const neutral = 'For example, book the hall.\n\nThe open decision is capacity.';
    await record(first.store, origin.a, 1, 'Here is the plan.', 'What is still open?', 'one');
    // Equal stanza IDs in different groups are distinct feedback from the same person.
    await record(first.store, sibling.a, 1, 'Here is the plan.', 'What is still open?', 'one');
    const profile = (await first.store.groupProfile(sibling.a))!;
    expect(profile.summary[0]?.people).toBe(1);
    expect(await db.assistantUnitEvidence.count({ where: { profileId: profile.id } })).toBe(2);
    await record(first.store, sibling.a, 2, 'Here is the plan.', 'What is still open?', 'two');
    expect((await reply(first.store, sibling.a, neutral)).text).toBe(neutral);
    await first.store.configure(sibling.a, 'ACTIVE');
    const shared = await reply(first.fresh(), origin.a, neutral);
    expect(shared.text).toMatch(/^The open decision/);
    expect(await reply(first.fresh(), sibling.a, neutral)).toEqual(shared);
    expect(await reply(first.fresh(), origin.a, neutral, membership.identityId)).toEqual({ text: shared.text });
    expect(await reply(first.fresh(), origin.a, neutral, 'outsider')).toEqual({ text: neutral });
    expect((await reply(first.store, elsewhere.a, neutral)).text).toBe(neutral);
    expect((await reply(second.store, otherBot.a, neutral)).text).toBe(neutral);
    expect(await second.store.groupProfile(origin.a)).toBeUndefined();
    for (const [day, address] of [[3, origin.a], [4, sibling.a]] as const)
      await record(first.store, address, day, 'The regular walk starts soon.', 'We call "regular walk" "Dawn Loop".');
    expect((await reply(first.fresh(), sibling.a, 'The regular walk starts soon.', membership.identityId)).text).toContain('Dawn Loop');
    const last = await record(first.store, origin.a, 5, neutral, 'Exactly!');
    await first.store.observe(origin.a, membership.identityId, { ...last.message, context: 'private', chatId: 'person@c.us' },
      async () => { throw new Error('Private messages must never enqueue reflection'); });
    await db.identityAccessRecord.update({ where: { id: membership.id }, data: { active: false } });
    expect(await reply(first.store, origin.a, neutral, membership.identityId)).toEqual({ text: neutral });
    await db.groupRegistry.update({ where: { id: sibling.group }, data: { enrollmentStatus: 'LEFT' } });
    expect(await first.store.groupProfile(sibling.a)).toBeUndefined();
    expect((await first.store.groupProfile(origin.a))?.id).toBe(profile.id);
    await first.store.configure(origin.a, 'FORGET');
    await first.store.configure(origin.a, 'ACTIVE');
    await first.store.reflect(origin.a, last.jobs[0], async () => { throw new Error('withdrawn work was replayed'); });
    expect((await first.store.groupProfile(origin.a))?.summary).toEqual([]);
  });

  it('seeds from enrolled and retired scoped groups, imports selected votes once, and can undo or start fresh', async () => {
    const owner = await identity();
    const { a, group } = await owner.group('seed-home'), sibling = await owner.group('seed-neighbor', a.unitId);
    const other = await owner.group('seed-other'), peer = await identity();
    const ignored = await owner.group('seed-ignored', a.unitId), community = await owner.group('seed-community', a.unitId);
    await db.groupRegistry.updateMany({ where: { id: { in: [sibling.group, other.group, community.group] } }, data: { enrollmentStatus: 'LEFT' } });
    await db.groupRegistry.update({ where: { id: ignored.group }, data: { enrollmentStatus: 'IGNORED' } });
    await db.groupCommunityMetadata.create({ data: {
      groupId: sibling.group, linkedParentChatId: community.a.groupWid, metadataSource: 'test', metadataKeysJson: []
    } });
    const ctx = { runtimeBindingId: owner.runtimeBindingId, unitId: a.unitId };
    const bot = { botIdentityId: a.botIdentityId, unitId: a.unitId };
    const service = new AssistantPersonalityService(db);
    const actor = randomUUID();
    const one = await owner.member(group, a.unitId), two = await owner.member(sibling.group, a.unitId);
    const wid = async (id: string) => (await db.waIdentity.findUniqueOrThrow({ where: { id }, select: { wid: true } })).wid;
    const first = await wid(one.identityId), second = await wid(two.identityId);
    const date = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000);
    const filter = { groupIds: [a.groupWid, sibling.a.groupWid], from: date(70).toISOString().slice(0,10), through: date(1).toISOString().slice(0,10) };
    await db.waIdentityAlias.create({ data: { identityId: one.identityId, wid: 'member-one@lid' } });
    const message = async (chat: string, id: string, who: string, text: string, ago = 40, fromMe = false, target?: string) => {
      await db.waChat.upsert({ where: { runtimeBindingId_chatId: { runtimeBindingId: ctx.runtimeBindingId, chatId: chat } },
        create: { runtimeBindingId: ctx.runtimeBindingId, chatId: chat, context: chat.endsWith('@g.us') ? 'GROUP' : 'PRIVATE' }, update: {} });
      const data = { runtimeBindingId: ctx.runtimeBindingId, chatId: chat, timestamp: date(ago), messageType: 'chat', fromMe, authorWid: who };
      return db.waMessage.create({ data: { ...data, waMsgId: id, ...(target ? { reply: { create: { targetWaMsgId: target } } } : {}),
        searchDocument: { create: { ...data, bodyText: text, searchText: text, bodyLength: text.length } } } });
    };
    const term = 'We call "regular walk" "Dawn Loop".';
    await message(a.groupWid, 'term1', 'member-one@lid', term);
    await message(sibling.a.groupWid, 'term2', second, 'Aqui, «Dawn Loop» significa «regular walk».', 39);
    await message(a.groupWid, 'owned', 'bot@c.us', 'For example, use the hall.', 42, true);
    await message(a.groupWid, 'unverified', first, 'Please give us an example.', 38, false, 'owned');
    await message(a.groupWid, 'verified', 'bot@c.us', 'For example, try the hall.', 44, true);
    await db.assistantThread.create({ data: { runtimeBindingId: ctx.runtimeBindingId, unitId: a.unitId, chatSurface: 'group',
      starterInvocation: 'mention', expiresAt: date(-1), messages: { create: { runtimeBindingId: ctx.runtimeBindingId, unitId: a.unitId,
        chatId: a.groupWid, role: 'assistant', providerMessageId: 'verified', fromMe: true, source: 'plugin_action_send',
        messageType: 'chat', expiresAt: date(-1), messageTimestamp: date(44) } } } });
    const reaction = async (target: string, removed = false) => {
      const id = randomUUID();
      return db.waMessage.create({ data: { runtimeBindingId: ctx.runtimeBindingId, waMsgId: id, chatId: a.groupWid, authorWid: first,
        timestamp: date(38), messageType: 'reaction', archiveDisposition: 'semantic_system',
        reaction: { create: { runtimeBindingId: ctx.runtimeBindingId, reactorWid: first, emoji: '👍', removed, targetWaMsgId: target, reactedAt: date(38) } } } });
    };
    await reaction('verified');
    await reaction('owned');
    const hidden = await message(a.groupWid, 'redacted', first, term);
    await db.waMessageSearchDocument.update({ where: { waMessageId: hidden.id }, data: { redactedAt: new Date() } });
    const expired = await message(a.groupWid, 'expired', first, term);
    await db.waMessageSearchDocument.update({ where: { waMessageId: expired.id }, data: { expiresAt: date(1) } });
    const edited = await message(a.groupWid, 'edited', first, term);
    await db.waObjectStateEvent.create({ data: { runtimeBindingId: ctx.runtimeBindingId, sourceWaMsgId: 'edit', targetWaMessageId: edited.id,
      targetWaMsgId: 'edited', eventKind: 'MESSAGE_EDIT', payloadJson: {}, occurredAt: date(2) } });
    await message(a.groupWid, 'sensitive', first, term);
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId: ctx.runtimeBindingId, providerMessageId: 'sensitive', purpose: 'test' } });
    await message(a.groupWid, 'otherbot', await wid(peer.bot), term);
    await message(a.groupWid, 'old', first, term, 130);
    await message(a.groupWid, 'ordinary', first, 'Here is an example of a regular walk.');
    await message(other.a.groupWid, 'elsewhere', first, term);
    await message('member@c.us', 'pm', first, term);
    const request = { ...bot, expected: null, filter };
    const preview = await service.preview(ctx, request);
    expect(preview.examples.map(e => e.kind).sort()).toEqual(['reaction','term','term','unverified']);
    expect(preview.examples.every(e => !e.alreadyCounted)).toBe(true);
    expect(await service.state(ctx)).toMatchObject({ mode: 'OFF', historyGroupIds: [a.groupWid], groups: [
      { id: a.groupWid, retired: false }, { id: sibling.a.groupWid, retired: true }
    ] });
    const saveGroups = { ...bot, expected: null, mode: 'SAVE_HISTORY_GROUPS', groupIds: filter.groupIds };
    for (const groupIds of [['member@c.us'], [other.a.groupWid], [ignored.a.groupWid], [community.a.groupWid]]) {
      await expect(service.preview(ctx, { ...request, filter: { ...filter, groupIds } })).rejects.toMatchObject({ statusCode: 409 });
      await expect(service.update(ctx, { ...saveGroups, groupIds }, actor)).rejects.toMatchObject({ statusCode: 409 });
    }
    await service.update(ctx, saveGroups, actor);
    expect(await new AssistantPersonalityService(db).state(ctx)).toMatchObject({
      mode: 'OFF', expected: null, imports: [], historyGroupIds: filter.groupIds
    });
    const select = (kind: string) => preview.examples.filter(e => e.kind === kind).map(e => e.id);
    const apply = { ...request, mode: 'IMPORT', confirm: true, selected: [...select('term'), ...select('reaction')] };
    await expect(service.update(ctx, { ...apply, selected: ['a'.repeat(64)] }, actor)).rejects.toMatchObject({ statusCode: 409 });
    const seeded = await service.update(ctx, apply, actor);
    expect(seeded).toMatchObject({ mode: 'REVIEW', imports: [{ count: 3 }] });
    expect(seeded.practices).toContainEqual(expect.objectContaining({ kind: 'term', label: '“Dawn Loop” for “regular walk”', established: true, people: 2, days: 2 }));
    expect((await service.evidence(ctx, { profileId: seeded.expected!.id, practice: 'worked_example' })).entries[0])
      .toMatchObject({ kind: 'reaction', excerpt: '👍', direction: 'supports' });
    const termEvidence = { profileId: seeded.expected!.id, practice: seeded.practices.find(item => item.kind === 'term')!.key };
    expect((await service.evidence(ctx, termEvidence)).entries).toHaveLength(2);
    await expect(service.evidence({ ...ctx, runtimeBindingId: peer.runtimeBindingId }, termEvidence)).rejects.toMatchObject({ statusCode: 404 });
    const current = { ...request, expected: seeded.expected };
    expect((await service.preview(ctx, current)).examples.filter(e => e.alreadyCounted)).toHaveLength(3);
    expect((await service.update(ctx, { ...apply, expected: seeded.expected }, actor)).imports).toEqual(seeded.imports);
    const active = await service.update(ctx, { ...bot, expected: seeded.expected, mode: 'ACTIVE' }, actor);
    expect((await reply(owner.store, a, 'A regular walk today.', one.identityId)).text).toContain('Dawn Loop');
    expect(await owner.store.groupProfile(sibling.a)).toBeUndefined();
    const room = (await owner.store.groupProfile(a))!;
    const event = { id: 'withdrawal', chatId: a.groupWid, body: '', authorWid: first, senderWid: first,
      fromMe: false, timestamp: new Date(), context: 'group' as const, hasMedia: false, type: 'reaction', links: [], mentions: [],
      reaction: { targetMessageId: 'verified', emoji: '👎', removed: false } };
    const unexpectedJob = async () => { throw new Error('Historical reaction changes are resolved locally'); };
    await owner.store.observe(a, one.identityId, { ...event, reaction: { ...event.reaction, emoji: '', removed: true } }, unexpectedJob);
    await owner.store.observe(a, one.identityId, { ...event, timestamp: new Date(event.timestamp.getTime() + 1000) }, unexpectedJob);
    const undo = { ...bot, expected: active.expected, mode: 'UNDO_IMPORT', batchId: seeded.imports[0]!.id, confirm: true };
    const undone = await service.update(ctx, undo, actor);
    expect(undone.imports).toEqual([]);
    expect(undone.practices).toEqual([expect.objectContaining({ score: -1 })]);
    expect((await db.assistantUnitEvidence.findMany({ where: { profileId: room.id } }))).toHaveLength(1);
    const recheck = { ...current, expected: active.expected };
    const reviewed = await service.preview(ctx, recheck);
    const unverified = reviewed.examples.find(e => e.kind === 'unverified')!;
    await db.waMessageSearchDocument.update({ where: { waMessageId: (await db.waMessage.findUniqueOrThrow({
      where: { runtimeBindingId_waMsgId: { runtimeBindingId: ctx.runtimeBindingId, waMsgId: 'owned' } } })).id }, data: { redactedAt: new Date() } });
    await expect(service.update(ctx, { ...recheck, mode: 'IMPORT', selected: [unverified.id], confirm: true }, actor)).rejects.toMatchObject({ statusCode: 409 });
    await db.assistantUnitPersonality.update({ where: { id: active.expected!.id }, data: { replyStyle: { tone: 'professional' } } });
    await expect(service.update(ctx, { ...bot, expected: active.expected, mode: 'START_FRESH' }, actor)).rejects.toThrow();
    const reset = await service.update(ctx, { ...bot, expected: active.expected, mode: 'START_FRESH', confirm: true }, actor);
    expect(reset).toMatchObject({ mode: 'ACTIVE', practices: [], imports: [], historyGroupIds: filter.groupIds });
    expect(reset.expected!.id).not.toBe(room.id);
    expect(await owner.store.replyStyle(a.unitId, owner.bot, { groupWid: a.groupWid })).toEqual({ tone: 'professional' });
    await expect(service.update(ctx, { ...apply, expected: active.expected }, actor)).rejects.toMatchObject({ statusCode: 409 });
    const audit = JSON.stringify(await db.auditLog.findMany({ where: { unitId: a.unitId } }));
    expect(audit).not.toContain('Dawn Loop');
    expect(audit).not.toContain(first);
  });

  it('learns linked humour across selected groups, rechecks changed reactions and serves scoped cards and PMs', async () => {
    const owner = await identity();
    const { a, group } = await owner.group('humour-active');
    const retired = await owner.group('humour-retired', a.unitId), excluded = await owner.group('humour-excluded', a.unitId);
    await db.groupRegistry.update({ where: { id: retired.group }, data: { enrollmentStatus: 'LEFT' } });
    const service = new AssistantPersonalityService(db);
    const ctx = { runtimeBindingId: owner.runtimeBindingId, unitId: a.unitId };
    const target = { botIdentityId: owner.bot, unitId: a.unitId, expected: null };
    await service.update(ctx, { ...target, mode: 'SAVE_HISTORY_GROUPS', groupIds: [a.groupWid, retired.a.groupWid] }, 'operator');
    const enabled = await service.update(ctx, { ...target, mode: 'LEARN_FROM_CONVERSATIONS', enabled: true }, 'operator');
    const links = await Promise.all([0,1,2].map(() => owner.member(group, a.unitId)));
    const people = await Promise.all(links.map(link => db.waIdentity.findUniqueOrThrow({ where: { id: link.identityId } })));
    const learner = new AssistantArchiveLearner(db, owner.runtimeBindingId, owner.accountId, () => owner.bot);
    const { runtimeBindingId } = ctx;
    for (const chatId of [a.groupWid, retired.a.groupWid, excluded.a.groupWid, 'private@c.us']) {
      await db.waChat.create({ data: { runtimeBindingId, chatId, context: chatId.endsWith('@g.us') ? 'GROUP' : 'PRIVATE' } });
    }
    async function message(chatId: string, n: number, person: number, body: string, reply?: string) {
      const timestamp = new Date(Date.now() - (8 - n) * 86400000);
      const data = { runtimeBindingId, chatId, authorWid: people[person]!.wid, timestamp, messageType: 'chat' };
      return db.waMessage.create({ data: { ...data, waMsgId: randomUUID(), ...(reply && { reply: { create: { targetWaMsgId: reply } } }),
        searchDocument: { create: { ...data, bodyText: body, bodyLength: body.length, paginationTimestamp: timestamp, searchText: '' } } } });
    }
    const rxIds: string[] = [];
    let lastJoke = '';
    for (let day = 0; day < 4; day++) {
      const chatId = day % 2 ? retired.a.groupWid : a.groupWid;
      const actor = day % 3, listener = (day + 1) % 3;
      const setup = await message(chatId, day, listener, 'Esqueci-me dos sapatos!');
      const joke = await message(chatId, day + 0.001, actor, 'O clássico «pinguim de capacete»!', setup.waMsgId);
      lastJoke = joke.waMsgId;
      const timestamp = new Date(+joke.timestamp + 1000);
      const waMsgId = randomUUID();
      const r = await db.waMessage.create({ data: { waMsgId, chatId, runtimeBindingId, messageType: 'reaction', timestamp,
        archiveDisposition: 'semantic_system', reaction: { create: { runtimeBindingId, reactorWid: people[listener]!.wid,
          targetWaMsgId: 'false_' + chatId + '_' + joke.waMsgId, emoji: '😂', reactedAt: timestamp } } } });
      rxIds.push(r.id);
      await message(chatId, day + 0.002, listener, 'Essa foi boa!', joke.waMsgId);
    }
    await message(a.groupWid, 5, 1, 'Sem piadas sobre o estacionamento.');
    await message(excluded.a.groupWid, 6, 1, 'Sem piadas sobre horários.');
    await message('private@c.us', 6, 1, 'Sem piadas sobre as reservas.');
    for (let tick = 0; tick < 12 && await learner.advance(); tick++) {}
    const state = await service.state(ctx);
    const habit = state.practices.find(p => p.key.startsWith('humour|reference|'))!;
    expect(habit).toMatchObject({ label: 'Inside joke · “pinguim de capacete”', kind: 'humour', people: 3, days: 4, established: true });
    expect(state.practices).toContainEqual(expect.objectContaining({ key: 'humour|timing|callback', established: true }));
    expect(state.practices.some(p => p.key === 'humour|boundary|logistics')).toBe(false);
    const query = { profileId: enabled.expected!.id, practice: 'humour|feedback|reaction', view: 'all' };
    expect(await service.evidence(ctx, query)).toMatchObject({ total: 4, entries: Array.from({ length: 4 }, () =>
      expect.objectContaining({ kind: 'reaction', excerpt: '😂', relatedExcerpt: 'O clássico «pinguim de capacete»!' })) });
    const timing = await service.evidence(ctx, { ...query, practice: 'humour|timing|callback' });
    expect(timing.entries[0]).toMatchObject({ setupExcerpt: 'Esqueci-me dos sapatos!', relatedExcerpt: 'O clássico «pinguim de capacete»!' });
    const member = { memberIdentityId: people[0]!.id };
    const pm = await owner.store.replyPresentation(a.unitId, owner.bot, member, 'Pinguim de capacete?');
    expect(pm?.learnedPersonality?.humour).toMatchObject({ observations: expect.arrayContaining([expect.objectContaining({ kind: 'reference', name: 'pinguim de capacete' })]) });
    expect((await owner.store.replyPresentation(a.unitId, owner.bot, member, 'E o estacionamento?'))?.learnedPersonality?.humour).toEqual({ keepSerious: true });
    expect(await owner.store.replyPresentation(a.unitId, owner.bot, { memberIdentityId: 'outsider' }, 'Pinguim de capacete?')).toBeUndefined();
    expect(JSON.stringify(pm)).not.toContain('O clássico');
    await db.waMessage.update({ where: { id: rxIds[0]! }, data: { processedAt: new Date(), reaction: { update: { removed: true } } } });
    expect(await learner.advance()).toBe(true);
    expect((await service.evidence(ctx, query)).total).toBe(3);
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId, providerMessageId: lastJoke, purpose: 'test' } });
    expect((await service.evidence(ctx, query)).entries.filter(e => e.kind === 'record')).toHaveLength(1);

    const setup = await message(a.groupWid, 6, 1, 'Esqueci-me dos sapatos!');
    const unmarked = await message(a.groupWid, 6.01, 0, 'Férias para o plano.', setup.waMsgId);
    const addLaugh = (actor: number) => db.waMessage.create({ data: { waMsgId: randomUUID(), chatId: a.groupWid, runtimeBindingId,
      messageType: 'reaction', timestamp: new Date(+unmarked.timestamp + 1000), processedAt: new Date(), archiveDisposition: 'semantic_system',
      reaction: { create: { runtimeBindingId, reactorWid: people[actor]!.wid, targetWaMsgId: unmarked.waMsgId, emoji: '🤣', reactedAt: new Date(+unmarked.timestamp + 1000) } } } });
    await addLaugh(1);
    await message(a.groupWid, 6.03, 1, 'Ahahah!', unmarked.waMsgId);
    for (let i = 0; i < 6 && await learner.advance(); i++) {}
    expect((await service.evidence(ctx, query)).total).toBe(3);
    const extra = await addLaugh(2);
    for (let i = 0; i < 6 && await learner.advance(); i++) {}
    const supported = await service.evidence(ctx, query);
    expect(supported.total).toBe(5);
    expect(supported.entries.filter(e => e.sharedLaughter && e.relatedExcerpt === 'Férias para o plano.')).toHaveLength(2);
    await db.waMessage.update({ where: { id: extra.id }, data: { processedAt: new Date(), reaction: { update: { removed: true } } } });
    for (let i = 0; i < 6 && await learner.advance(); i++) {}
    expect((await service.evidence(ctx, query)).total).toBe(3);
  });

  it('recovers scoped semantic classifications, reconciles audience changes, and reserves each cloud dispatch', async () => {
    const owner = await identity();
    const { a, group } = await owner.group('semantic-eligible');
    const excluded = await owner.group('semantic-excluded', a.unitId);
    const service = new AssistantPersonalityService(db);
    const ctx = { runtimeBindingId: owner.runtimeBindingId, unitId: a.unitId };
    const target = { unitId: a.unitId, botIdentityId: owner.bot };
    const actor = 'semantic-operator';
    await service.update(ctx, { ...target, expected: null, mode: 'SAVE_HISTORY_GROUPS', groupIds: [a.groupWid] }, actor);
    const review = await service.update(ctx, { ...target, expected: null, mode: 'REVIEW' }, actor);
    const expected = review.expected!;
    await service.update(ctx, { ...target, expected, mode: 'LEARN_FROM_CONVERSATIONS', enabled: true }, actor);
    const [local, cloud] = await Promise.all(['ollama', 'openai'].map(provider =>
      db.assistantModelAccount.create({ data: { label: 'test-' + provider, provider, accessType: 'api',
        model: provider === 'ollama' ? 'test-local' : 'gpt-test', position: 0, encryptedCredential: 'unused-mock',
        ...(provider === 'ollama' && {
          modelInventory: { source: 'provider', models: [{ id: 'test-local', label: 'Local', efforts: ['off', 'low'] }] },
          modelGrades: ['off', 'low'].map(effort => ({ model: 'test-local', effort, tier: 'fast', source: 'benchmark',
            version: 'fixture', measuredAt: '2026-01-01T00:00:00.000Z' }))
        }), conversationEnabled: false } })));
    const configure = (values: object, confirmCloud?: true) => service.update(ctx, {
      ...target, expected, mode: 'SEMANTIC_HUMOUR', config: values, ...(confirmCloud && { confirmCloud })
    }, actor);
    await expect(configure({ mode: 'semantic' })).rejects.toMatchObject({ statusCode: 400 });
    await configure({ mode: 'semantic', dailyEscalations: 0, historyDays: 1, dailyRequests: 1, batchSize: 3 });
    const links = await Promise.all([0, 1, 2, 3].map(() => owner.member(group, a.unitId)));
    const people = await Promise.all(links.map(link => db.waIdentity.findUniqueOrThrow({ where: { id: link.identityId } })));
    const { runtimeBindingId } = ctx;
    for (const chatId of [a.groupWid, excluded.a.groupWid]) {
      await db.waChat.create({ data: { runtimeBindingId, chatId, context: 'GROUP' } });
    }
    async function addExchange(remark: string, chatId = a.groupWid) {
      const timestamp = new Date(Date.now() - 250);
      const data = { runtimeBindingId, chatId, authorWid: people[0]!.wid, timestamp, messageType: 'chat' };
      const message = await db.waMessage.create({ data: { ...data, waMsgId: randomUUID(), processedAt: new Date(),
        searchDocument: { create: { ...data, bodyText: remark, bodyLength: remark.length, paginationTimestamp: timestamp, searchText: '' } } } });
      const reactions = await Promise.all([1, 2, 3].map(index => db.waMessage.create({ data: {
        waMsgId: randomUUID(), chatId, runtimeBindingId, messageType: 'reaction', timestamp: new Date(+timestamp + 100),
        processedAt: new Date(), archiveDisposition: 'semantic_system',
        reaction: { create: { runtimeBindingId, reactorWid: people[index]!.wid, targetWaMsgId: message.waMsgId,
          emoji: '😂', reactedAt: new Date(+timestamp + 100) } }
      } })));
      return { ...message, reactions };
    }
    const first = await addExchange('O parlamento dos tachos aprovou a sopa.');
    await addExchange('Let us open a subcommittee to investigate our lunch break.');
    await addExchange('A corda pediu férias.');
    await addExchange('O quintal está aberto amanhã.', excluded.a.groupWid);

    const kick = vi.fn<AssistantSemanticHumourWorker['kick']>();
    const learner = new AssistantArchiveLearner(db, runtimeBindingId, owner.accountId, () => owner.bot, { kick, stop: async () => {} });
    const checkArchive = async () => {
      for (let tick = 0; tick < 8 && await learner.advance(); tick++) {}
      return kick.mock.calls.at(-1)!;
    };
    let call = await checkArchive();
    const candidate = () => db.assistantHumourCandidate.findMany({ where: { profileId: expected.id } });
    expect(await candidate()).toHaveLength(2);
    const providerCalls: string[] = [];
    let failLocal = false;
    const createClassifier = vi.fn(async (_app: AppConfig, _account: unknown, provider: 'ollama' | 'openai') => {
      return async (input: { data: string }) => {
        providerCalls.push(provider);
        if (provider === 'ollama' && failLocal) throw new TypeError('Local inference endpoint unreachable');
        const rows = JSON.parse(input.data) as Array<{ id: string; remark: string }>;
        const results = rows.map(row => ({
          id: row.id, verdict: /subcommittee|ceiling tiles/u.test(row.remark) ? 'other' : provider === 'ollama' && row.remark.includes('agenda') ? 'ambiguous' : 'humour',
          styles: [], timing: [], evidence: []
        })).map((result, index) => result.verdict === 'humour' ? { ...result, styles: ['dry'],
          evidence: [{ source: 'remark', excerpt: rows[index]!.remark.slice(0, 20) }] } : result);
        return { text: JSON.stringify({ results }), inputTokens: 42, outputTokens: 12 };
      };
    });
    const worker = () => new AssistantSemanticHumourWorker(db, {} as AppConfig, runtimeBindingId, owner.accountId, () => owner.bot, createClassifier);
    await Promise.all([worker().advance(...call), worker().advance(...call)]);
    expect(providerCalls).toEqual(['ollama']);
    const semanticRows = () => db.assistantUnitEvidence.findMany({ where: { profileId: expected.id, semanticCandidateId: { not: null } } });
    expect(await semanticRows()).toMatchObject([{ practice: 'humour|style|dry', sourceMessageId: first.waMsgId, weight: 2 }]);
    expect((await service.state(ctx)).practices).toContainEqual(expect.objectContaining({ key: 'humour|style|dry', people: 1, established: false }));
    expect((await service.evidence(ctx, { profileId: expected.id, practice: 'humour|style|dry' })).entries[0])
      .toMatchObject({ provenance: 'semantic', excerpt: 'O parlamento dos tachos aprovou a sopa.' });
    expect(JSON.stringify(await candidate())).not.toContain('parlamento');

    const budgeted = await addExchange('The ceiling tiles just voted to adjourn.');
    call = await checkArchive();
    await db.assistantHumourCandidate.updateMany({ where: { profileId: expected.id }, data: { nextCheckAt: new Date(0) } });
    await worker().advance(...call);
    expect((await candidate()).find(row => row.targetId === budgeted.waMsgId)?.status).toBe('budget');
    expect(providerCalls).toEqual(['ollama']);
    expect(await semanticRows()).toHaveLength(1);
    await db.waMessage.updateMany({ where: { id: { in: first.reactions.slice(0, 2).map(r => r.id) } }, data: { processedAt: new Date() } });
    await db.waMessageReaction.updateMany({ where: { sourceWaMessageId: { in: first.reactions.slice(0, 2).map(r => r.id) } }, data: { removed: true } });
    call = await checkArchive();
    await worker().advance(...call);
    expect(await semanticRows()).toHaveLength(0);

    await configure({ dailyRequests: 4, dailyEscalations: 1 }, true);
    const current = await addExchange('O lápis pediu para tirar a agenda desta ata.');
    call = await checkArchive();
    await worker().advance(...call);
    expect(providerCalls).toEqual(['ollama', 'ollama', 'openai']);
    expect(await semanticRows()).toMatchObject([{ sourceMessageId: current.waMsgId }]);
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId, providerMessageId: current.waMsgId, purpose: 'test' } });
    await db.assistantHumourCandidate.updateMany({ where: { profileId: expected.id }, data: { nextCheckAt: new Date(0) } });
    await worker().advance(...call);
    expect(await semanticRows()).toHaveLength(0);

    // A cloud limit of 0 keeps an ambiguous remark on the local account; raising it needs a new confirmation.
    await configure({ dailyRequests: 10, dailyEscalations: 0 });
    await addExchange('A agenda da reunião fugiu pela janela.');
    call = await checkArchive();
    let before = providerCalls.length;
    await worker().advance(...call);
    expect(providerCalls.slice(before)).toEqual(['ollama']);
    await expect(configure({ dailyEscalations: 5 })).rejects.toMatchObject({ statusCode: 400 });
    await configure({ dailyEscalations: 5 }, true);
    await addExchange('A agenda de amanhã mudou-se para o sótão.');
    call = await checkArchive();
    before = providerCalls.length;
    await worker().advance(...call);
    expect(providerCalls.slice(before)).toEqual(['ollama', 'openai']);

    await configure({ dailyRequests: 20, dailyEscalations: 10 });
    const classifyNext = async (remark: string, expectedProviders: string[]) => {
      await addExchange(remark);
      call = await checkArchive();
      const before = providerCalls.length;
      await worker().advance(...call);
      expect(providerCalls.slice(before)).toEqual(expectedProviders);
    };
    await db.assistantModelAccount.update({ where: { id: local!.id }, data: { enabled: false } });
    expect((await service.state(ctx)).semanticHumour).toMatchObject({ status: 'enabled', cloudAllowed: true, cloudOnly: true });
    await classifyNext('O teto pediu uma ata para a reunião.', ['openai']);
    await configure({ dailyEscalations: 0 });
    expect((await service.state(ctx)).semanticHumour).toMatchObject({ status: 'unavailable', cloudAllowed: false, cloudOnly: false });
    await classifyNext('O quadro branco exigiu um advogado.', []);
    await configure({ dailyEscalations: 10 }, true);

    await db.assistantModelAccount.update({ where: { id: local!.id }, data: { enabled: true } });
    failLocal = true;
    await classifyNext('The whiteboard has submitted a motion to adjourn.', ['ollama', 'openai']);
    expect(await db.assistantModelAccount.findUnique({ where: { id: local!.id } })).toMatchObject({ health: 'cooling_down' });
    await classifyNext('The desk has applied for a coffee break.', ['openai']);

    // The router owns the accounts: turning one off there is enough.
    await db.assistantModelAccount.update({ where: { id: local!.id }, data: { enabled: false } });
    expect((await service.state(ctx)).semanticHumour).toMatchObject({ status: 'enabled', cloudOnly: true });
    await classifyNext('O tinteiro decidiu sair mais cedo.', ['openai']);
    const usage = await db.assistantModelUsage.findMany({ where: { subjectKind: 'plugin', subjectId: 'core.semantic-humour' } });
    expect(usage.reduce((sum, row) => sum + row.calls, 0)).toBeGreaterThanOrEqual(providerCalls.length);
    expect(usage.reduce((sum, row) => sum + row.inputTokens, 0)).toBeGreaterThan(0);
    await configure({ mode: 'deterministic' });
    expect(await candidate()).toHaveLength(0);
  }, 30_000);

  it('learns conversational style automatically across members and archived retired groups', async () => {
    const owner = await identity();
    const { a, group } = await owner.group('conversation-active');
    const retired = await owner.group('conversation-retired', a.unitId);
    const ignored = await owner.group('conversation-excluded', a.unitId);
    await db.groupRegistry.update({ where: { id: retired.group }, data: { enrollmentStatus: 'LEFT' } });
    const service = new AssistantPersonalityService(db);
    const ctx = { unitId: a.unitId, runtimeBindingId: owner.runtimeBindingId };
    const target = { unitId: a.unitId, botIdentityId: a.botIdentityId, expected: null };
    await service.update(ctx, { ...target, mode: 'SAVE_HISTORY_GROUPS', groupIds: [a.groupWid, retired.a.groupWid] }, 'operator');
    const enabled = await service.update(ctx, { ...target, mode: 'LEARN_FROM_CONVERSATIONS', enabled: true }, 'operator');
    expect(enabled).toMatchObject({ mode: 'ACTIVE', conversationLearning: { scanned: 0 }, imports: [] });
    const learner = new AssistantArchiveLearner(db, owner.runtimeBindingId, owner.accountId, () => owner.bot);
    const actors = await Promise.all([group, group, retired.group].map(id => owner.member(id, a.unitId)));
    const authors = await Promise.all(actors.map(actor => db.waIdentity.findUniqueOrThrow({ where: { id: actor.identityId } })));
    async function archived(chatId: string, index: number, text: string, options: { suppress?: boolean; sticker?: boolean; quote?: boolean } = {}) {
      const location = { runtimeBindingId: ctx.runtimeBindingId, chatId };
      const timestamp = new Date(Date.now() - (12-index) * 86_400_000);
      const waMsgId = 'observation-' + randomUUID();
      const authorWid = authors[index % authors.length]!.wid;
      const data = { ...location, timestamp, messageType: options.sticker ? 'sticker' : 'chat', authorWid };
      await db.waChat.upsert({ where: { runtimeBindingId_chatId: location }, update: {},
        create: { ...location, context: chatId.endsWith('@g.us') ? 'GROUP' : 'PRIVATE' } });
      await db.waMessage.create({ data: { ...data, waMsgId,
        ...(options.quote ? { reply: { create: { targetWaMsgId: 'normal-message' } } } : {}),
        searchDocument: { create: { ...data, bodyText: text, searchText: '', bodyLength: text.length, paginationTimestamp: timestamp } } } });
      if (options.suppress) await db.sensitiveMessageSuppression.create({ data: {
        runtimeBindingId: ctx.runtimeBindingId, providerMessageId: waMsgId, purpose: 'test'
      } });
    }
    await archived(a.groupWid, 0, 'Olá malta, alguém vai hoje? 🤗');
    await archived(a.groupWid, 1, 'Boas, consigo chegar às dez. 👍');
    await archived(retired.a.groupWid, 2, 'Bora amanhã, a previsão está boa. 🙂');
    await archived(a.groupWid, 0, 'Boas, ainda temos vagas. 👍');
    await archived(a.groupWid, 2, 'Obrigado! - Exemplo', { suppress: true });
    await archived(ignored.a.groupWid, 0, 'Muito obrigado!');
    await archived('private@c.us', 1, 'Well done!');
    expect(await learner.advance()).toBe(true);
    expect(await learner.advance()).toBe(true);
    expect(await learner.advance()).toBe(false);
    const learned = await service.state(ctx);
    expect(learned.conversationLearning).toMatchObject({ scanned: 5 });
    expect(learned.practices).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'conversation|informal', kind: 'style', label: 'Conversational wording', people: 3, days: 3, established: false }),
      expect.objectContaining({ label: 'Occasional emoji', people: 3, days: 3, established: false })
    ]));
    expect(learned.practices.map(h => h.key).sort()).toEqual(['conversation|emoji', 'conversation|informal',
      'expression|agreement|bora', 'expression|greeting|boas', 'expression|greeting|olá malta']);
    await archived(a.groupWid, 3, 'Boas, volto amanhã. 🙂');
    expect(await learner.advance()).toBe(true);
    const applied = { tone: 'conversational', emoji: 'sparingly' };
    expect(await owner.store.replyStyle(a.unitId, owner.bot, { groupWid: a.groupWid })).toEqual(applied);
    expect(await owner.store.replyStyle(a.unitId, owner.bot, { memberIdentityId: authors[0]!.id })).toEqual(applied);
    const query = { profileId: enabled.expected!.id, practice: 'conversation|emoji' };
    const page = await service.evidence(ctx, query);
    expect(page).toMatchObject({ total: 4, entries: Array.from({ length: 3 }, () => expect.objectContaining({ kind: 'message' })) });
    expect(page.next).toBeTruthy();
    expect((await service.evidence(ctx, { ...query, after: page.next })).entries).toHaveLength(1);
    expect((await service.evidence(ctx, { ...query, groupId: retired.a.groupWid })).entries).toEqual([
      expect.objectContaining({ group: 'conversation-retired', excerpt: 'Bora amanhã, a previsão está boa. 🙂' })]);
    const groupVoice = await owner.store.replyPresentation(a.unitId, owner.bot, { groupWid: a.groupWid });
    expect(groupVoice?.learnedPersonality).toMatchObject({ scopeName: 'conversation-active',
      habits: expect.arrayContaining([{ habit: 'Occasional emoji', members: 3, days: 4 }]), expressions: [] });
    expect(await owner.store.replyPresentation(a.unitId, owner.bot, { memberIdentityId: authors[0]!.id })).toEqual(groupVoice);
    expect(await owner.store.replyPresentation(a.unitId, owner.bot, { memberIdentityId: 'missing' })).toBeUndefined();
    expect(await owner.store.replyPresentation(a.unitId, 'another-bot', { groupWid: a.groupWid })).toBeUndefined();
    expect(JSON.stringify(groupVoice)).not.toContain('a previsão');
    // Simulate the stored cursor and unlinked evidence of an already running learner.
    const setting = { whatsAppAccountId_key: conversationSetting(owner.accountId, a.unitId, owner.bot) };
    const { voiceReplayThrough, ...legacy } = readConversationSetting((await db.runtimeSetting.findUniqueOrThrow({ where: setting })).valueJson)!;
    await db.runtimeSetting.update({ where: setting, data: { valueJson: legacy } });
    await db.assistantUnitEvidence.deleteMany({ where: { profileId: query.profileId, practice: { startsWith: 'expression|' } } });
    await db.assistantUnitEvidence.updateMany({ where: { profileId: query.profileId }, data: { sourceMessageId: null, sourceChatId: null } });
    expect((await service.evidence(ctx, query)).entries.every(item => item.kind === 'record')).toBe(true);
    expect(await learner.advance()).toBe(true);
    expect(await learner.advance()).toBe(true);
    expect(await learner.advance()).toBe(false);
    expect((await service.state(ctx)).conversationLearning?.scanned).toBe(legacy.scanned);
    expect(await service.evidence(ctx, { ...query, view: 'all' })).toMatchObject({ total: 4, next: null });
    expect((await service.evidence(ctx, query)).entries.every(item => item.kind === 'message')).toBe(true);
    for (let n = 4; n < 8; n++) {
      await archived(a.groupWid, n, '', { sticker: true, quote: true });
    }
    await archived(retired.a.groupWid, 8, '', { sticker: true });
    expect(await learner.advance()).toBe(true);
    expect(await learner.advance()).toBe(true);
    expect((await service.state(ctx)).practices).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'conversation|stickers_as_replies', kind: 'sticker', label: 'Stickers used as replies', established: true }),
      expect.objectContaining({ key: 'conversation|standalone_stickers', kind: 'sticker', label: 'Stickers used on their own', established: false })
    ]));
    expect((await service.evidence(ctx, { ...query, practice: 'conversation|stickers_as_replies' })).entries.every(e => e.kind === 'sticker_reply')).toBe(true);
    expect((await service.evidence(ctx, { ...query, practice: 'conversation|standalone_stickers' })).entries[0]?.kind).toBe('sticker');
    await archived(a.groupWid, 11, 'Boas, posso ir amanhã.');
    expect(await learner.advance()).toBe(true);
    expect((await owner.store.replyPresentation(a.unitId, owner.bot, { memberIdentityId: authors[0]!.id }))?.learnedPersonality?.expressions)
      .toContainEqual({ use: 'greeting', wording: 'boas', members: 3, days: 4 });
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId: ctx.runtimeBindingId, providerMessageId: 'normal-message', purpose: 'test' } });
    expect((await service.evidence(ctx, { ...query, practice: 'conversation|stickers_as_replies' })).entries.every(e => e.kind === 'record')).toBe(true);
    await db.assistantUnitPersonality.update({ where: { id: (await service.state(ctx)).expected!.id }, data: { replyStyle: { emoji: 'off' } } });
    expect(await owner.store.replyStyle(a.unitId, owner.bot, { groupWid: a.groupWid })).toEqual({ ...applied, stickerUse: 'replies', emoji: 'off' });
    const expected = (await service.state(ctx)).expected;
    const reset = await service.update(ctx, { ...target, expected, mode: 'START_FRESH', confirm: true }, 'operator');
    expect(reset).toMatchObject({ conversationLearning: { scanned: 0 }, practices: [] });
    await expect(service.evidence(ctx, query)).rejects.toMatchObject({ statusCode: 409 });
    expect(await learner.advance()).toBe(false);
    expect(await owner.store.replyStyle(a.unitId, owner.bot, { groupWid: a.groupWid })).toEqual({ emoji: 'off' });
  });

  it('pages through all retained evidence and rechecks source visibility when opening a card', async () => {
    const owner = await identity(), home = await owner.group('evidence-home'), elsewhere = await owner.group('evidence-elsewhere');
    const ctx = { unitId: home.a.unitId, runtimeBindingId: owner.runtimeBindingId };
    const service = new AssistantPersonalityService(db), practice = 'conversation|warm';
    const profile = await db.assistantUnitPersonality.create({ data: { ownerBotId: owner.persistent.id, unitId: ctx.unitId, mode: 'REVIEW',
      summary: [{ practice, people: 6, days: 5, span: 6, score: 19 }] } });
    const query = { profileId: profile.id, practice, view: 'all' };
    const when = new Date();
    const privateChat = 'evidence-private@c.us';
    for (const chatId of [home.a.groupWid, elsewhere.a.groupWid, privateChat]) {
      const location = { runtimeBindingId: ctx.runtimeBindingId, chatId };
      await db.waChat.create({ data: { ...location, context: chatId === privateChat ? 'PRIVATE' : 'GROUP' } });
      const msg = { ...location, timestamp: when, messageType: 'chat' };
      const body = chatId === home.a.groupWid ? 'Obrigado, detalhes em https://private.example.test.' : 'Hidden message text.';
      await db.waMessage.create({ data: { ...msg, waMsgId: chatId, searchDocument: { create: {
        ...msg, bodyText: body, searchText: '', bodyLength: body.length } } } });
    }
    const entries = Array.from({ length: 25 }, (_, n) => {
      const chat = [home.a.groupWid, elsewhere.a.groupWid, privateChat][n] ?? null;
      return { profileId: profile.id, sourceBotIdentityId: owner.bot, sourceUnitId: ctx.unitId, sourceKey: n.toString(16).padStart(64, '0'), memberKey: 'member' + n, practice,
        weight: n === 24 ? 0 : n === 23 ? -2 : 2, occurredAt: when, sourceMessageId: chat, sourceChatId: chat };
    });
    await db.assistantUnitEvidence.createMany({ data: entries });
    const first = await service.evidence(ctx, query);
    expect(first.total).toBe(24);
    expect(first.entries).toHaveLength(20);
    expect(first.entries[0]).toMatchObject({ excerpt: 'Obrigado, detalhes em …', group: 'evidence-home' });
    expect(first.entries.slice(1).every(entry => entry.kind === 'record' && !entry.group && !entry.excerpt)).toBe(true);
    const second = await service.evidence(ctx, { ...query, after: first.next });
    expect(second.entries).toHaveLength(4);
    expect(second.entries.at(-1)?.direction).toBe('discourages');
    expect(second.next).toBeNull();
    await expect(service.evidence(ctx, { ...query, after: 'invalid' })).rejects.toThrow();
    await expect(service.evidence(ctx, { ...query, groupId: elsewhere.a.groupWid })).rejects.toMatchObject({ statusCode: 400 });
    const where = { runtimeBindingId: ctx.runtimeBindingId, chatId: home.a.groupWid };
    for (const data of [{ redactedAt: when }, { redactedAt: null, expiresAt: new Date(when.getTime() - 1000) }]) {
      await db.waMessageSearchDocument.updateMany({ where, data });
      expect((await service.evidence(ctx, query)).entries[0]?.kind).toBe('record');
    }
    await db.waMessageSearchDocument.updateMany({ where, data: { expiresAt: null } });
    const message = await db.waMessage.findFirstOrThrow({ where, select: { id: true, waMsgId: true } });
    await db.waObjectStateEvent.create({ data: { runtimeBindingId: ctx.runtimeBindingId, sourceWaMsgId: 'correction',
      targetWaMessageId: message.id, targetWaMsgId: message.waMsgId, eventKind: 'MESSAGE_EDIT', payloadJson: {}, occurredAt: when } });
    expect((await service.evidence(ctx, query)).entries[0]?.kind).toBe('record');
  });

  it('continues through a busy day with tied timestamps without dropping or repeating evidence', async () => {
    const owner = await identity(), { a, group } = await owner.group('archive-pages');
    const member = await owner.member(group, a.unitId);
    const who = await db.waIdentity.findUniqueOrThrow({ where: { id: member.identityId } });
    const timestamp = new Date(Date.now() - 5 * 86400000), date = timestamp.toISOString().slice(0,10);
    const context = { unitId: a.unitId, runtimeBindingId: owner.runtimeBindingId };
    const location = { runtimeBindingId: owner.runtimeBindingId, chatId: a.groupWid };
    await db.waChat.create({ data: { ...location, context: 'GROUP' } });
    const rows = Array.from({ length: 605 }, (_, i) => ({ ...location, id: owner.bot + '-' + String(i).padStart(4,'0'),
      waMsgId: 'same-day-' + i, messageType: 'chat', timestamp, authorWid: who.wid }));
    await db.waMessage.createMany({ data: rows });
    await db.waMessageSearchDocument.createMany({ data: [rows[0]!, rows[604]!].map(r => ({
      ...location, waMessageId: r.id, timestamp, authorWid: who.wid, messageType: 'chat',
      bodyText: '“Volta” significa “passeio curto”.', searchText: '', bodyLength: 33
    })) });
    const service = new AssistantPersonalityService(db);
    const request = { unitId: a.unitId, botIdentityId: a.botIdentityId, expected: null,
      filter: { from: date, through: date, groupIds: [a.groupWid] } };
    const first = await service.preview(context, request);
    expect(first).toMatchObject({ scanned: 600 });
    expect(first.examples).toHaveLength(1);
    expect(first.next).toHaveLength(1);
    const older = { ...request, filter: { ...request.filter, cursor: first.next } };
    const second = await service.preview(context, older);
    expect(second).toMatchObject({ scanned: 5, next: [] });
    expect(second.examples).toHaveLength(1);
    expect(second.examples[0]!.id).not.toBe(first.examples[0]!.id);
    expect((await service.update(context, { ...older, mode: 'IMPORT', confirm: true, selected: [second.examples[0]!.id] }, randomUUID())).imports[0]?.count).toBe(1);
  });
});
