import { afterEach, describe, expect, it, vi } from 'vitest';
import { recoverHistory, scheduleRecovery, type RecoveryJob } from '../src/platform/chatArchive/historyRecovery';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

const chatId = 'room@g.us';
const session = 'one';
const message = (n: number) => ({
  chatId, id: String(n), timestamp: new Date(n * 1000), isHistoryMessage: true, fromMe: false,
  senderWid: 'person@c.us', authorWid: 'person@c.us'
}) as NormalizedMessage;
const job = { kind: 'repair', chatId, session, from: 1000, until: 5100_000 } as const;
const discovery = { kind: 'discover', session, from: 1000, until: 3000 } as const;
const discoveryStart = { kind: 'discover', session, from: 1000 } as const;
const readyAt = 3000;
const discoveryAt = readyAt + 60_000;

function fixture(values: NormalizedMessage[]) {
  const saved = new Set<string>();
  const pending: RecoveryJob[] = [];
  let journal = values;
  const sync = vi.fn(async (_chatId: string, input: { oldestMessage: { messageId: string } }) => {
    const n = Number(input.oldestMessage.messageId);
    journal = [...journal, ...Array.from({ length: 50 }, (_, i) => message(n-i-1))].slice(-2000);
    return { historySync: { started: true } };
  });
  const report = vi.fn();
  const add = vi.fn(async (_kind: string, data: { payload: RecoveryJob }, _options: unknown) => { pending.push(data.payload); });
  const getKnownChats = vi.fn(async () => { throw new Error('A complete linked-device chat list is not available yet.'); });
  const getChatMessages = vi.fn(async () => journal);
  const getArchiveRecoveryMessages = vi.fn(async (_window: {
    from: number; until: number; cursor?: string;
  }): Promise<{ messages: Array<Pick<NormalizedMessage, 'chatId' | 'id' | 'timestamp'>>; nextCursor?: string }> => ({ messages: [] }));
  const deps = {
    binding: 'local', session,
    queue: { add },
    db: { auditLog: { create: report }, waChat: { findMany: async () => [{ chatId, lastMessageAt: new Date(500) }] } },
    transport: { getChatMessages, prepareChatHistoryForArchive: sync, getKnownChats, getArchiveRecoveryMessages },
    archive: {
      knownArchiveKeys: async () => new Set(saved),
      archiveMessageIfEligible: async (m: NormalizedMessage) => {
        if (saved.has(m.id)) throw new Error('duplicate write');
        saved.add(m.id);
        return { archived: true };
      }
    }
  };
  return {
    saved, pending, sync, report, add, getKnownChats, getChatMessages, getArchiveRecoveryMessages,
    schedule: (input: RecoveryJob) => scheduleRecovery(deps.queue as unknown as Parameters<typeof scheduleRecovery>[0], input),
    run: (input: RecoveryJob) => recoverHistory(deps as unknown as Parameters<typeof recoverHistory>[0], input)
  };
}

describe('evidence-based history recovery', () => {
  afterEach(() => vi.useRealTimers());

  it('checkpoints more than 5,000 messages across journal eviction without rewriting known copies', async () => {
    const f = fixture(Array.from({ length: 2000 }, (_, i) => message(3101 + i)));
    f.saved.add('5000');
    await f.run(job);
    expect(f.saved.size).toBe(2050);
    for (let step = 0; f.pending.length && step < 100; step++) await f.run(f.pending.shift()!);
    expect(f.saved.size).toBe(5100);
    expect(f.pending).toHaveLength(0);
    expect(f.sync).toHaveBeenCalledTimes(62);
    expect(f.sync.mock.calls[1]?.[1]).toMatchObject({ exactAnchor: true, oldestMessage: { messageId: '3051' } });
  });
  it('resumes the exact serialized cursor with an empty journal after a restart', async () => {
    const first = fixture(Array.from({ length: 2000 }, (_, i) => message(3101 + i)));
    await first.run(job);
    const checkpoint = JSON.parse(JSON.stringify(first.pending[0]));
    expect(checkpoint.before).toEqual({ messageId: '3051', fromMe: false, senderWid: 'person@c.us', at: 3051000 });
    const fresh = fixture([]);
    await fresh.run(checkpoint);
    expect(fresh.sync.mock.calls[0]?.[1]).toMatchObject({ exactAnchor: true, oldestMessage: { messageId: '3051', timestamp: new Date(3051000) } });
    expect(fresh.saved.size).toBe(50);
    expect(fresh.pending).toHaveLength(1);
  });
  it('does not contact the primary on silence, a stale session, or an already recorded target', async () => {
    const f = fixture([message(3)]);
    await f.run({ ...job, session: 'old' });
    expect(f.report).not.toHaveBeenCalled();
    await f.run(job);
    await f.run({ ...job, missingId: '3', from: 3000 });
    expect(f.saved.size).toBe(1);
    expect(f.sync).not.toHaveBeenCalled();
  });
  it('repairs only the missing recorded message after a restart with an incomplete chat list', async () => {
    const f = fixture([message(2), message(3)]);
    f.saved.add('3');
    f.getArchiveRecoveryMessages.mockResolvedValue({ messages: [
      message(2), message(3), { ...message(2), chatId: 'deleted@c.us' }
    ] });
    await f.run({ ...discovery, from: 2500 });
    expect(f.getKnownChats).not.toHaveBeenCalled();
    expect(f.getChatMessages).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
    expect(f.pending).toEqual([{ kind: 'repair', chatId, missingId: '2', from: 2000, until: 3000, session }]);
    expect(f.add.mock.calls[0]?.[2]).toMatchObject({ priority: 10, attempts: 3 });
    await f.run(f.pending.shift()!);
    expect(f.saved).toEqual(new Set(['3', '2']));
    expect(f.pending).toHaveLength(0);
    expect(f.sync).not.toHaveBeenCalled();
  });
  it('leaves a quiet window alone and ignores stale discovery jobs', async () => {
    const f = fixture([]);
    await f.run({ ...discovery, session: 'old' });
    expect(f.getArchiveRecoveryMessages).not.toHaveBeenCalled();
    await f.run(discovery);
    expect(f.getArchiveRecoveryMessages).toHaveBeenCalledWith({ from: 1000, until: 3000 });
    expect(f.getKnownChats).not.toHaveBeenCalled();
    expect(f.getChatMessages).not.toHaveBeenCalled();
    expect(f.add).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
    expect(f.sync).not.toHaveBeenCalled();
  });
  it('repairs backlog received a second after readiness and messages sent during the delay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readyAt);
    const backlog = message(2);
    const recent = message(4);
    const f = fixture([backlog, recent]);
    const received = [{ message: backlog, at: readyAt + 1000 }, { message: recent, at: readyAt + 2000 }];
    f.getArchiveRecoveryMessages.mockImplementation(async ({ from, until }) => ({
      messages: received.filter(row => row.at >= from && row.at <= until).map(row => row.message)
    }));

    await f.schedule(discoveryStart);
    expect(f.add.mock.calls[0]?.[2]).toMatchObject({ delay: 60_000 });
    vi.setSystemTime(discoveryAt);
    await f.run(f.pending.shift()!);
    expect(f.getArchiveRecoveryMessages).toHaveBeenCalledWith({ from: discoveryStart.from, until: discoveryAt });
    expect(f.pending).toEqual([
      { kind: 'repair', chatId, missingId: backlog.id, from: backlog.timestamp.getTime(), until: discoveryAt, session },
      { kind: 'repair', chatId, missingId: recent.id, from: recent.timestamp.getTime(), until: discoveryAt, session }
    ]);
    for (const repair of f.pending.splice(0)) await f.run(repair);
    expect(f.saved).toEqual(new Set([backlog.id, recent.id]));
    expect(f.sync).not.toHaveBeenCalled();
  });
  it('keeps the first page end for a transfer from weeks earlier even as the chat receives more messages', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const transferredAt = 1000;
    const firstPageAt = transferredAt + 29 * 86_400_000;
    vi.setSystemTime(firstPageAt);
    const f = fixture([message(2), message(3)]);
    f.saved.add('2');
    f.getArchiveRecoveryMessages
      .mockResolvedValueOnce({ messages: [message(2)], nextCursor: 'next' })
      .mockImplementationOnce(async ({ until }) => until > firstPageAt
        ? { messages: [message(3), message(4)], nextCursor: 'more' }
        : { messages: [message(3)] });
    await f.run({ ...discoveryStart, from: transferredAt });
    expect(f.getArchiveRecoveryMessages).toHaveBeenCalledWith({ from: transferredAt, until: firstPageAt });
    expect(f.pending).toEqual([{ ...discoveryStart, from: transferredAt, until: firstPageAt, cursor: 'next' }]);

    vi.setSystemTime(firstPageAt + 60_000);
    await f.run(f.pending.shift()!);
    expect(f.getArchiveRecoveryMessages).toHaveBeenLastCalledWith({ from: transferredAt, until: firstPageAt, cursor: 'next' });
    expect(f.pending).toEqual([{ kind: 'repair', chatId, missingId: '3', from: 3000, until: firstPageAt, session }]);
  });
  it('counts a live archive write between discovery and repair as a duplicate', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(discoveryAt);
    const m = message(4);
    const f = fixture([m]);
    f.getArchiveRecoveryMessages.mockResolvedValue({ messages: [m] });
    await f.run(discoveryStart);
    expect(f.pending).toHaveLength(1);

    f.saved.add(m.id);
    await f.run(f.pending.shift()!);
    expect(f.report).toHaveBeenCalledExactlyOnceWith({ data: {
      action: 'chat.archive.recovery', targetJson: { runtimeBindingId: 'local', chatId },
      metadataJson: { outcome: 'already-covered', recovered: 0, duplicates: 1, skipped: 0,
        from: m.timestamp.getTime(), until: discoveryAt }
    } });
    expect(f.getChatMessages).not.toHaveBeenCalled();
    expect(f.sync).not.toHaveBeenCalled();
  });
  it('records an unavailable inbound record once and completes discovery', async () => {
    const f = fixture([]);
    f.getArchiveRecoveryMessages.mockRejectedValue(new Error('HTTP 404'));
    await f.run(discovery);
    expect(f.report).toHaveBeenCalledTimes(1);
    expect(f.report.mock.calls[0]?.[0].data.metadataJson.outcome).toBe('inbound-record-unavailable');
    expect(f.add).not.toHaveBeenCalled();
    expect(f.getKnownChats).not.toHaveBeenCalled();
    expect(f.getChatMessages).not.toHaveBeenCalled();
    expect(f.sync).not.toHaveBeenCalled();
  });
  it('stops without progress or an anchor', async () => {
    const f = fixture([message(20)]);
    f.sync.mockResolvedValue({ historySync: { started: true } });
    await f.run({ ...job, missingId: '1' });
    expect(f.pending).toHaveLength(0);
    expect(f.report.mock.calls[0]?.[0].data.metadataJson.outcome).toBe('no-progress');
    const empty = fixture([]);
    await empty.run({ ...job, missingId: '1' });
    expect(empty.sync).not.toHaveBeenCalled();
  });
  it('excludes other chats, disappearing and view-once messages, and dates outside the gap', async () => {
    const f = fixture([message(0), { ...message(1), privacy: { viewOnce: true } },
      { ...message(2), privacy: { viewOnce: false, disappearing: true } }, { ...message(3), chatId: 'other@g.us' }, message(5101)]);
    await f.run(job);
    expect(f.saved.size).toBe(0);
    expect(f.sync).not.toHaveBeenCalled();
  });
});
