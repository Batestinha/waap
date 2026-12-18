import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createComposerPresence, stopPresenceOnHide } from './composerPresence';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('composer presence', () => {
  it('announces user edits at most once every ten seconds and clears after five seconds of quiet', () => {
    const send = vi.fn();
    const presence = createComposerPresence(send);
    presence.edit('h');
    for (let second = 1; second <= 11; second++) {
      vi.advanceTimersByTime(1000);
      presence.edit('hello'.slice(0, second));
    }
    expect(send.mock.calls).toEqual([['typing'], ['typing']]);
    vi.advanceTimersByTime(4999);
    expect(send).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['typing'], ['typing'], ['clear-presence']]);
  });

  it('sends nothing for an empty box or until there is an edit after restoring a draft', () => {
    const send = vi.fn();
    const presence = createComposerPresence(send);
    const restored = 'draft';
    vi.advanceTimersByTime(60_000);
    presence.edit(' ');
    presence.stop();
    expect(send).not.toHaveBeenCalled();
    presence.edit(restored + '!');
    expect(send.mock.calls).toEqual([['typing']]);
  });

  it.each(['clear box', 'send', 'leave chat', 'hide tab', 'close tab'])('clears presence once on %s', operation => {
    const send = vi.fn();
    const presence = createComposerPresence(send);
    const page = Object.assign(new EventTarget(), { hidden: false });
    const window = new EventTarget();
    const leave = stopPresenceOnHide(presence, page, window);
    presence.edit('hello');
    switch (operation) {
      case 'clear box': presence.edit(''); break;
      case 'send': presence.stop(); break;
      case 'leave chat': leave(); break;
      case 'hide tab': page.hidden = true; page.dispatchEvent(new Event('visibilitychange')); break;
      case 'close tab': window.dispatchEvent(new Event('pagehide')); break;
    }
    leave();
    vi.advanceTimersByTime(20_000);
    expect(send.mock.calls).toEqual([['typing'], ['clear-presence']]);
  });

  it('starts and refreshes recording while the microphone is active, then clears', () => {
    const send = vi.fn();
    const presence = createComposerPresence(send);
    presence.record();
    vi.advanceTimersByTime(10_000);
    presence.stop();
    vi.advanceTimersByTime(10_000);
    expect(send.mock.calls).toEqual([['recording'], ['recording'], ['clear-presence']]);
  });
});
