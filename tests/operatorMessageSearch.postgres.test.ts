import { createHash, randomInt, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { operatorMessageSearchQuery } from '../src/platform/chatArchive/operatorMessageSearch';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;

database('Chats message search with PostgreSQL', () => {
  const local = randomUUID();
  const bindings = [local, local + '-worker'];
  const outsider = local + '-outsider';
  const chat = randomInt(1e12, 1e13) + '@g.us';
  const foreignChat = '9' + chat;
  const query = 'Rota%' + local.slice(0, 8);
  const localDeletion = 'operator-archive-delete-' + createHash('sha256')
    .update(JSON.stringify([local, chat, 'removed'])).digest('hex');
  let db: PrismaClient;
  let archive: ChatArchiveService;

  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url! });
    archive = new ChatArchiveService(db, local, { runtimeBindingId: local }).forReadBindings(bindings);
    for (const id of [...bindings, outsider]) {
      await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: '/unused/' + id } } } });
      await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
      await db.waChat.create({ data: { runtimeBindingId: id, chatId: id === outsider ? foreignChat : chat, context: 'GROUP', displayName: 'Walkers' } });
    }
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db.jobRecord.deleteMany({ where: { id: localDeletion } });
      await db.sensitiveMessageSuppression.deleteMany({ where: { runtimeBindingId: { in: bindings } } });
      await db.waMessage.deleteMany({ where: { runtimeBindingId: { in: [...bindings, outsider] } } });
      await db.whatsAppAccount.deleteMany({ where: { id: { in: [...bindings, outsider] } } });
    } finally {
      await db.$disconnect();
    }
  });

  async function insert(stanza: string, offset: number, data: {
    binding?: string; target?: string; type?: string; text?: string; expired?: boolean; redacted?: boolean
  } = {}) {
    const binding = data.binding ?? local;
    const chatId = binding === outsider ? foreignChat : chat;
    const timestamp = new Date(Date.UTC(2026, 11, 18, 12, 0, offset));
    const text = data.text ?? query + ' in text';
    const messageType = data.type ?? 'chat';
    return db.waMessage.create({ data: {
      waMsgId: `${binding === local ? 'true' : 'false'}_${chatId}_${stanza}`, chatId, runtimeBindingId: binding,
      timestamp, messageType, archiveDisposition: data.type ? 'semantic_system' : 'user_content',
      ...(data.target ? { reply: { create: { targetWaMsgId: data.target } } } : {}),
      searchDocument: { create: { runtimeBindingId: binding, chatId, timestamp, messageType, bodyText: text,
        searchText: text, bodyLength: text.length, ...(data.expired ? { expiresAt: timestamp } : {}),
        ...(data.redacted ? { redactedAt: timestamp } : {}) } }
    }, select: { searchDocument: { select: { id: true } } } });
  }

  it('paginates newest-first, deduplicates copies and hides other crews, sensitive messages, quotes and deletions', async () => {
    for (let i = 0; i < 21; i++) await insert('visible' + i, i);
    await insert('visible20', 20, { binding: bindings[1]! });
    await insert('foreign', 59, { binding: outsider });
    await insert('wildcard', 58, { text: query.replace('%', '-') });
    await insert('secret', 57, { binding: bindings[1]! });
    await insert('quote', 56, { binding: bindings[1]!, target: 'secret' });
    await insert('revoked', 55);
    await insert('notice', 54, { type: 'revoked', target: `true_${chat}_revoked` });
    await insert('expired', 53, { expired: true });
    await insert('redacted', 52, { redacted: true });
    await insert('removed', 51);
    await db.sensitiveMessageSuppression.create({ data: { runtimeBindingId: bindings[1]!, providerMessageId: 'secret', purpose: 'fixture' } });
    await db.jobRecord.create({ data: { id: localDeletion, type: 'operator.archive.deleted-message.v1', status: 'COMPLETED', payloadJson: {} } });

    const input = { query, bindings, chatId: chat, viewer: local };
    const page = await archive.operatorMessageSearch(input);
    expect(page.total).toBe(21);
    expect(page.items).toHaveLength(20);
    expect(page.items[0]?.timestamp).toBe('2026-12-18T12:00:20.000Z');
    expect(page.items.every(item => item.title === 'Walkers' && item.snippet.match === query)).toBe(true);
    const cursor = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8'));
    const next = await archive.operatorMessageSearch({ ...input, cursor: { at: new Date(cursor.at), id: cursor.id, snapshot: new Date(cursor.snapshot) } });
    expect(next.items.map(item => item.timestamp)).toEqual(['2026-12-18T12:00:00.000Z']);
    expect(next.nextCursor).toBeNull();
    expect((await archive.operatorMessageSearch({ ...input, chatId: foreignChat })).items).toEqual([]);
    expect((await archive.operatorMessageSearch({ query: 'Ro', bindings })).recent).toBe(true);

    const archiveResult = await archive.getMessageDetail({ chatId: chat, searchDocumentId: page.items[0]!.id });
    expect(archiveResult).toBeTruthy();
    expect(archiveResult).not.toHaveProperty('snippet');
    expect(archiveResult).not.toHaveProperty('businessLabelIds');
  });

  it('seeks the trigram index with the search SQL and keeps the two-character window indexed', async () => {
    await db.$transaction(async tx => {
      const expectedIndex = 'WaMessageSearchDocument_searchText_trgm_idx';
      const index = await tx.$queryRaw<{ indexdef: string }[]>`
        SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ${expectedIndex}`;
      expect(index[0]?.indexdef).toContain('"searchText" gin_trgm_ops');
      await tx.$executeRaw`CREATE TEMP TABLE "WaMessageSearchDocument" (LIKE public."WaMessageSearchDocument" INCLUDING DEFAULTS) ON COMMIT DROP`;
      await tx.$executeRaw`ALTER TABLE "WaMessageSearchDocument" ADD PRIMARY KEY (id)`;
      await tx.$executeRaw`CREATE TEMP TABLE "WaMessage" (
        id text PRIMARY KEY, "waMsgId" text, "runtimeBindingId" text, "chatId" text, "messageType" text, "archiveDisposition" text
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE "WaChat" (
        "runtimeBindingId" text, "chatId" text, "displayName" text, "groupId" text,
        PRIMARY KEY ("runtimeBindingId", "chatId")
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE INDEX "WaMessageSearchDocument_searchText_trgm_idx"
        ON "WaMessageSearchDocument" USING GIN ("searchText" gin_trgm_ops)`;
      await tx.$executeRaw`CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_firstArchivedAt_idx"
        ON "WaMessageSearchDocument" ("runtimeBindingId", "firstArchivedAt")`;
      const rows = Number(process.env.WABP_CHAT_SEARCH_PLAN_ROWS ?? 600000);
      await tx.$executeRaw`
        INSERT INTO "WaMessageSearchDocument" (id, "waMessageId", "runtimeBindingId", "chatId", timestamp, "messageType",
          "bodyText", "searchText", "bodyLength", "firstArchivedAt", "storedAt")
        SELECT n::text, n::text, ${local}, 'plan-' || (n % 3000) || '@g.us', now(), 'chat',
          CASE WHEN n % 20000 = 0 THEN ${query} WHEN n % 20 = 0 THEN 'Percurso ' || md5(n::text) ELSE 'Typical message ' || md5(n::text) END,
          CASE WHEN n % 20000 = 0 THEN ${query} WHEN n % 20 = 0 THEN 'Percurso ' || md5(n::text) ELSE 'Typical message ' || md5(n::text) END, 48, now(), now()
        FROM generate_series(1, ${rows}::int) n`;
      await tx.$executeRaw`INSERT INTO "WaMessage"
        SELECT id, id, "runtimeBindingId", "chatId", 'chat', 'user_content' FROM "WaMessageSearchDocument"`;
      await tx.$executeRaw`INSERT INTO "WaChat"
        SELECT ${local}, 'plan-' || n || '@g.us', 'Walkers', NULL FROM generate_series(0, 2999) n`;
      await tx.$executeRaw`ANALYZE "WaMessageSearchDocument"`;
      await tx.$executeRaw`ANALYZE "WaMessage"`;
      await tx.$executeRaw`ANALYZE "WaChat"`;
      const search = (term: string) => operatorMessageSearchQuery({ query: term, bindings, snapshot: new Date(), excludedChats: [],
        owner: Prisma.sql`TRUE`, visible: Prisma.sql`d."redactedAt" IS NULL` });
      const explain = async (term: string) => {
        const sql = search(term);
        return JSON.stringify(await tx.$queryRaw(Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`));
      };
      expect(await explain(query)).toContain(expectedIndex);
      expect(await explain('Ro')).toContain('WaMessageSearchDocument_runtimeBindingId_firstArchivedAt_idx');
      // 30 matches, 30,000 matches and the recent window. Timings are for the log, hosts differ.
      for (const term of [query, 'Percurso', 'Ro']) {
        const started = performance.now();
        const found = await tx.$queryRaw<unknown[]>(search(term));
        console.info(`search timing: ${term} ${found.length} rows ${Math.round(performance.now() - started)} ms of ${rows}`);
      }
    }, { timeout: 120000 });
  }, 125000);
});
