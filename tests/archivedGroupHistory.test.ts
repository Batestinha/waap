import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveService, type ChatArchiveMediaSummary, type ChatArchiveSearchResult } from '../src/platform/chatArchive';
import { archivedGroupHistoryReader, countArchivedGroupHistory } from '../src/platform/chatArchive/archivedGroupHistory';

const group = '120363000000000001@g.us';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 17, minute));
const row = (stanza: string, minute: number, extra: Partial<ChatArchiveSearchResult> = {}): ChatArchiveSearchResult => ({
  searchDocumentId: `doc-${stanza}`, waMessageId: `msg-${stanza}`, waMsgId: `false_${group}_${stanza}_111@lid`, chatId: group,
  authorWid: '111:4@lid', fromMe: false, timestamp: at(minute), messageType: 'chat', archiveDisposition: 'user_content',
  bodyText: `text ${stanza}`, mentions: [], reactions: [], hasMedia: false, ...extra
});

describe('Chat archive candidates for a native history share', () => {
  type Flags = { archiveViewOnce?: boolean | null; archiveDisappearing?: boolean | null };
  function service(rows: ChatArchiveSearchResult[], controls: unknown[], edited: string[] = [], flags: Record<string, Flags> = {}) {
    const findMany = vi.fn(async (args: { select: Record<string, unknown> }) => 'reply' in args.select ? controls
      : rows.map((message) => ({ id: message.waMessageId, archiveViewOnce: null, archiveDisappearing: null, ...flags[message.waMessageId],
        objectStateEvents: edited.includes(message.waMessageId) ? [{ id: 'edit' }] : [] })));
    const archive = new ChatArchiveService({ waMessage: { findMany } } as never, 'account', { runtimeBindingId: 'runtime' });
    const listMessages = vi.spyOn(archive, 'listMessages').mockResolvedValue(rows);
    return { archive, listMessages, findMany };
  }

  it('leaves out deleted, edited and hidden messages and those before a disappearing-messages change', async () => {
    const rows = [
      row('NEWEST', 50), row('DELETED', 45), row('EDITED', 40), row('HIDDEN', 35, { archiveDisposition: 'semantic_system' }),
      row('KEPT', 30), row('BEFORECHANGE', 10)
    ];
    const controls = [
      // A deletion names its target with the sender as WhatsApp addressed it, which can differ from the archived row.
      { messageType: 'message_deleted', timestamp: at(58), reply: { targetWaMsgId: `false_${group}_DELETED_222@c.us` } },
      { messageType: 'disappearing_messages', timestamp: at(20), reply: null }
    ];
    const { archive, listMessages, findMany } = service(rows, controls, ['msg-EDITED']);
    const since = at(0), until = at(55);
    const candidates = await archive.groupHistoryShareCandidates({ chatId: group, since, until, limit: 25 });
    expect(candidates.map((candidate) => candidate.message.waMessageId)).toEqual(['msg-NEWEST', 'msg-KEPT']);
    expect(candidates.every((candidate) => candidate.viewOnce === null)).toBe(true);
    expect(listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: group, since, until, order: 'desc', limit: 50, excludeHidden: true }));
    // Deletions and mode changes after the join still count: the control query has no upper bound.
    expect(findMany.mock.calls[0]![0]).toMatchObject({ where: { runtimeBindingId: 'runtime', chatId: group, timestamp: { gte: since } } });
    expect(findMany.mock.calls[0]![0]).not.toHaveProperty('where.timestamp.lt');
  });

  it('leaves out messages recorded as view-once or disappearing and reports the view-once record', async () => {
    const rows = [row('ONCE', 50), row('GONE', 45), row('PHOTO', 40), row('OLD', 35)];
    const { archive } = service(rows, [], [], {
      'msg-ONCE': { archiveViewOnce: true }, 'msg-GONE': { archiveViewOnce: false, archiveDisappearing: true }, 'msg-PHOTO': { archiveViewOnce: false }
    });
    const candidates = await archive.groupHistoryShareCandidates({ chatId: group, since: at(0), until: at(55), limit: 25 });
    expect(candidates.map((candidate) => [candidate.message.waMessageId, candidate.viewOnce])).toEqual([['msg-PHOTO', false], ['msg-OLD', null]]);
  });

  it('returns at most the requested number, capped at one more than WhatsApp shares', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => row(`M${index}`, 50 - index));
    const { archive, listMessages } = service(rows, []);
    expect(await archive.groupHistoryShareCandidates({ chatId: group, since: at(0), until: at(55), limit: 4 })).toHaveLength(4);
    // A count asks for 101 to tell whether more qualify than a share holds.
    await archive.groupHistoryShareCandidates({ chatId: group, since: at(0), until: at(55), limit: 500 });
    expect(listMessages).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 202 }));
  });

  it('lets the share refuse a candidate before the limit, so what it refuses takes no place', async () => {
    const rows = [row('POLL', 50, { messageType: 'poll_creation' }), row('A', 49), row('B', 48), row('C', 47)];
    const { archive } = service(rows, []);
    const accept = vi.fn((candidate: { message: ChatArchiveSearchResult }) => candidate.message.messageType === 'chat');
    const candidates = await archive.groupHistoryShareCandidates({ chatId: group, since: at(0), until: at(55), limit: 2, accept });
    expect(candidates.map((candidate) => candidate.message.waMessageId)).toEqual(['msg-A', 'msg-B']);
    expect(accept).toHaveBeenCalledWith({ message: rows[0], viewOnce: null });
  });

  it('reads nothing more when the window is empty', async () => {
    const { archive, findMany } = service([], []);
    expect(await archive.groupHistoryShareCandidates({ chatId: group, since: at(0), until: at(55), limit: 25 })).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('Archived group history reader', () => {
  const media = (id: string, mimeType: string, extra: Partial<ChatArchiveMediaSummary> = {}): ChatArchiveMediaSummary => ({
    id, mimeType, filename: null, sizeBytes: 10, retentionClass: 'INDEFINITE', storedAt: at(0), hasBinary: true, ...extra
  });

  it('offers plain text and retained files, never structured content or unrecorded view-once-capable media', async () => {
    const candidates = [
      row('TEXT', 50),
      row('STICKER', 49, { messageType: 'sticker', hasMedia: true, bodyText: '', media: [media('m-sticker', 'image/webp')] }),
      row('DOC', 48, { messageType: 'document', hasMedia: true, bodyText: 'caption', media: [media('m-doc', 'application/pdf', { filename: 'a.pdf' })] }),
      row('AUDIO', 47, { messageType: 'audio', hasMedia: true, bodyText: '', media: [media('m-audio', 'audio/mpeg')] }),
      row('PHOTO', 46, { messageType: 'image', hasMedia: true, media: [media('m-photo', 'image/jpeg')] }),
      row('VOICE', 45, { messageType: 'ptt', hasMedia: true, media: [media('m-voice', 'audio/ogg')] }),
      row('POLL', 44, { messageType: 'poll_creation', payload: { kind: 'poll' } as never }),
      row('NOFILE', 43, { messageType: 'sticker', hasMedia: true, media: [media('m-none', 'image/webp', { hasBinary: false })] }),
      row('BLANK', 42, { bodyText: '  ' }),
      row('MINE', 41, { fromMe: true, waMsgId: `true_${group}_MINE_999@lid`, authorWid: null })
    ].map((message) => ({ message, viewOnce: null }));
    const known = [{ message: row('KNOWNPHOTO', 40, { messageType: 'image', hasMedia: true, bodyText: 'sunset', media: [media('m-known', 'image/jpeg')] }), viewOnce: false }];
    const getMediaDownload = vi.fn(async (id: string) => id === 'm-sticker' ? { buffer: Buffer.from('webp'), chatId: group, media: {} as never } : null);
    const groupHistoryShareCandidates = vi.fn(async () => [...candidates, ...known]);
    const now = at(59);
    const read = archivedGroupHistoryReader({ groupHistoryShareCandidates, getMediaDownload } as never, () => now);
    const window = { since: at(0), until: at(55), limit: 100 };
    const messages = await read(group, window);
    expect(groupHistoryShareCandidates).toHaveBeenCalledWith({ chatId: group, ...window, now, accept: expect.any(Function) });
    expect(messages.map((message) => [message.id.split('_')[2], message.media?.kind ?? 'text'])).toEqual([
      ['TEXT', 'text'], ['STICKER', 'sticker'], ['DOC', 'document'], ['AUDIO', 'audio'], ['MINE', 'text'], ['KNOWNPHOTO', 'image']
    ]);
    expect(messages[0]).toEqual({ id: `false_${group}_TEXT_111@lid`, authorWid: '111:4@lid', fromMe: false, timestamp: at(50), text: 'text TEXT' });
    expect(messages[2]!.media).toMatchObject({ mimeType: 'application/pdf', filename: 'a.pdf', sizeBytes: 10 });
    expect(messages[4]).not.toHaveProperty('authorWid');
    expect(await messages[1]!.media!.read()).toEqual(Buffer.from('webp'));
    expect(await messages[3]!.media!.read()).toBeNull();
    expect(getMediaDownload).toHaveBeenCalledWith('m-sticker', now);
    expect(await read(group, { ...window, limit: 2 })).toHaveLength(2);
  });
});

describe('Count of what a native history share could carry', () => {
  const media = (id: string, mimeType: string): ChatArchiveMediaSummary => ({
    id, mimeType, filename: null, sizeBytes: 10, retentionClass: 'INDEFINITE', storedAt: at(0), hasBinary: true
  });

  it('reads the share\'s own window and rules, and never a file', async () => {
    const candidates = [
      { message: row('TEXT', 50), viewOnce: null },
      { message: row('STICKER', 49, { messageType: 'sticker', hasMedia: true, bodyText: '', media: [media('m-sticker', 'image/webp')] }), viewOnce: null },
      { message: row('PHOTO', 48, { messageType: 'image', hasMedia: true, media: [media('m-photo', 'image/jpeg')] }), viewOnce: false },
      { message: row('UNKNOWNPHOTO', 47, { messageType: 'image', hasMedia: true, media: [media('m-unknown', 'image/jpeg')] }), viewOnce: null },
      { message: row('POLL', 46, { messageType: 'poll_creation', payload: { kind: 'poll' } as never }), viewOnce: null }
    ];
    const groupHistoryShareCandidates = vi.fn(async (input: { accept?: (candidate: typeof candidates[number]) => boolean }) =>
      candidates.filter((candidate) => input.accept?.(candidate) ?? true));
    const until = new Date('2026-12-08T12:33:30Z'), now = new Date('2026-12-08T12:33:31Z');
    const counted = await countArchivedGroupHistory({ groupHistoryShareCandidates } as never, group, until, now);
    expect(counted).toEqual({ messageCount: 3, limit: 100, overLimit: false, since: new Date('2026-11-24T12:33:30Z'), until });
    expect(groupHistoryShareCandidates).toHaveBeenCalledWith({ chatId: group, since: new Date('2026-11-24T12:33:30Z'), until,
      limit: 101, now, accept: expect.any(Function) });
  });

  it('gives the same number the share\'s archive read returns', async () => {
    const candidates = Array.from({ length: 7 }, (_, index) => ({ message: row(`M${index}`, 50 - index,
      index % 3 ? {} : { messageType: 'location' }), viewOnce: null }));
    const groupHistoryShareCandidates = async (input: { accept?: (candidate: typeof candidates[number]) => boolean }) =>
      candidates.filter((candidate) => input.accept?.(candidate) ?? true);
    const archive = { groupHistoryShareCandidates, getMediaDownload: vi.fn() } as never;
    const read = await archivedGroupHistoryReader(archive, () => at(59))(group, { since: at(0), until: at(55), limit: 100 });
    expect((await countArchivedGroupHistory(archive, group, at(55), at(59))).messageCount).toBe(read.length);
    expect(read).toHaveLength(4);
  });

  it('says when more messages qualify than one share carries', async () => {
    const groupHistoryShareCandidates = vi.fn(async () => Array.from({ length: 101 }, (_, index) => ({ message: row(`M${index}`, 0), viewOnce: null })));
    expect(await countArchivedGroupHistory({ groupHistoryShareCandidates } as never, group, at(55)))
      .toMatchObject({ messageCount: 100, limit: 100, overLimit: true });
  });
});
