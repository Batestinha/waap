import { describe, expect, it } from 'vitest';
import { createChatNoticeLedger, previewText, type ChatNotice } from './chatNotifications';

const notice: ChatNotice = {
  chatId: '123@g.us', aliases: [], runtimeBindingId: 'mag', messageId: 'first',
  title: 'Book club', preview: { sentAt: new Date().toISOString(), authorName: 'Ana', text: '*Olá*', type: 'chat' }
};

function tabs() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }
  };
  let tail = Promise.resolve();
  function lock<T>(run: () => T) {
    const next = tail.then(run);
    tail = next.then(() => undefined, () => undefined);
    return next;
  }
  return [
    createChatNoticeLedger(storage, 'operator-notices', lock),
    createChatNoticeLedger(storage, 'operator-notices', lock)
  ] as const;
}

describe('chat notifications', () => {
  it('claims a notification once across simultaneous tabs and mirrored accounts', async () => {
    const [first, second] = tabs();
    expect(await Promise.all([first.accept(notice, []), second.accept({ ...notice, runtimeBindingId: 'giz' }, [])]))
      .toEqual([true, false]);
    expect(first.count()).toBe(1);
    await second.view([notice.chatId]);
    expect(first.count()).toBe(0);
    expect(await first.accept(notice, [])).toBe(false);
  });

  it('suppresses a chat already in view, including its alternate address', async () => {
    const [first, second] = tabs();
    const direct = { ...notice, chatId: '123@lid', aliases: ['456@c.us'] };
    expect(await first.accept(direct, ['456@s.whatsapp.net'])).toBe(false);
    expect(await second.accept(direct, [])).toBe(false);
    expect(second.count()).toBe(0);
  });

  it('uses the same plain-text message preview as the list', () => {
    expect(previewText(notice.preview, 'pt')).toBe('Ana: Olá');
  });
});
