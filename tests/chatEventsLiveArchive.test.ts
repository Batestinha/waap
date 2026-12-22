import { describe, expect, it, vi } from 'vitest';
import { archiveLiveMessage } from '../src/platform/chatEvents/liveArchive';
import { ChatArchiveService, type ChatArchiveEligibleWriteResult } from '../src/platform/chatArchive/chatArchiveService';
import type { NormalizedMessage, TransportAdapter } from '../src/platform/transport/transportTypes';

const message: NormalizedMessage = {
  id: 'm1', mentions: [], chatId: 'room@g.us', senderWid: '42@lid', authorWid: '42@lid', fromMe: false,
  timestamp: new Date(), context: 'group', type: 'chat', body: 'Test', links: [], hasMedia: false
};
const archived = { archived: true, waMessageId: 'row', chatId: message.chatId, unitIds: [] } as const;

describe('live message archive hints', () => {
  it('publishes the canonical chat ID only after the archive commit resolves', async () => {
    let commit!: (result: ChatArchiveEligibleWriteResult) => void;
    const pending = new Promise<ChatArchiveEligibleWriteResult>(resolve => { commit = resolve; });
    const archive = { archiveMessageIfEligible: vi.fn(() => pending) };
    const publish = vi.fn();
    const write = archiveLiveMessage(archive, message, {}, { publish });
    expect(archive.archiveMessageIfEligible).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();

    const result = { ...archived, chatId: 'canonical@g.us', unitIds: [] };
    commit(result);
    await expect(write).resolves.toBe(result);
    expect(publish).toHaveBeenCalledExactlyOnceWith('canonical@g.us', 'message');
  });

  it('refreshes older pinned rows when a pin or unpin notice is archived live', async () => {
    const archive = { archiveMessageIfEligible: vi.fn().mockResolvedValue(archived) };
    const publish = vi.fn();
    await archiveLiveMessage(archive, { ...message, type: 'pin_in_chat', body: 'Unpinned a message' }, {}, { publish });
    expect(publish.mock.calls).toEqual([[message.chatId, 'message'], [message.chatId, 'message-state']]);
  });

  it('ignores ineligible writes, rejected writes and provider history sync', async () => {
    const archive = {
      archiveMessageIfEligible: vi.fn<ChatArchiveService['archiveMessageIfEligible']>()
        .mockResolvedValueOnce({ archived: false, chatId: message.chatId, reason: 'redacted-message' })
        .mockRejectedValueOnce(new Error('Commit failed'))
        .mockResolvedValueOnce({ ...archived, unitIds: [] })
    };
    const publish = vi.fn();
    await expect(archiveLiveMessage(archive, message, {}, { publish })).resolves.toMatchObject({ archived: false });
    await expect(archiveLiveMessage(archive, message, {}, { publish })).rejects.toThrow('Commit failed');
    await expect(archiveLiveMessage(archive, { ...message, isHistoryMessage: true }, {}, { publish })).resolves.toMatchObject({ archived: true });
    expect(publish).not.toHaveBeenCalled();
  });

  it('leaves explicit replay silent even when it reads back a message without a history flag', async () => {
    const archive = new ChatArchiveService({} as never, 'account');
    vi.spyOn(archive, 'archiveMessageIfEligible').mockResolvedValue({ ...archived, unitIds: [] });
    const publish = vi.fn();
    await archiveLiveMessage(archive, message, {}, { publish });
    expect(publish).toHaveBeenCalledOnce();
    publish.mockClear();

    const transport = {
      prepareChatHistoryForArchive: async () => ({ chatId: message.chatId }),
      getChatMessages: async () => [message]
    } as unknown as TransportAdapter;
    await expect(archive.replayChatHistoryIfEligible(transport, message.chatId, { syncHistory: false }))
      .resolves.toMatchObject({ archived: 1 });
    expect(archive.archiveMessageIfEligible).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
  });
});
