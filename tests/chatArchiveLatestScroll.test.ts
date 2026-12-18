import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { CHAT_ARCHIVE_LATEST_SCROLL_SCRIPT } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';

function transcript(followChat: boolean, start = 'oldest') {
  const events = new Map<string, () => void>();
  const root = { clientHeight: 500, scrollHeight: 1500, classList: { add() {}, remove() {} } };
  const window = {
    scrollY: start === 'oldest' ? 1000 : 0,
    scrollTo(_left: number, top: number) { this.scrollY = top; },
    addEventListener(type: string, handler: () => void) { events.set(type, handler); }
  };
  class ResizeObserver {
    constructor(private callback: () => void) {}
    observe() { events.set('content-resize', this.callback); }
  }
  const latestScroll = runInNewContext(`${CHAT_ARCHIVE_LATEST_SCROLL_SCRIPT}\nlatestScroll`, {
    followChat, root, window, ResizeObserver, pageRoot: {}, state: { view: 'messages', start }
  }) as { shouldFollow(): boolean; scroll(): void };
  const move = (top: number) => {
    window.scrollY = top;
    events.get('scroll')?.();
  };
  return { root, window, events, latestScroll, move };
}

it('keeps the latest edge through tick growth and an iframe resize until the reader scrolls away', () => {
  const { root, window, events, latestScroll, move } = transcript(true);
  move(988);
  expect(latestScroll.shouldFollow()).toBe(true);
  root.scrollHeight += 80;
  events.get('content-resize')?.();
  expect(window.scrollY).toBe(1080);
  root.clientHeight -= 100;
  events.get('resize')?.();
  expect(window.scrollY).toBe(1180);

  move(600);
  expect(latestScroll.shouldFollow()).toBe(false);
  root.scrollHeight += 80;
  events.get('content-resize')?.();
  expect(window.scrollY).toBe(600);

  latestScroll.scroll();
  expect(window.scrollY).toBe(1260);
  expect(latestScroll.shouldFollow()).toBe(true);
});

it('follows the top in newest-first Chats and leaves members’ archives alone', () => {
  const newest = transcript(true, 'newest');
  newest.move(12);
  expect(newest.latestScroll.shouldFollow()).toBe(true);
  newest.latestScroll.scroll();
  expect(newest.window.scrollY).toBe(0);

  const memberArchive = transcript(false);
  expect(memberArchive.latestScroll.shouldFollow()).toBe(false);
  expect(memberArchive.events.size).toBe(0);
});
