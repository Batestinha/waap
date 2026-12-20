import { describe, expect, it, vi } from 'vitest';
import type { InboxChat } from '../../../../crewInboxContract';
import { createMessageQueue, formatSelectionCopy, forwardChoice, isForwardDestination, selectionActions, type MessageJob, type SelectionMessage } from './messageSelection';

function row(id: string, actions: string[], extra: Partial<SelectionMessage> = {}): SelectionMessage {
  return { id, text: id, senderName: 'Ana', time: '2026-12-10T10:01:00Z', media: [],
    menu: actions.map(action => ({ id: action, label: action })), ...extra };
}

describe('message selection', () => {
  it('only offers unstar for an entirely starred selection', () => {
    const starred = row('starred', ['unstar', 'delete-local', 'delete-everyone', 'forward']);
    const normal = row('normal', ['star', 'delete-local']);
    expect(selectionActions([starred])).toMatchObject({ canStar: true, starAction: 'unstar', canDeleteEveryone: true, canForward: true });
    expect(selectionActions([starred, normal])).toMatchObject({
      canStar: true, starAction: 'star', canDeleteEveryone: false, canDeleteLocal: true, canForward: false, canDownload: false
    });
    expect(selectionActions([starred, row('restricted', [])])).toMatchObject({ canStar: false, canDeleteLocal: false });
    expect(selectionActions([])).toMatchObject({ canStar: false, canCopy: false, canDeleteEveryone: false });
  });

  it('checks every selected message for downloadable media', () => {
    const media = row('image', [], { media: [{ id: 'media' }], text: '' });
    expect(selectionActions([media]).canDownload).toBe(true);
    expect(selectionActions([media, row('text', [])]).canDownload).toBe(false);
  });

  it('copies author, local time, date and text in transcript order', () => {
    const copied = formatSelectionCopy([
      row('new', [], { time: '2026-12-11T12:06:00Z', text: '*Second*' }),
      row('old', [], { text: 'First\nnext line' })
    ], 'en-GB');
    expect(copied).toMatch(/^\[\d{2}:\d{2}, 10\/12\/2026\] Ana: First\nnext line\n\[\d{2}:\d{2}, 11\/12\/2026\] Ana: Second$/u);
  });

  it('allows at most five unique destinations and omits groups the account cannot send to', () => {
    const chats = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
    const chosen = chats.reduce<readonly { id: string }[]>((current, chat) => forwardChoice(current, chat), []);
    expect(chosen.map(chat => chat.id)).toEqual(['0', '1', '2', '3', '4']);
    expect(forwardChoice(chosen.slice(0, 3), chats[0]!)).toHaveLength(3);
    const group: InboxChat = { id: 'trip@g.us', title: 'Trip', kind: 'group', lastMessageAt: null, messageCount: 0,
      bots: [{ bindingId: 'ana', present: true, acts: true, canSend: false }, { bindingId: 'rui', present: true, acts: true, canSend: true }],
      former: false, fixture: false, dismantled: false, ignored: false };
    expect(isForwardDestination(group, 'ana')).toBe(false);
    expect(isForwardDestination(group, 'rui')).toBe(true);
    expect(isForwardDestination({ ...group, former: true }, 'rui')).toBe(false);
    expect(isForwardDestination({ ...group, kind: 'community' }, 'rui')).toBe(false);
  });
});

describe('message action queue', () => {
  it('runs one operation at a time and retries only a failure with its original request id', async () => {
    let finish!: () => void;
    const first = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const second = vi.fn<(id: string) => Promise<void>>().mockRejectedValueOnce(new Error('Rejected')).mockResolvedValue(undefined);
    const publish = vi.fn();
    const jobs: MessageJob[] = [
      { requestId: 'first', label: 'First', run: first },
      { requestId: 'second', label: 'Second', run: second }
    ];
    const queue = createMessageQueue([...jobs, jobs[0]!], publish);
    const work = queue.run();
    await queue.run();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    finish();
    await work;
    expect(publish.mock.lastCall?.[0]).toMatchObject([{ status: 'succeeded' }, { status: 'failed', reason: 'Rejected' }]);
    await queue.run(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second.mock.calls).toEqual([['second'], ['second']]);
    expect(publish.mock.lastCall?.[0]).toMatchObject([{ status: 'succeeded' }, { status: 'succeeded' }]);
  });

  it('stops after the in-flight action and keeps unsent work out of retry', async () => {
    let finish!: () => void;
    const first = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const rest = vi.fn(async () => {});
    const publish = vi.fn();
    const queue = createMessageQueue([
      { requestId: 'first', label: 'First', run: first }, { requestId: 'rest', label: 'Rest', run: rest }
    ], publish);
    const work = queue.run();
    queue.stop();
    finish();
    await work;
    await queue.run(true);
    expect(rest).not.toHaveBeenCalled();
    expect(publish.mock.lastCall?.[0]).toMatchObject([{ status: 'succeeded' }, { status: 'stopped' }]);
    expect(() => createMessageQueue(Array.from({ length: 501 }, (_, i) =>
      ({ requestId: String(i), label: 'Message', run: rest })), publish)).toThrow('Too many message actions');
  });
});
