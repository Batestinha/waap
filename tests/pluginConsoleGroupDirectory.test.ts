import { expect, it, vi } from 'vitest';
import { PluginConsoleGroupDirectory } from '../src/platform/operatorConsole/pluginConsoleGroupDirectory';

it('lists a console-sent poll by its scoped delivery receipt and respects archived visibility', async () => {
  const date = (second: number) => new Date(Date.UTC(2026, 11, 12, 12, 0, second));
  const chatId = 'fixture@g.us';
  const runtimeBindingId = 'fixture-runtime';
  const receipt = (id: string, question: string, time: number) => ({
    providerMessageId: id,
    sentAt: date(time),
    createdAt: date(time - 1),
    payloadJson: { kind: 'operator-message', content: { kind: 'poll', question } }
  });
  const db = {
    waMessageSearchDocument: { findMany: vi.fn(async () => [{
      chatId, timestamp: date(4), bodyText: '[poll] Visible archive title',
      message: { waMsgId: 'visible', payloadJson: {} }
    }]) },
    outboxMessage: { findMany: vi.fn(async () => [
      receipt('unarchived', 'Console fixture poll', 8),
      receipt('hidden', 'Hidden archive title', 7),
      receipt('visible', 'Old delivery label', 4)
    ]) },
    waMessage: { findMany: vi.fn(async () => [{ waMsgId: 'hidden' }, { waMsgId: 'visible' }]) }
  };
  const directory = new PluginConsoleGroupDirectory(db as never, { runtimeBindingId, whatsAppAccountId: 'fixture-account' });
  await expect(directory.archivedPolls({ value: chatId, label: 'Marked fixture' })).resolves.toEqual([
    { value: 'unarchived', label: 'Console fixture poll', chatId, timestamp: date(8).toISOString() },
    { value: 'visible', label: 'Visible archive title', chatId, timestamp: date(4).toISOString() }
  ]);
  expect(db.outboxMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
    runtimeBindingId, chatId, status: 'SENT', operatorPrincipalId: { not: null }, providerMessageId: { not: null },
    payloadJson: { path: ['content', 'kind'], equals: 'poll' }
  }}));
  expect(db.waMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { runtimeBindingId, chatId, waMsgId: { in: ['unarchived', 'hidden', 'visible'] } }
  }));
});
