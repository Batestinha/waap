import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CommandConversationService } from '../src/adminBot/router/commandConversation';
import type { CommandConversationContext } from '../packages/plugin-sdk/src/command-interaction';
import type { TransportAdapter } from '../src/platform/transport/transportTypes';

const databaseUrl = process.env.WABP_CONVERSATION_POSTGRES_TEST_DATABASE_URL?.trim();
const integration = databaseUrl ? describe : describe.skip;

integration('command conversation PostgreSQL concurrency and recovery', () => {
  const schema = `conversation_test_${randomUUID().replaceAll('-', '')}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let first: CommandConversationService;
  let second: CommandConversationService;
  const context: CommandConversationContext = { id: 'request', runtimeBindingId: 'runtime', actorIdentityId: 'alice',
    originChatId: 'group@g.us', originContext: 'group', originMessageId: 'invocation', requesterChatId: 'alice@lid',
    policy: { kind: 'brief', conversationAudience: 'requester', resultAudience: 'invoking_chat' } };

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: databaseUrl! });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl!); url.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: url.toString() });
    await db.$executeRawUnsafe(`CREATE TYPE "ChatContext" AS ENUM ('PRIVATE', 'GROUP')`);
    await db.$executeRawUnsafe('CREATE TABLE "FlowSession" ("id" TEXT PRIMARY KEY)');
    await db.$executeRawUnsafe('CREATE TABLE "FlowPrompt" ("id" TEXT PRIMARY KEY)');
    const migration = readFileSync('prisma/migrations/20261116143000_command_conversation_policy/migration.sql', 'utf8');
    for (const sql of migration.split(';').map(part => part.trim()).filter(Boolean)) await db.$executeRawUnsafe(sql);
    first = new CommandConversationService(db); second = new CommandConversationService(db);
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (admin) { await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`); await admin.$disconnect(); }
  });

  it('reserves only two group questions under competing workers and preserves decisions after restart', async () => {
    await first.ensure(context);
    const keys = Array.from({ length: 8 }, (_, index) => `question-${index}`);
    const destinations = await Promise.all(keys.map((key, index) => (index % 2 ? first : second).question(context, key)));
    expect(destinations.filter(chat => chat === context.originChatId)).toHaveLength(2);
    expect(destinations.filter(chat => chat === context.requesterChatId)).toHaveLength(6);
    const restarted = new CommandConversationService(db);
    expect(await Promise.all(keys.map(key => restarted.question(context, key)))).toEqual(destinations);
    expect(await restarted.question(context, 'next')).toBe(context.requesterChatId);
    expect(await restarted.load(context.id, 'another-runtime')).toBeUndefined();
  });

  it('persists the group notice only after delivery succeeds and suppresses later repeats', async () => {
    const sendText = vi.fn().mockRejectedValueOnce(new Error('notice failed')).mockResolvedValue({ messageId: 'notice' });
    const transport = { sendText } as unknown as TransportAdapter;
    await expect(first.beforePrivateDelivery(context, context.requesterChatId, transport, () => 'Continue privately')).rejects.toThrow('notice failed');
    expect((await db.commandConversation.findUniqueOrThrow({ where: { id: context.id } })).noticeDeliveredAt).toBeNull();
    await second.beforePrivateDelivery(context, context.requesterChatId, transport, () => 'Continue privately');
    await new CommandConversationService(db).beforePrivateDelivery(context, context.requesterChatId, transport, () => 'Continue privately');
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls[0]?.[2]).toEqual(sendText.mock.calls[1]?.[2]);
    expect(sendText.mock.calls[1]?.[2]).toMatchObject({ waitForServerAck: true, requiredRemoteChatId: context.originChatId });
  });
});
