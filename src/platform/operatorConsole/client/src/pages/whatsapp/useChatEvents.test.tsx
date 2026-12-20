import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatEventMatches, connectChatEvents, throttleInboxRefresh } from './useChatEvents';

class FakeEventSource {
  static opened: FakeEventSource[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) { FakeEventSource.opened.push(this); }
  close() { this.closed = true; }
}

const page = Object.assign(new EventTarget(), { hidden: false });
const show = (visible: boolean) => { page.hidden = !visible; page.dispatchEvent(new Event('visibilitychange')); };
const last = () => FakeEventSource.opened.at(-1)!;
const resync = JSON.stringify({ kind: 'resync' });
const message = JSON.stringify({ v: 1, bindingId: 'mag', chatId: 'group@g.us', kind: 'message' });

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.opened = [];
  page.hidden = false;
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('document', page);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('chat event connection', () => {
  it('passes on valid hints and ignores anything else', () => {
    const handler = vi.fn();
    const stop = connectChatEvents('crew/1', handler);
    expect(last().url).toBe('/api/v1/whatsapp/chat-events?crewId=crew%2F1');
    for (const data of [resync, message, 'not json', '{"kind":"message"}', 7, 'x'.repeat(5000)]) last().onmessage!({ data });
    expect(handler.mock.calls.map(([hint]) => hint.kind)).toEqual(['resync', 'message']);
    stop();
    expect(last().closed).toBe(true);
  });

  it('keeps the opted-in notification stream open in a hidden tab', () => {
    const handler = vi.fn();
    show(false);
    const stop = connectChatEvents(undefined, handler, true);
    expect(last().url).toBe('/api/v1/whatsapp/chat-events?notifications=true');
    last().onmessage!({ data: message });
    expect(handler).toHaveBeenCalledWith(JSON.parse(message));
    stop();
    expect(last().closed).toBe(true);
  });

  it('backs off up to 30 seconds, and starts over once a hint arrives', () => {
    const stop = connectChatEvents('crew', vi.fn());
    for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      const opened = FakeEventSource.opened.length;
      last().onerror!();
      vi.advanceTimersByTime(wait - 1);
      expect(FakeEventSource.opened).toHaveLength(opened);
      vi.advanceTimersByTime(1);
      expect(FakeEventSource.opened).toHaveLength(opened + 1);
    }
    last().onmessage!({ data: resync });
    const opened = FakeEventSource.opened.length;
    last().onerror!();
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.opened).toHaveLength(opened + 1);
    stop();
  });

  it('holds no connection while the tab is hidden, and reconnects once when it returns', () => {
    const handler = vi.fn();
    const stop = connectChatEvents('crew', handler);
    const first = last();
    first.onerror!();
    show(false);
    vi.advanceTimersByTime(120_000);
    expect(FakeEventSource.opened).toHaveLength(1);
    show(true);
    expect(FakeEventSource.opened).toHaveLength(2);
    first.onmessage!({ data: message });
    expect(handler).not.toHaveBeenCalled();
    stop();
    show(false);
    show(true);
    expect(FakeEventSource.opened).toHaveLength(2);
  });
});

describe('inbox refresh throttle', () => {
  it('runs at once, then at most every two seconds with a trailing run', () => {
    const refresh = vi.fn();
    const throttle = throttleInboxRefresh(refresh);
    for (let i = 0; i < 5; i++) throttle.request();
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1999);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    throttle.request();
    throttle.cancel();
    vi.advanceTimersByTime(10_000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('matching an event to the open chat', () => {
  const direct = '15550000000@c.us';
  const hashed = 'sha256:' + createHash('sha256').update(direct).digest('hex');
  it('compares group and LID ids directly and direct chats by hash, aliases included', async () => {
    expect(await chatEventMatches('group@g.us', ['group@g.us'])).toBe(true);
    expect(await chatEventMatches('other@g.us', ['group@g.us', direct])).toBe(false);
    expect(await chatEventMatches(hashed, ['123@lid', direct])).toBe(true);
    expect(await chatEventMatches(hashed, ['15551111111@c.us'])).toBe(false);
  });
});
