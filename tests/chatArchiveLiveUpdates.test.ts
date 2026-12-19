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

type TimeRange = { gte: Date; lte: Date };

function fixture(...rows: ReturnType<typeof row>[]) {
  const findMany = vi.fn(async ({ where }: {
    where: { AND: [unknown, { timestamp: TimeRange; firstArchivedAt?: TimeRange }] };
  }) => {
    const [, { timestamp, firstArchivedAt }] = where.AND;
    return rows.filter(row => row.timestamp >= timestamp.gte && row.timestamp <= timestamp.lte
      && (!firstArchivedAt || (row.firstArchivedAt >= firstArchivedAt.gte && row.firstArchivedAt <= firstArchivedAt.lte)));
  });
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
        timestamp: { gte: new Date('2026-12-19T09:58:01Z'), lte: newer }
      }]) })
    }));
  });

  it('renders messages archived after an outage in the live window', () => {
    const archivedAt = new Date('2026-12-19T10:50:00Z');
    const head = row('head', sent, 'chat');
    const first = row('first-missed', newer, 'chat', archivedAt);
    const last = row('last-missed', new Date('2026-12-19T10:40:00Z'), 'chat', archivedAt);
    const imported = row('old-import', new Date('2026-12-19T09:57:00Z'), 'chat', archivedAt);

    expect(fixture(head, first, last, imported).bubbles().map(bubble => bubble.id))
      .toEqual([head.id, first.id, last.id]);
  });

  it('changes the poll key for late rows at and behind the head and keeps it stable on idle polls', async () => {
    const archivedAt = new Date('2026-12-19T10:50:00Z');
    const head = row('head', sent, 'chat');
    const lateHead = row('late-head', new Date('2026-12-19T10:40:00Z'), 'chat', archivedAt);
    const behind = row('late-behind', new Date('2026-12-19T10:39:59Z'), 'chat', archivedAt);
    const before = await fixture(head).poll();
    const advanced = await fixture(lateHead, head).poll();
    expect(advanced?.key).not.toBe(before?.key);

    const live = fixture(lateHead, head, behind);
    const changed = await live.poll();
    expect(changed?.at).toBe(advanced?.at);
    expect(changed?.key).not.toBe(advanced?.key);
    expect(await live.poll()).toEqual(changed);

    vi.setSystemTime(new Date('2026-12-19T11:50:00Z'));
    try {
      expect(await live.poll()).toEqual(changed);
    } finally {
      vi.useRealTimers();
    }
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
