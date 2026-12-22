import type { ChatArchiveReplayResult } from './chatArchiveService';

/** Count a failed history request even when locally available messages were archived. */
export function summarizeChatArchiveReplay(results: readonly ChatArchiveReplayResult[]) {
  const skippedReasons: Record<string, number> = {};
  let fetched = 0;
  let considered = 0;
  let archived = 0;
  let skipped = 0;
  let failed = 0;
  let empty = 0;
  let noAnchor = 0;
  let syncFailed = 0;

  for (const result of results) {
    fetched += result.fetched;
    considered += result.considered;
    archived += result.archived;
    skipped += result.skipped;
    const sync = result.historySync;
    const unavailable = Boolean(sync?.error || (sync?.requested && !sync.started));
    if (unavailable) syncFailed += 1;
    if (result.error || unavailable) failed += 1;
    else if (!result.fetched) {
      empty += 1;
      if (sync?.requested === false) noAnchor += 1;
    }
    for (const [reason, count] of Object.entries(result.skippedReasons)) {
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + count;
    }
  }

  return {
    fetched,
    considered,
    archived,
    skipped,
    failed,
    empty,
    noAnchor,
    syncFailed,
    skippedReasons
  };
}
