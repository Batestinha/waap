import { describe, expect, it } from 'vitest';
import { backfillLegacySensitiveMessages, SensitiveMessageSuppressionService, sensitiveProviderMessageId, sensitiveArchiveMessageExclusion } from '../src/platform/chatArchive/sensitiveMessageSuppression';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('sensitive message suppression', () => {
  it('groups reply suppression into one relation while retaining all direct and quoted ID checks', () => {
    const ids = Array.from({ length: 60 }, (_, index) => `provider-${index}`);
    const predicate = sensitiveArchiveMessageExclusion([...ids, ids[0]!]);
    expect(predicate).toEqual({ NOT: { OR: [
      ...ids.map(id => ({ waMsgId: { contains: id } })),
      { reply: { is: { OR: ids.map(id => ({ targetWaMsgId: { contains: id } })) } } }
    ] } });
    expect(JSON.stringify(predicate).match(/"reply"/g)).toHaveLength(1);
    expect(sensitiveArchiveMessageExclusion([])).toEqual({});
  });

  it('backfills exact legacy receipt IDs and catches a previously unknown private alias on replay without filtering ordinary codes', async () => {
    const receipts = [{ purpose: 'TOPOMARE_LOGIN_OTP', challengeHmac: 'a'.repeat(64) }, { purpose: 'TOPOMARE_PASSWORD_RECOVERY_OTP', challengeHmac: 'b'.repeat(64) }];
    const rows = new Map<string, any>();
    const db = { topomareMfaWhatsappReceipt: { findMany: async () => receipts }, sensitiveMessageSuppression: {
      createMany: async ({ data }: any) => { for (const row of data) rows.set(`${row.runtimeBindingId}:${row.providerMessageId}`, row); return { count: data.length }; },
      upsert: async ({ create }: any) => { rows.set(`${create.runtimeBindingId}:${create.providerMessageId}`, create); },
      findUnique: async ({ where }: any) => rows.get(`${where.runtimeBindingId_providerMessageId.runtimeBindingId}:${where.runtimeBindingId_providerMessageId.providerMessageId}`)
    } };
    const key = `topomare-login-otp:v2:${'a'.repeat(64)}`;
    const codeId = sensitiveProviderMessageId('351900000001@c.us', key);
    const result = await backfillLegacySensitiveMessages({ db: db as never, runtimeBindingId: 'runtime', whatsAppAccountId: 'account',
      candidateChatIds: ['351900000001@c.us', 'group@g.us'], observedMessageIds: [`true_351900000001@c.us_${codeId}`] });
    expect(result).toMatchObject({ receiptCount: 2, candidateChatCount: 1, registeredProviderIds: 2, unresolvedReceiptCount: 1 });
    expect(rows.size).toBe(2);
    const service = new SensitiveMessageSuppressionService(db as never, 'runtime', 'account');
    expect(await service.sanitize({ id: codeId, chatId: '351900000001@c.us', body: '01234567' } as NormalizedMessage)).toBeNull();
    expect(await service.sanitize({ id: 'ordinary', chatId: '351900000001@c.us', body: '01234567' } as NormalizedMessage)).not.toBeNull();
    const oldAlias = '987654321@lid';
    const unknownId = sensitiveProviderMessageId(oldAlias, `${key}:explanation`);
    expect(await service.sanitize({ id: 'reply', chatId: oldAlias, replyTo: { messageId: unknownId } } as NormalizedMessage)).toBeNull();
    expect(rows.has(`runtime:${unknownId}`)).toBe(true);
    expect(JSON.stringify([...rows.values()])).not.toContain('01234567');
    const quoteOnlyId = sensitiveProviderMessageId('123456789@lid', key);
    const quoteOnly = await backfillLegacySensitiveMessages({ db: db as never, runtimeBindingId: 'runtime', whatsAppAccountId: 'account',
      candidateChatIds: ['group@g.us'], observedMessageIds: [`true_123456789@lid_${quoteOnlyId}`] });
    expect(quoteOnly).toMatchObject({ candidateChatCount: 1, registeredProviderIds: 2 });
    expect(rows.has(`runtime:${quoteOnlyId}`)).toBe(true);
  });

  it('persists only provider provenance and excludes echoes, replay, and quoted copies after restart', async () => {
    const rows = new Map<string, { id: string; runtimeBindingId: string; providerMessageId: string; purpose: string }>();
    const db = { sensitiveMessageSuppression: {
      upsert: async ({ create }: any) => rows.set(`${create.runtimeBindingId}:${create.providerMessageId}`, { id: 'row', ...create }),
      findUnique: async ({ where }: any) => rows.get(`${where.runtimeBindingId_providerMessageId.runtimeBindingId}:${where.runtimeBindingId_providerMessageId.providerMessageId}`),
      findMany: async ({ where }: any) => [...rows.values()].filter(row => row.runtimeBindingId === where.runtimeBindingId)
    } };
    const service = new SensitiveMessageSuppressionService(db as never, 'runtime');
    await service.register({ chatId: '351900000001@c.us', idempotencyKey: 'challenge-code', purpose: 'TOPOMARE_REGISTRATION_OTP' });
    const id = sensitiveProviderMessageId('351900000001@s.whatsapp.net', 'challenge-code');
    const restart = new SensitiveMessageSuppressionService(db as never, 'runtime');
    const message = { id: `true_351900000001@c.us_${id}`, body: '01234567' } as NormalizedMessage;
    expect(await restart.sanitize(message)).toBeNull();
    expect(await restart.sanitize({ ...message, id: 'reply', replyTo: { messageId: id } })).toBeNull();
    expect(await restart.sanitize({ ...message, id: 'ordinary' })).toEqual({ ...message, id: 'ordinary' });
    expect(await new SensitiveMessageSuppressionService(db as never, 'other-runtime').sanitize(message)).toBe(message);
    expect(JSON.stringify([...rows.values()])).not.toContain('01234567');
  });

  it('fails closed when provenance cannot be read', async () => {
    const service = new SensitiveMessageSuppressionService({ sensitiveMessageSuppression: { findUnique: async () => { throw new Error('DB unavailable'); } } } as never, 'runtime');
    await expect(service.sanitize({ id: 'echo' } as NormalizedMessage)).rejects.toThrow('DB unavailable');
  });
});
