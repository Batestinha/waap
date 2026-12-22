import { randomInt, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveSendQuoteResolver } from '../src/platform/chatArchive/archiveSendQuote';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;

database('archive send quote resolver with PostgreSQL', () => {
  const bindingId = `test-${randomUUID()}`;
  const otherBindingId = `${bindingId}-other`;
  const number = randomInt(1e12, 1e13);
  const phone = `${number}0@s.whatsapp.net`;
  const lid = `${number}1@lid`;
  const group = `${number}2@g.us`;
  const ambiguousPhone = `${number}3@s.whatsapp.net`;
  const ambiguousPhoneAlias = `${number}3@c.us`;
  const ambiguousLid = `${number}4@lid`;
  const bot = `${number}5@lid`;
  const timestamp = new Date('2020-01-01T00:00:00Z');
  const body = 'Archived quote';
  let db: PrismaClient;
  let resolve: ReturnType<typeof archiveSendQuoteResolver>;

  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url! });
    resolve = archiveSendQuoteResolver(db, bindingId);
    for (const id of [bindingId, otherBindingId]) {
      await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}` } } } });
      await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    }
    await db.waIdentity.create({ data: { wid: phone, aliases: { create: { wid: lid } } } });
    await db.waIdentity.create({ data: { wid: ambiguousPhoneAlias, aliases: { create: { wid: ambiguousLid } } } });
    await db.waIdentity.create({ data: { wid: ambiguousPhone } });
    await db.waChat.createMany({ data: [
      { runtimeBindingId: bindingId, chatId: lid, context: 'PRIVATE' },
      { runtimeBindingId: bindingId, chatId: group, context: 'GROUP' },
      { runtimeBindingId: bindingId, chatId: ambiguousLid, context: 'PRIVATE' },
      { runtimeBindingId: otherBindingId, chatId: lid, context: 'PRIVATE' }
    ] });
  });

  afterAll(async () => {
    try {
      await db.waMessage.deleteMany({ where: { runtimeBindingId: { in: [bindingId, otherBindingId] } } });
      await db.whatsAppAccount.deleteMany({ where: { id: { in: [bindingId, otherBindingId] } } });
      await db.waIdentity.deleteMany({ where: { wid: { in: [phone, ambiguousPhoneAlias, ambiguousPhone] } } });
    } finally {
      await db.$disconnect();
    }
  });

  async function archive(chatId: string, waMsgId: string, options: { fromMe?: boolean; otherBinding?: boolean; expiresAt?: Date } = {}) {
    const { fromMe = false, otherBinding, expiresAt } = options;
    const runtimeBindingId = otherBinding ? otherBindingId : bindingId;
    const authorWid = fromMe ? bot : lid;
    const messageType = 'chat';
    await db.waMessage.create({ data: {
      runtimeBindingId, waMsgId, chatId, authorWid, fromMe, timestamp, messageType,
      searchDocument: { create: {
        runtimeBindingId, chatId, authorWid, fromMe, timestamp, messageType,
        bodyText: body, searchText: body, bodyLength: body.length, expiresAt: expiresAt ?? null
      } }
    } });
    return { quoteSnapshot: { messageId: waMsgId, chatId, authorWid, fromMe, messageType, hasMedia: false, body } };
  }

  it('finds a received private message by its LID key', async () => {
    const key = `false_${lid}_RECEIVED`;
    const expected = await archive(lid, key);
    await expect(resolve(key)).resolves.toEqual(expected);
  });

  it('finds an own private message stored under the LID when requested by phone', async () => {
    const expected = await archive(lid, `true_${lid}_OWN`, { fromMe: true });
    await expect(resolve(`true_${phone}_OWN`)).resolves.toEqual(expected);
  });

  it('finds a group message with and without the participant in the requested key', async () => {
    const key = `false_${group}_GROUP`;
    const expected = await archive(group, `${key}_${lid}`);
    await expect(resolve(`${key}_${lid}`)).resolves.toEqual(expected);
    await expect(resolve(key)).resolves.toEqual(expected);
  });

  it('does not find the matching private message in another binding', async () => {
    await archive(lid, `false_${lid}_OTHER`, { otherBinding: true });
    await expect(resolve(`false_${phone}_OTHER`)).resolves.toBeUndefined();
  });

  it('does not follow a private alias when the phone resolves to two identities', async () => {
    await archive(ambiguousLid, `false_${ambiguousLid}_AMBIGUOUS`);
    await expect(resolve(`false_${ambiguousPhone}_AMBIGUOUS`)).resolves.toBeUndefined();
  });

  it('reports an expired private message as unavailable', async () => {
    await archive(lid, `false_${lid}_EXPIRED`, { expiresAt: new Date('2020-01-02T00:00:00Z') });
    await expect(resolve(`false_${phone}_EXPIRED`)).resolves.toEqual({ quoteUnavailable: true });
  });
});
