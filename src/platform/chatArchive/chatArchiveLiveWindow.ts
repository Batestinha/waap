const LIVE_ARRIVAL_MS = 120_000;

export function archiveLiveOverlap(since: Date) {
  const start = new Date(since.getTime() - LIVE_ARRIVAL_MS);
  return {
    timestamp: { gte: start, lte: since },
    firstArchivedAt: { gte: start, lte: new Date(since.getTime() + LIVE_ARRIVAL_MS) }
  };
}

export function isRecentArchiveArrival(row: { timestamp: Date; firstArchivedAt: Date }): boolean {
  return row.firstArchivedAt.getTime() - row.timestamp.getTime() <= LIVE_ARRIVAL_MS;
}

export function isOverlappingArchiveArrival(row: { timestamp: Date; firstArchivedAt: Date }, since: Date): boolean {
  const { timestamp, firstArchivedAt } = archiveLiveOverlap(since);
  return row.timestamp >= timestamp.gte && row.timestamp <= timestamp.lte
    && row.firstArchivedAt >= firstArchivedAt.gte && row.firstArchivedAt <= firstArchivedAt.lte
    && isRecentArchiveArrival(row);
}
