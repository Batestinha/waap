import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService, type ChatArchiveSearchResult } from '../src/platform/chatArchive/chatArchiveService';
import { buildChatArchiveTranscript } from '../src/platform/chatArchive/chatArchiveTranscript';

const sent = new Date('2026-12-19T10:00:00Z');
const newer = new Date('2026-12-19T10:00:01Z');
const chatId = 'photos@g.us';

function row(id: string, timestamp = sent, messageType = 'media', firstArchivedAt = timestamp) {
  return { id, timestamp, firstArchivedAt, storedAt: firstArchivedAt,
    message: { messageType, hasMedia: messageType === 'image', archiveDisposition: 'user_content' } };
}

function fixture(...rows: ReturnType<typeof row>[]) {
  const findMany = vi.fn(async () => rows);
  const archive = new ChatArchiveService({
    waMessageSearchDocument: { findMany },
    sensitiveMessageSuppression: { findMany: vi.fn(async () => []) }
  } as never, 'runtime', { runtimeBindingId: 'runtime' });
  return {
    poll: (head = rows[0]!) => archive.latestChatActivity({
      chatId, resolveChatAliases: true, message: { id: head.id, at: head.timestamp }
    }),
    bubbles(since = sent) {
      const details: ChatArchiveSearchResult[] = rows.map(({ id, timestamp, firstArchivedAt, message }) => ({
        searchDocumentId: id, waMessageId: id, waMsgId: id, chatId, timestamp, firstArchivedAt,
        messageType: message.messageType, hasMedia: message.hasMedia, fromMe: false, bodyText: '',
        reactions: [], mentions: []
      }));
      return buildChatArchiveTranscript(details, { since, liveEventTargets: true }).messages;
    },
    findMany,
    resolve(photo: ReturnType<typeof row>) {
      photo.message.messageType = 'image';
      photo.message.hasMedia = true;
      photo.storedAt = new Date('2026-12-19T10:00:02Z');
    }
  };
}

describe('chat archive live arrivals', () => {
  it('changes the acknowledged placeholder head and renders its resolved photo as an arrival', async () => {
    const photo = row('single-photo');
    const live = fixture(photo);
    const pending = await live.poll();
    expect(live.bubbles()).toEqual([]);
    live.resolve(photo);
    expect(await live.poll()).not.toEqual(pending);
    expect(live.bubbles()).toMatchObject([{ id: photo.id, liveArrival: true }]);
  });

  it('notifies for each of two photos sent in the same second and resolved in reverse order', async () => {
    const first = row('first-photo');
    const second = row('second-photo');
    const live = fixture(first, second);
    const pending = await live.poll(second);
    live.resolve(second);
    const partiallyResolved = await live.poll(second);
    expect(partiallyResolved).not.toEqual(pending);
    expect(live.bubbles().map(bubble => bubble.id)).toEqual([second.id]);
    live.resolve(first);
    expect(await live.poll(second)).not.toEqual(partiallyResolved);
    expect(live.bubbles().map(bubble => bubble.id)).toEqual([first.id, second.id]);
  });

  it('notifies and renders a photo that resolves behind a newer text head', async () => {
    const photo = row('older-photo');
    const text = row('newer-text', newer, 'chat');
    const live = fixture(photo, text);
    const pending = await live.poll(text);
    live.resolve(photo);
    expect(await live.poll(text)).not.toEqual(pending);
    expect(live.bubbles(newer)).toContainEqual(expect.objectContaining({ id: photo.id, liveArrival: true }));
    expect(live.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ AND: expect.arrayContaining([{
        timestamp: { gte: new Date('2026-12-19T09:58:01Z'), lte: newer },
        firstArchivedAt: { gte: new Date('2026-12-19T09:58:01Z'), lte: new Date('2026-12-19T10:02:01Z') }
      }]) })
    }));
  });

  it('skips an old history image even when it is archived at the head timestamp', async () => {
    const head = row('head', sent, 'image');
    const old = row('old-history', new Date('2026-12-19T08:00:00Z'), 'image', sent);
    const live = fixture(head);
    expect(await fixture(head, old).poll()).toEqual(await live.poll());
    expect(fixture(head, old).bubbles().map(bubble => bubble.id)).toEqual([head.id]);
  });

  it('returns an unchanged, bounded key on idle polls after a photo resolves', async () => {
    const photo = row('photo'.repeat(50));
    const live = fixture(photo);
    const pending = await live.poll();
    live.resolve(photo);
    const ready = await live.poll();
    expect(ready).not.toEqual(pending);
    expect(ready?.key.length).toBeLessThanOrEqual(200);
    expect(await live.poll()).toEqual(ready);
  });
});
