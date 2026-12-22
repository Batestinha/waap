import { expect, it } from 'vitest';
import { summarizeChatArchiveReplay } from '../src/platform/chatArchive/replaySummary';

it('separates empty readbacks, missing anchors and sync failures, retaining partial progress', () => {
  const base = { chatId: 'fixture@g.us', fetched: 0, considered: 0, archived: 0, skipped: 0, skippedReasons: {} };
  const failed = { requested: true, started: false, error: 'unavailable' };
  expect(summarizeChatArchiveReplay([
    { ...base, historySync: { requested: false, started: false } },
    { ...base, historySync: { requested: true, started: true } },
    { ...base, historySync: failed, fetched: 1, considered: 1, archived: 1 },
    { ...base, historySync: failed, error: 'readback failed' },
    { ...base, error: 'provider disconnected' }
  ])).toEqual({ fetched: 1, considered: 1, archived: 1, skipped: 0, skippedReasons: {},
    failed: 3, empty: 2, noAnchor: 1, syncFailed: 2 });
});
