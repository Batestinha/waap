import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
    // Use the real migration runner: splitting SQL statements here would hide
    // concurrent-index failures caused by a multi-statement migration file.
    const directory = mkdtempSync(join(tmpdir(), 'wabp-conversation-migration-'));
    try {
      const migrations = join(directory, 'migrations');
      mkdirSync(join(migrations, '00000000000000_test_baseline'), { recursive: true });
      writeFileSync(join(directory, 'schema.prisma'), 'datasource db {\n provider = "postgresql"\n url = env("DATABASE_URL")\n}\n');
      writeFileSync(join(migrations, 'migration_lock.toml'), 'provider = "postgresql"\n');
      writeFileSync(join(migrations, '00000000000000_test_baseline', 'migration.sql'),
        'CREATE TYPE "ChatContext" AS ENUM (\'PRIVATE\', \'GROUP\');\nCREATE TABLE "FlowSession" ("id" TEXT PRIMARY KEY);\nCREATE TABLE "FlowPrompt" ("id" TEXT PRIMARY KEY);\n');
      for (const name of ['20261116143000_command_conversation_policy', '20261116143001_command_conversation_owner_index', '20261116143002_command_conversation_created_index']) {
        mkdirSync(join(migrations, name));
        copyFileSync(join('prisma/migrations', name, 'migration.sql'), join(migrations, name, 'migration.sql'));
      }
      execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--schema', join(directory, 'schema.prisma')], {
        env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe', timeout: 30_000
      });
    } finally { rmSync(directory, { recursive: true, force: true }); }
    first = new CommandConversationService(db); second = new CommandConversationService(db);
  }, 45_000);
  afterAll(async () => {
    await db?.$disconnect();
    if (admin) { await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await admin.$disconnect(); }
  });

  it('reserves only two group questions under competing workers and preserves decisions after restart', async () => {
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
