import { describe, expect, it, vi } from 'vitest';
import {
  MAX_ARCHIVE_RETENTION_SWEEP_BATCH,
  archiveRetentionCutoff,
  runArchiveRetentionSweep
} from '../src/runtime/accountRuntime/archiveRetention';

describe('account runtime chat archive retention', () => {
  it('prunes expired archive records and provider shadows with one bounded cutoff', async () => {
    const pruneExpired = vi.fn(async () => 3);
    const pruneArchiveShadows = vi.fn(async () => ({ deleted: 5 }));
    const now = new Date('2026-08-01T12:00:00.000Z');

    await expect(runArchiveRetentionSweep({
      archive: { pruneExpired },
      now,
      retentionDays: 30,
      limit: 5000,
      pruneArchiveShadows
    })).resolves.toEqual({
      prunedArchiveRecords: 3,
      prunedArchiveShadows: 5,
      limit: MAX_ARCHIVE_RETENTION_SWEEP_BATCH,
      shadowCutoff: new Date('2026-07-02T12:00:00.000Z')
    });
    expect(pruneExpired).toHaveBeenCalledWith(now, MAX_ARCHIVE_RETENTION_SWEEP_BATCH);
    expect(pruneArchiveShadows).toHaveBeenCalledWith(
      new Date('2026-07-02T12:00:00.000Z'),
      MAX_ARCHIVE_RETENTION_SWEEP_BATCH
    );
  });

  it('still prunes explicit archive expirations when retention is indefinite', async () => {
    const pruneExpired = vi.fn(async () => 2);
    const pruneArchiveShadows = vi.fn(async () => ({ deleted: 9 }));
    const now = new Date('2026-08-01T12:00:00.000Z');

    await expect(runArchiveRetentionSweep({
      archive: { pruneExpired },
      now,
      pruneArchiveShadows
    })).resolves.toEqual({
      prunedArchiveRecords: 2,
      prunedArchiveShadows: 0,
      limit: MAX_ARCHIVE_RETENTION_SWEEP_BATCH
    });
    expect(pruneArchiveShadows).not.toHaveBeenCalled();
  });

  it('does not require a provider shadow retention capability', async () => {
    const pruneExpired = vi.fn(async () => 1);

    await expect(runArchiveRetentionSweep({
      archive: { pruneExpired },
      now: new Date('2026-08-01T12:00:00.000Z'),
      retentionDays: 7,
      limit: 0
    })).resolves.toEqual({
      prunedArchiveRecords: 1,
      prunedArchiveShadows: 0,
      limit: 1
    });
  });

  it('rejects invalid sweep times and ignores invalid retention windows', async () => {
    expect(archiveRetentionCutoff(new Date('2026-08-01T12:00:00.000Z'), 1.5)).toBeUndefined();
    await expect(runArchiveRetentionSweep({
      archive: { pruneExpired: vi.fn(async () => 0) },
      now: new Date('invalid'),
      retentionDays: 30
    })).rejects.toThrow(/valid current time/);
  });
});
