import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { readComposerDraft, readComposerDraftMarks, writeComposerDraft } from '../src/platform/operatorConsole/operatorComposerDrafts';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { OutboxService } from '../src/platform/outbox/outboxService';

const databaseUrl = process.env.WABP_COMPOSER_DRAFT_TEST_DATABASE_URL;

it.skipIf(!databaseUrl)('stores, lists, and clears operator drafts with atomic edit-time ordering', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl!, log: [{ emit: 'event', level: 'query' }] });
  let markQueries = 0;
  db.$on('query', ({ query }) => { if (query.includes('SELECT b.id AS "runtimeBindingId", d."chatId"')) markQueries++; });
  const testId = randomUUID();
  const operatorId = 'local:' + testId;
  const otherOperator = operatorId + '-other';
  const chatId = 'group@g.us';
  const bindingId = testId + '-binding';
  const target = { runtimeBindingId: bindingId, chatId };
  const key = { operatorId, whatsAppAccountId: testId, chatId };
  const editedAt = Date.now() - 10_000;
  const draft = { text: 'Meet @123 at the trailhead', mentions: ['123@lid'], mentionAll: true,
    mentionTokens: [{ offset: 5, label: 'Rita', value: '123@lid' }],
    reply: { messageId: 'message', sourceChatId: chatId, author: 'Rita', text: 'Where shall we meet?' } };
  const service = Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
  const audit = vi.fn();
  Object.assign(service, { db, executeRuntimeBridgeActionForBinding: vi.fn(async () => ({ allowed: true })),
    configForRuntime: () => ({ RUNTIME_BINDING_ID: bindingId }), auditOperatorConsoleSystemAction: audit });
  const enqueue = vi.spyOn(OutboxService.prototype, 'enqueue').mockResolvedValue('queued');

  try {
    await db.runtimeBinding.create({ data: {
      id: bindingId, account: { create: { id: testId } },
      whatsAppSession: { create: { id: testId, localAuthPath: testId } }
    } });
    await Promise.all([
      service.saveOperatorComposerDraft({ ...target, updatedAt: editedAt, draft: { ...draft, text: 'First edit' } }, operatorId),
      service.saveOperatorComposerDraft({ ...target, updatedAt: editedAt + 1, draft }, operatorId)
    ]);
    await expect(service.saveOperatorComposerDraft({ ...target, updatedAt: editedAt, draft }, operatorId))
      .resolves.toEqual({ accepted: false });
    await expect(service.operatorComposerDraft(target, operatorId)).resolves.toEqual({ stored: { updatedAt: editedAt + 1, draft } });
    await expect(service.operatorComposerDraft(target, otherOperator)).resolves.toEqual({ stored: null });
    await expect(service.operatorComposerDraft({ ...target, operatorId }, otherOperator)).rejects.toThrow();
    await expect(service.saveOperatorComposerDraft({ ...target, updatedAt: editedAt + 2, draft, operatorId }, otherOperator)).rejects.toThrow();
    await expect(readComposerDraft(db, { ...key, whatsAppAccountId: testId + '-other' })).resolves.toBeNull();

    await expect(readComposerDraftMarks(db, operatorId, [bindingId], [chatId, 'other@g.us'])).resolves.toEqual([{
      runtimeBindingId: bindingId, chatId, text: draft.text, updatedAt: new Date(editedAt + 1)
    }]);
    expect(markQueries).toBe(1);
    await expect(readComposerDraftMarks(db, otherOperator, [bindingId], [chatId])).resolves.toEqual([]);
    await expect(readComposerDraftMarks(db, operatorId, ['unknown'], [chatId])).resolves.toEqual([]);
    await expect(readComposerDraftMarks(db, operatorId, [bindingId], ['other@g.us'])).resolves.toEqual([]);

    const send = { ...target, requestId: randomUUID(), draftUpdatedAt: editedAt + 1,
      content: { kind: 'text', text: draft.text } };
    enqueue.mockRejectedValueOnce(new Error('Queue unavailable'));
    await expect(service.operatorSend(send, operatorId)).rejects.toThrow('Queue unavailable');
    await expect(readComposerDraft(db, key)).resolves.toMatchObject({ draft });
    await expect(service.operatorSend(send, operatorId)).resolves.toEqual({ outboxId: 'queued', status: 'queued' });
    await expect(readComposerDraft(db, key)).resolves.toEqual({ updatedAt: editedAt + 1, draft: null });
    await expect(readComposerDraftMarks(db, operatorId, [bindingId], [chatId])).resolves.toEqual([]);
    await expect(writeComposerDraft(db, key, { updatedAt: editedAt + 1, draft })).resolves.toBe(false);
    expect(JSON.stringify(audit.mock.calls)).not.toContain(draft.text);

    await expect(writeComposerDraft(db, key, { updatedAt: editedAt + 2, draft })).resolves.toBe(true);
    await service.operatorSend(send, operatorId);
    await expect(readComposerDraft(db, key)).resolves.toMatchObject({ updatedAt: editedAt + 2, draft });

    const empty = { ...draft, text: '  ', mentions: [], mentionTokens: [], mentionAll: false, reply: null };
    await expect(service.saveOperatorComposerDraft({ ...target, updatedAt: editedAt + 3, draft: empty }, operatorId))
      .resolves.toEqual({ accepted: true });
    await expect(readComposerDraft(db, key)).resolves.toMatchObject({ draft: null });
    await expect(writeComposerDraft(db, key, { updatedAt: editedAt + 4, draft: { ...draft, text: '🌍\u0000\uD800' } }))
      .resolves.toBe(true);
    await expect(readComposerDraft(db, key)).resolves.toMatchObject({ draft: { text: '🌍\ufffd\ufffd' } });
    const expires = new Date(Date.now() - 31 * 86400_000);
    await db.operatorComposerDraft.updateMany({ where: key, data: { updatedAt: expires, contentJson: draft } });
    await expect(readComposerDraft(db, key)).resolves.toBeNull();
    await expect(readComposerDraftMarks(db, operatorId, [bindingId], [chatId])).resolves.toEqual([]);
  } finally {
    enqueue.mockRestore();
    try {
      await db.operatorComposerDraft.deleteMany({ where: { operatorId: { in: [operatorId, otherOperator] } } });
      await db.runtimeBinding.deleteMany({ where: { id: bindingId } });
      await db.whatsAppSession.deleteMany({ where: { id: testId } });
      await db.whatsAppAccount.deleteMany({ where: { id: testId } });
    } finally { await db.$disconnect(); }
  }
});
