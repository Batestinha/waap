import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';
const message: NormalizedMessage = { id: 'true_111@c.us_3EB0ABC', chatId: '111@c.us', context: 'private', fromMe: true, type: 'chat', body: '87654321', timestamp: new Date(), senderWid: 'bot@c.us', authorWid: 'bot@c.us', hasMedia: false, links: [], mentions: [] };
describe('sensitive OTP archive barrier', () => {
  it('suppresses a provider echo and its replay before any archive write', async () => {
    const transaction = vi.fn(async () => { throw new Error('unexpected archive write'); });
    const db = { sensitiveMessageSuppression: { findUnique: vi.fn(async () => ({ id: 'suppressed' })) }, $transaction: transaction };
    const service = new ChatArchiveService(db as never, 'account', { runtimeBindingId: 'runtime' });
    await expect(service.archiveMessage(message)).resolves.toMatchObject({ archived: false, reason: 'redacted-message' });
    await expect(service.archiveMessageIfEligible(message)).resolves.toMatchObject({ archived: false, reason: 'redacted-message' });
    expect(transaction).not.toHaveBeenCalled();
  });
  it('fails closed when the sensitive provenance store cannot be checked', async () => {
    const transaction = vi.fn(async () => { throw new Error('unexpected archive write'); });
    const db = { sensitiveMessageSuppression: { findUnique: vi.fn(async () => { throw new Error('provenance unavailable'); }) }, $transaction: transaction };
    const service = new ChatArchiveService(db as never, 'account');
    await expect(service.archiveMessage(message)).rejects.toThrow('provenance unavailable');
    expect(transaction).not.toHaveBeenCalled();
  });
});
