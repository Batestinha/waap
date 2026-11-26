import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';
import { AssistantPersonalityService } from '../src/platform/operatorConsole/assistantPersonalityService';
import { AssistantPersonalityStore } from '../src/platform/nlAssistant/personalityStore';
import { type PersonalityAddress } from '../src/platform/nlAssistant/personality';
import { DeterministicAssistantModel } from '../src/platform/nlAssistant/model';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { interpretFeedback, personalizeReply } from '../src/plugins/official/nl-assistant/personality';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

const url = process.env.WABP_PERSONALITY_TEST_DATABASE_URL;
describe.skipIf(!url)('scoped personality in PostgreSQL', () => {
  const db = new PrismaClient({ datasourceUrl: url ?? 'postgresql://unused@localhost:1/unused' });
  const created: { account: string; identity: string }[] = [];
  const model = new DeterministicAssistantModel();
  const config = parseAssistantConfig({ enabled: true });
  afterAll(async () => {
    for (const row of created) {
      await db.whatsAppAccount.deleteMany({ where: { id: row.account } });
      await db.waIdentity.deleteMany({ where: { id: row.identity } });
    }
    await db.$disconnect();
  });

  async function identity() {
    const id = randomUUID();
    const bot = await db.waIdentity.create({ data: { wid: id+'@c.us' } });
    const account = await db.whatsAppAccount.create({ data: { identityId: bot.id } });
    created.push({ account: account.id, identity: bot.id });
    const session = await db.whatsAppSession.create({ data: { id, whatsAppAccountId: account.id, localAuthPath: '' } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: account.id, whatsAppSessionId: session.id } });
    const fresh = () => new AssistantPersonalityStore(db, new MemoryPluginEphemeralStore(), id, account.id, () => bot.id);
    const store = fresh();
    async function group(chat: string, groupId?: string) {
      const scope = await db.scope.create({ data: { kind: 'SINGLE_GROUP', name: chat, whatsAppAccountId: account.id } });
      const groupWid = chat+'@g.us';
      const group = groupId ?? (await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: groupWid, displayName: chat, enrollmentStatus: 'ENROLLED' } })).id;
      await db.scopeGroup.create({ data: { scopeId: scope.id, groupId: group } });
      return { a: { botIdentityId: bot.id, scopeId: scope.id, groupWid }, group };
    }
    return { store, fresh, group, bot: bot.id, runtimeBindingId: id };
  }
  async function record(store: AssistantPersonalityStore, a: PersonalityAddress, n: number, answer: string, body: string, actor = 'm' + n % 2) {
    const room = (await store.room(a))!;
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
  async function answer(store: AssistantPersonalityStore, a: PersonalityAddress, text: string) {
    return (await personalizeReply({ store, ...a, model, config, question: 'Where do we stand?', result: { kind: 'final', text, history: [] } })).text;
  }

  it('manages only the selected bot and enrolled group through the console, with stale-edit protection and confirmed erasure', async () => {
    const first = await identity(), second = await identity();
    const { a } = await first.group('chosen');
    const other = await first.group('neighbor');
    await db.scopeGroup.create({ data: { scopeId: a.scopeId, groupId: other.group } });
    const service = new AssistantPersonalityService(db);
    const ctx = { runtimeBindingId: first.runtimeBindingId, scopeId: a.scopeId };
    const actor = randomUUID();
    const state = await service.state(ctx);
    expect(state.groups.map(g => [g.label, g.mode])).toEqual([['chosen', 'OFF'], ['neighbor', 'OFF']]);
    const [group, neighbor] = state.groups;
    const target = { botIdentityId: first.bot, linkId: group!.linkId, expected: null };
    await expect(service.state({ ...ctx, runtimeBindingId: second.runtimeBindingId })).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.update(ctx, { ...target, mode: 'LOCAL', botIdentityId: second.bot }, actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.update({ ...ctx, scopeId: other.a.scopeId }, { ...target, mode: 'LOCAL' }, actor)).rejects.toMatchObject({ statusCode: 404 });
    const review = await service.update(ctx, { ...target, mode: 'REVIEW' }, actor);
    expect((await first.store.room(a))?.mode).toBe('REVIEW');
    await expect(service.update(ctx, { ...target, mode: 'SHARED' }, actor)).rejects.toMatchObject({ statusCode: 409 });
    await record(first.store, a, 1, 'The hall is free.', 'Give a concrete example.');
    expect((await service.state(ctx)).groups[0]?.practices).toEqual([expect.objectContaining({ established: false, people: 1, days: 1 })]);
    await record(first.store, a, 2, 'The hall is free.', 'Give a concrete example.');
    await first.store.configure(a, 'LOCAL');
    await expect(service.update(ctx, { ...target, expected: review.expected, mode: 'FORGET', confirm: true }, actor)).rejects.toMatchObject({ statusCode: 409 });
    const local = (await service.state(ctx)).groups[0]!;
    expect(local.practices).toEqual([expect.objectContaining({ established: true, people: 2, days: 2 })]);
    const shared = await service.update(ctx, { ...target, expected: local.expected, mode: 'SHARED' }, actor);
    const paused = await service.update(ctx, { ...target, expected: shared.expected, mode: 'PAUSED' }, actor);
    expect(paused.practices).toEqual(local.practices);
    const forget = { ...target, expected: paused.expected, mode: 'FORGET' };
    await expect(service.update(ctx, forget, actor)).rejects.toThrow();
    expect((await service.update(ctx, { ...forget, confirm: true }, actor)).mode).toBe('OFF');
    expect(await first.store.room(a)).toBeUndefined();
    expect(await db.assistantPracticeEvidence.count({ where: { roomId: paused.expected!.id } })).toBe(0);
    expect((await service.state(ctx)).groups[1]).toEqual(neighbor);
    const log = await db.auditLog.findMany({ where: { scopeId: ctx.scopeId, action: 'operator_console.assistant.personality' } });
    expect(log).toHaveLength(4);
    expect(log.every(row => (row.metadataJson as {topomareUserId: string}).topomareUserId === actor)).toBe(true);
    await db.groupRegistry.update({ where: { id: group!.groupId }, data: { enrollmentStatus: 'LEFT' } });
    await expect(service.update(ctx, { ...target, mode: 'LOCAL' }, actor)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('replaces and retracts a reaction once, and ignores another bot and a revoked job', async () => {
    const identityA = await identity(), identityB = await identity();
    const { store } = identityA;
    const { a } = await identityA.group('reaction-test');
    await store.configure(a, 'LOCAL');
    const room = (await store.room(a))!;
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
    expect((await store.room(a))!.summary[0]?.score).toBe(-1);
    await reflect(jobs[2]);
    expect((await store.room(a))!.summary).toEqual([]);
    await store.observe(a, 'member', incoming('new', '👍', 4000), enqueue);
    await store.configure(a, 'PAUSED');
    await store.configure(a, 'LOCAL');
    await store.reflect(a, jobs[3], async () => { throw new Error('stale generation'); });
    expect((await store.room(a))!.summary).toEqual([]);
  });

  it('develops distinct habits, persists across fresh stores and withdraws local evidence', async () => {
    const first = await identity(), second = await identity();
    const origin = await first.group('walk'), other = await second.group('workshop');
    const common = await first.group('new-room'), common2 = await second.group('new-room');
    const overlay = await first.group('walk', origin.group);
    for (const [store, a] of [[first.store, origin.a], [second.store, other.a]] as const) {
      expect(await store.room(a)).toBeUndefined();
      await store.configure(a, 'REVIEW');
    }
    const neutral = 'For example, book the hall.\n\nThe open decision is capacity.';
    for (const day of [0,1,4,9]) {
      await record(first.store, origin.a, day, 'Here is the plan.', 'What is still open?');
      await record(second.store, other.a, day, 'Here is the plan.', 'Give us a concrete example.');
    }
    expect(await answer(first.store, origin.a, neutral)).toBe(neutral);
    await first.store.configure(origin.a, 'SHARED');
    await second.store.configure(other.a, 'SHARED');
    for (const [store, a] of [[first.store, common.a], [second.store, common2.a], [first.store, overlay.a]] as const) await store.configure(a, 'LOCAL');
    expect(await answer(first.fresh(), common.a, neutral)).toMatch(/^The open decision/);
    expect(await answer(second.fresh(), common2.a, neutral)).toBe(neutral);
    expect(await answer(second.store, common.a, neutral)).toBe(neutral);
    for (const day of [12,13]) await record(first.store, origin.a, day, 'The regular walk starts soon.', 'We call "regular walk" "Dawn Loop".');
    expect(await answer(first.fresh(), origin.a, 'The regular walk starts soon.')).toContain('Dawn Loop');
    expect(await answer(first.fresh(), common.a, 'The regular walk starts soon.')).toContain('regular walk');
    const last = await record(first.store, origin.a, 14, neutral, 'Exactly!');
    const foreignJobs: unknown[] = [];
    await first.store.sent(overlay.a, (await first.store.room(overlay.a))!, 'reply14', neutral);
    await first.store.observe(overlay.a, 'm0', last.message, async job => { foreignJobs.push(job); });
    expect(foreignJobs).toEqual([]);
    await first.store.configure(origin.a, 'PAUSED');
    expect(await answer(first.fresh(), common.a, neutral)).toBe(neutral);
    await first.store.configure(origin.a, 'FORGET');
    await first.store.configure(origin.a, 'LOCAL');
    await first.store.reflect(origin.a, last.jobs[0], async () => { throw new Error('withdrawn work was replayed'); });
    expect((await first.store.room(origin.a))?.summary).toEqual([]);
  });
});
