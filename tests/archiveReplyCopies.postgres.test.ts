import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient, type Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;

database('archive reply copies with PostgreSQL', () => {
  const bindingId = `test-${randomUUID()}`;
  const otherBinding = `${bindingId}-other`;
  const number = randomInt(1e12, 1e13);
  const chatId = `${number}0@lid`;
  const wrongChat = `${number}1@lid`;
  const groupId = `${number}2@g.us`;
  const now = new Date('2026-12-19T10:00:00Z');
  const earlier = new Date('2026-12-19T09:00:00Z');
  const inWindow = new Date('2026-12-19T09:30:00Z');
  let db: PrismaClient;
  let archive: ChatArchiveService;

  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url! });
    archive = new ChatArchiveService(db, bindingId, { runtimeBindingId: bindingId }).forReadBindings([bindingId, otherBinding]);
    for (const id of [bindingId, otherBinding]) {
      await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}` } } } });
      await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
      await db.waChat.createMany({ data: [
        { runtimeBindingId: id, chatId, context: 'PRIVATE' },
        { runtimeBindingId: id, chatId: wrongChat, context: 'PRIVATE' },
        { runtimeBindingId: id, chatId: groupId, context: 'GROUP' }
      ] });
    }
  });

  afterAll(async () => {
    try {
      await db.sensitiveMessageSuppression.deleteMany({ where: { runtimeBindingId: { in: [bindingId, otherBinding] } } });
      await db.waMessage.deleteMany({ where: { runtimeBindingId: { in: [bindingId, otherBinding] } } });
      await db.whatsAppAccount.deleteMany({ where: { id: { in: [bindingId, otherBinding] } } });
    } finally {
      await db.$disconnect();
    }
  });

  async function insert(input: {
    id: string; chat?: string; binding?: string; timestamp?: Date;
    type?: string; target?: string; document?: Partial<Prisma.WaMessageSearchDocumentUncheckedCreateWithoutMessageInput>;
  }) {
    const { id: waMsgId, chat = chatId, binding: runtimeBindingId = bindingId, timestamp = inWindow, type: messageType = 'chat' } = input;
    return db.waMessage.create({ data: { chatId: chat, runtimeBindingId, waMsgId, timestamp, messageType,
      ...(input.target ? { reply: { create: { targetWaMsgId: input.target } } } : {}),
      searchDocument: { create: { chatId: chat, runtimeBindingId, timestamp, messageType, bodyText: 'Visible text',
        searchText: 'Visible text', bodyLength: 12, ...input.document } }
    }, select: { searchDocument: { select: { id: true } } } });
  }

  it('uses only visible originals in the same private chat and binding', async () => {
    const ids = await Promise.all(['visible', 'redacted', 'expired', 'outside', 'wrong-chat', 'wrong-binding', 'suppressed', 'deleted']
      .map(async name => {
        const target = `false_${chatId}_${number}${name}`;
        await insert({ id: target, ...(name === 'wrong-chat' ? { chat: wrongChat } : {}),
          ...(name === 'wrong-binding' ? { binding: otherBinding } : {}),
          ...(name === 'outside' ? { timestamp: earlier } : {}),
          document: { ...(name === 'redacted' ? { redactedAt: now } : {}), ...(name === 'expired' ? { expiresAt: now } : {}) }
        });
        if (name === 'suppressed') {
          await db.sensitiveMessageSuppression.create({ data: {
            runtimeBindingId: bindingId, providerMessageId: `${number}${name}`, purpose: 'archive test'
          } });
        }
        if (name === 'deleted') await insert({ id: 'delete-event', type: 'message_deleted', target, timestamp: now });
        const row = await insert({ id: name, target });
        return [name, row.searchDocument!.id] as const;
      }));
    const details = await archive.getMessageDetails({ chatId, searchDocumentIds: ids.map(([, id]) => id), since: inWindow, now });
    expect(details).toHaveLength(ids.length - 1);
    expect(details.some(detail => detail.waMsgId === 'suppressed')).toBe(false);
    for (const detail of details) {
      expect(detail.replyTo?.bodyText).toBe(detail.waMsgId === 'visible' ? 'Visible text' : null);
    }
  });

  it('resolves a group stanza in shared history across account-relative keys', async () => {
    const stanza = 'original';
    const target = `false_${groupId}_${stanza}_${chatId}`;
    await insert({ id: `true_${groupId}_${stanza}_${chatId}`, chat: groupId, binding: otherBinding });
    const reply = await insert({ id: 'group-reply', target, chat: groupId });
    await expect(archive.getMessageDetail({ chatId: groupId, searchDocumentId: reply.searchDocument!.id, now }))
      .resolves.toMatchObject({ replyTo: { messageId: target, bodyText: 'Visible text' } });
    await db.sensitiveMessageSuppression.create({ data: {
      runtimeBindingId: otherBinding, providerMessageId: stanza, purpose: 'archive test'
    } });
    await expect(archive.getMessageDetail({ chatId: groupId, searchDocumentId: reply.searchDocument!.id, now }))
      .resolves.toMatchObject({ replyTo: { messageId: target, bodyText: null } });
  });
});
