import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repairPrivateMessageTargets } from '../scripts/repair-private-message-targets';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;

database('private message target repair with PostgreSQL', () => {
  const bindingId = `test-${randomUUID()}`;
  const number = randomInt(1e12, 1e13);
  const chatId = `${number}0@lid`;
  const remote = `${number}1@s.whatsapp.net`;
  const now = new Date();
  const old = new Date(now.getTime() - 31 * 86400_000);
  const wrong = (stanza: string) => `false_${remote}_${stanza}`;
  const right = (stanza: string, fromMe = true) => `${fromMe}_${chatId}_${stanza}`;
  let db: PrismaClient;

  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url! });
    await db.whatsAppAccount.create({ data: {
      id: bindingId, sessions: { create: { id: bindingId, localAuthPath: `/unused/${bindingId}` } }
    } });
    await db.runtimeBinding.create({ data: { id: bindingId, whatsAppAccountId: bindingId, whatsAppSessionId: bindingId } });
  });

  afterAll(async () => {
    try {
      await db.waMessage.deleteMany({ where: { runtimeBindingId: bindingId } });
      await db.whatsAppAccount.delete({ where: { id: bindingId } });
    } finally {
      await db.$disconnect();
    }
  });

  async function original(stanza: string, fromMe = true) {
    return db.waMessage.create({ data: { runtimeBindingId: bindingId, chatId, waMsgId: right(stanza, fromMe), timestamp: now,
      fromMe, messageType: 'chat' } });
  }

  async function deletion(stanza: string, timestamp = now) {
    return db.waMessageReply.create({ data: { targetWaMsgId: wrong(stanza), message: { create: {
      runtimeBindingId: bindingId, chatId, waMsgId: `deletion-${stanza}`, messageType: 'message_deleted', timestamp
    } } } });
  }

  async function reaction(source: string, targetWaMsgId: string) {
    const message = await db.waMessage.create({ data: {
      runtimeBindingId: bindingId, chatId, waMsgId: `reaction-${source}`, messageType: 'reaction', timestamp: now
    } });
    return db.waMessageReaction.create({ data: {
      runtimeBindingId: bindingId, sourceWaMessageId: message.id, targetWaMsgId, reactorWid: chatId, emoji: '👍', reactedAt: now
    } });
  }

  it('previews and repairs only unambiguous recent targets without rewriting separate edits', async () => {
    for (const stanza of ['deleted', 'reacted', 'edited', 'ambiguous', 'conflict', 'old', 'already-stored']) await original(stanza);
    await original('ambiguous', false);
    await original('same-direction', false);
    const reply = await deletion('deleted');
    const sameDirection = await deletion('same-direction');
    const ambiguous = await deletion('ambiguous');
    const expired = await deletion('old', old);
    const alreadyStored = await deletion('already-stored');
    await db.waMessage.create({ data: {
      runtimeBindingId: bindingId, chatId: remote, waMsgId: wrong('already-stored'), messageType: 'chat', timestamp: now
    } });
    const missedReaction = await reaction('repair', wrong('reacted'));
    const conflict = await reaction('conflict', wrong('conflict'));
    await reaction('occupied', right('conflict'));
    const separateEdit = await db.waMessage.create({ data: { runtimeBindingId: bindingId, chatId, waMsgId: wrong('edited'),
      archiveObservationKind: 'update', messageType: 'chat', timestamp: now } });
    const targets = async () => ({
      replies: (await db.waMessageReply.findMany({ where: { id: { in: [reply.id, sameDirection.id, ambiguous.id, expired.id, alreadyStored.id] } } }))
        .map(row => row.targetWaMsgId).sort(),
      reactions: (await db.waMessageReaction.findMany({ where: { id: { in: [missedReaction.id, conflict.id] } } }))
        .map(row => row.targetWaMsgId).sort()
    });

    expect(await repairPrivateMessageTargets(db, false)).toEqual({
      deletionTargets: 2, reactionTargets: 1, separateEdits: 1, ambiguousTargets: 1, reactionConflicts: 1,
      deletionsUpdated: 0, reactionsUpdated: 0
    });
    expect(await targets()).toEqual({
      replies: ['deleted', 'same-direction', 'ambiguous', 'old', 'already-stored'].map(wrong).sort(),
      reactions: [wrong('reacted'), wrong('conflict')].sort()
    });
    expect(await repairPrivateMessageTargets(db, true)).toMatchObject({ deletionsUpdated: 2, reactionsUpdated: 1 });
    expect(await targets()).toEqual({
      replies: [right('deleted'), right('same-direction', false), wrong('ambiguous'), wrong('old'), wrong('already-stored')].sort(),
      reactions: [right('reacted'), wrong('conflict')].sort()
    });
    expect(await db.waMessage.findUnique({ where: { id: separateEdit.id }, select: { waMsgId: true } }))
      .toEqual({ waMsgId: wrong('edited') });
    expect(await repairPrivateMessageTargets(db, true)).toMatchObject({ deletionsUpdated: 0, reactionsUpdated: 0 });
  });
});
