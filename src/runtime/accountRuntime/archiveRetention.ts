export const ARCHIVE_RETENTION_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_ARCHIVE_RETENTION_SWEEP_BATCH = 1000;

export interface ArchiveRetentionStore {
  pruneExpired(now?: Date, limit?: number): Promise<number>;
}

export interface ArchiveShadowPruneResult {
  deleted: number;
}

export interface ArchiveRetentionSweepInput {
  archive: ArchiveRetentionStore;
  now: Date;
  retentionDays?: number | undefined;
  limit?: number | undefined;
  pruneArchiveShadows?: ((before: Date, limit: number) => Promise<ArchiveShadowPruneResult>) | undefined;
}

export interface ArchiveRetentionSweepResult {
  prunedArchiveRecords: number;
  prunedArchiveShadows: number;
  limit: number;
  shadowCutoff?: Date | undefined;
}

export async function runArchiveRetentionSweep(
  input: ArchiveRetentionSweepInput
): Promise<ArchiveRetentionSweepResult> {
  if (!Number.isFinite(input.now.getTime())) {
    throw new Error('Archive retention sweep requires a valid current time.');
  }
  const limit = boundedArchiveRetentionSweepBatch(input.limit);
  const prunedArchiveRecords = await input.archive.pruneExpired(input.now, limit);
  const shadowCutoff = archiveRetentionCutoff(input.now, input.retentionDays);
  if (!shadowCutoff || !input.pruneArchiveShadows) {
    return {
      prunedArchiveRecords,
      prunedArchiveShadows: 0,
      limit
    };
  }
  const shadowResult = await input.pruneArchiveShadows(shadowCutoff, limit);
  return {
    prunedArchiveRecords,
    prunedArchiveShadows: shadowResult.deleted,
    limit,
    shadowCutoff
  };
}

export function archiveRetentionCutoff(
  now: Date,
  retentionDays: number | undefined
): Date | undefined {
  if (!Number.isInteger(retentionDays) || retentionDays === undefined || retentionDays <= 0) {
    return undefined;
  }
  const cutoff = new Date(now);
  cutoff.setUTCDate(cutoff.getUTCDate() - retentionDays);
  return cutoff;
}

function boundedArchiveRetentionSweepBatch(limit: number | undefined): number {
  if (!Number.isFinite(limit)) {
    return MAX_ARCHIVE_RETENTION_SWEEP_BATCH;
  }
  return Math.max(1, Math.min(MAX_ARCHIVE_RETENTION_SWEEP_BATCH, Math.trunc(limit as number)));
}
