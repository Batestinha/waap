import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
  PIWIGO_GALLERY_FINALIZE_JOB,
  PIWIGO_GALLERY_PLUGIN_ID,
  piwigoGalleryDatabases
} from '../src/plugins/official/piwigo-gallery/manifest';
import {
  type GalleryRuntimeRecoveryJob,
  prepareAndReconcileGalleryDatabase,
  preparedGalleryDatabase,
  reconcileGalleryAnnouncementJobs,
  reconcileGalleryUploadDrafts
} from '../src/plugins/official/piwigo-gallery/storageRuntime';
import {
  beginBatchFileUpload,
  claimBatchFinalization,
  claimAlbumAnnouncement,
  completeBatchFinalization,
  createBatch,
  getBatch,
  getDraft,
  getLinkRequest,
  getRegistrationOtp,
  recordBatchFileUploadFailure,
  saveAlbumAnnouncement,
  saveDraft,
  type GalleryUploadBatch
} from '../src/plugins/official/piwigo-gallery/store';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('preparedGalleryDatabase legacy import', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) {
      registry.closeAll();
    }
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('imports supported memory records, ignores unrelated keys, and preserves the exact group target', async () => {
    const store = new MemoryPluginDataStore();
    const targetGroupWid = '120363000000111@g.us';
    const siblingGroupWid = '120363000000222@g.us';
    await store.set('upload-draft:legacy-flow', legacyDraft(targetGroupWid), 'scope-topo-mar');
    await store.set('unrelated:upload-draft:legacy-flow', legacyDraft(siblingGroupWid), 'scope-topo-mar');
    const { registry } = await migratedRegistry();

    const database = await preparedGalleryDatabase(store, registry);

    expect(getDraft(database, 'scope-topo-mar', 'legacy-flow')).toMatchObject({
      flowSessionId: 'legacy-flow',
      scopeId: 'scope-topo-mar',
      groupId: 'group-cordas',
      groupWid: targetGroupWid,
      chatId: targetGroupWid,
      actorWid: 'diogo@c.us'
    });
    expect(database.all<{
      record_id: string;
      record_key: string;
      scope_id: string | null;
    }>('SELECT record_id, record_key, scope_id FROM gallery_legacy_imports')).toEqual([
      expect.objectContaining({
        record_key: 'upload-draft:legacy-flow',
        scope_id: 'scope-topo-mar'
      })
    ]);
    expect(database.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM gallery_upload_drafts WHERE group_wid = ?',
      siblingGroupWid
    )).toEqual({ count: 0 });
  });

  it('shares one cached, idempotent preparation for concurrent and repeated callers', async () => {
    const store = new MemoryPluginDataStore();
    const originalTarget = '120363000000333@g.us';
    await store.set('upload-draft:legacy-flow', legacyDraft(originalTarget), 'scope-topo-mar');
    const list = vi.spyOn(store, 'list');
    const { registry } = await migratedRegistry();

    const [first, concurrent] = await Promise.all([
      preparedGalleryDatabase(store, registry),
      preparedGalleryDatabase(store, registry)
    ]);
    await store.set('upload-draft:legacy-flow', legacyDraft('120363000000444@g.us'), 'scope-topo-mar');
    const repeated = await preparedGalleryDatabase(store, registry);

    expect(concurrent).toBe(first);
    expect(repeated).toBe(first);
    expect(list).toHaveBeenCalledTimes(1);
    expect(first.get<{ count: number }>('SELECT COUNT(*) AS count FROM gallery_legacy_imports')).toEqual({ count: 1 });
    expect(first.get<{ count: number }>('SELECT COUNT(*) AS count FROM gallery_upload_drafts')).toEqual({ count: 1 });
    expect(getDraft(first, 'scope-topo-mar', 'legacy-flow')).toMatchObject({
      groupWid: originalTarget,
      chatId: originalTarget,
      version: 1
    });
  });

  it('assigns global link requests by owned scope while skipping ambiguous global OTPs', async () => {
    const store = new MemoryPluginDataStore() as MemoryPluginDataStore & {
      accountScopeIds(): Promise<string[] | undefined>;
    };
    store.accountScopeIds = vi.fn(async () => ['scope-topo-mar']);
    await store.set('link-request:OWNEDTOKEN', legacyLinkRequest());
    await store.set('registration-otp:ambiguous', legacyOtp('ambiguous'));
    await store.set('registration-otp:owned', legacyOtp('owned'), 'scope-topo-mar');
    await store.set(
      'upload-draft:foreign-flow',
      { ...legacyDraft('foreign@g.us'), flowSessionId: 'foreign-flow', scopeId: 'scope-foreign' }
    );
    const { registry } = await migratedRegistry();

    const database = await preparedGalleryDatabase(store, registry);

    expect(getLinkRequest(database, 'OWNEDTOKEN')).toMatchObject({
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-topo-mar', label: 'Topo do Mar' }]
    });
    expect(getRegistrationOtp(database, 'ambiguous')).toBeUndefined();
    expect(getRegistrationOtp(database, 'owned')).toMatchObject({ requestId: 'owned' });
    expect(getDraft(database, 'scope-foreign', 'foreign-flow')).toBeUndefined();
  });

  it('recreates one generation-stamped job per recoverable batch at or after its deadline and active claim', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    createBatch(database, uploadBatch({
      id: 'collecting-batch',
      autoFinalizeAt: '2026-08-03T12:30:00.000Z'
    }));
    createBatch(database, uploadBatch({
      id: 'claimed-batch',
      scopeId: 'scope-cascais',
      groupId: 'group-cascais',
      groupWid: 'cascais@g.us',
      chatId: 'cascais@g.us',
      actorWid: 'other@c.us',
      actorAliases: [],
      autoFinalizeAt: '2026-08-03T12:20:00.000Z'
    }));
    expect(claimBatchFinalization(database, {
      scopeId: 'scope-cascais',
      batchId: 'claimed-batch',
      deadlineGeneration: 1,
      claimId: 'worker-before-restart',
      claimedAt: '2026-08-03T12:05:00.000Z',
      claimExpiresAt: '2026-08-03T12:45:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });
    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });

    expect(enqueueJob).toHaveBeenCalledTimes(2);
    expect(enqueueJob.mock.calls.map(([job]) => job)).toEqual([
      expect.objectContaining({
        jobName: PIWIGO_GALLERY_FINALIZE_JOB,
        scopeId: 'scope-cascais',
        groupId: 'group-cascais',
        groupWid: 'cascais@g.us',
        payload: { batchId: 'claimed-batch', deadlineGeneration: 1 },
        runAt: new Date('2026-08-03T12:45:00.000Z'),
        dedupeKey: `${PIWIGO_GALLERY_FINALIZE_JOB}:claimed-batch:1:recovery:${Date.parse('2026-08-03T12:10:00.000Z')}`
      }),
      expect.objectContaining({
        jobName: PIWIGO_GALLERY_FINALIZE_JOB,
        scopeId: 'scope-topo-mar',
        groupId: 'group-cordas',
        groupWid: '120363000000111@g.us',
        payload: { batchId: 'collecting-batch', deadlineGeneration: 1 },
        runAt: new Date('2026-08-03T12:30:00.000Z'),
        dedupeKey: `${PIWIGO_GALLERY_FINALIZE_JOB}:collecting-batch:1:recovery:${Date.parse('2026-08-03T12:10:00.000Z')}`
      })
    ]);
  });

  it('recovers a deferred idempotent upload at its durable retry time instead of the old batch deadline', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    createBatch(database, uploadBatch({
      id: 'retry-batch',
      autoFinalizeAt: '2026-08-03T13:00:00.000Z',
      files: [{
        mediaId: 'media-retry',
        messageId: 'message-retry',
        filename: 'retry.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 100,
        status: 'staged'
      }]
    }));
    expect(claimBatchFinalization(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'retry-batch',
      deadlineGeneration: 1,
      claimId: 'worker-before-restart',
      claimedAt: '2026-08-03T12:00:00.000Z',
      claimExpiresAt: '2026-08-03T13:00:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(beginBatchFileUpload(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'retry-batch',
      messageId: 'message-retry',
      claimId: 'worker-before-restart',
      attemptId: 'upload-attempt-retry-1',
      startedAt: '2026-08-03T12:00:01.000Z'
    })).toMatchObject({ kind: 'uploading' });
    expect(recordBatchFileUploadFailure(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'retry-batch',
      messageId: 'message-retry',
      claimId: 'worker-before-restart',
      attemptId: 'upload-attempt-retry-1',
      failedAt: '2026-08-03T12:00:02.000Z',
      error: 'timeout',
      retryAt: '2026-08-03T12:15:00.000Z'
    })).toMatchObject({ kind: 'recorded' });
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });

    expect(enqueueJob).toHaveBeenCalledOnce();
    expect(enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      scopeId: 'scope-topo-mar',
      payload: { batchId: 'retry-batch', deadlineGeneration: 1 },
      runAt: new Date('2026-08-03T12:15:00.000Z')
    }));
  });

  it('recreates scoped pending announcement jobs after their schedule and active claim lease', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    saveAlbumAnnouncement(database, albumAnnouncement({
      id: 'future:announcement',
      scopeId: 'scope:topo',
      announceAt: '2026-08-03T12:30:00.000Z'
    }));
    saveAlbumAnnouncement(database, albumAnnouncement({
      id: 'overdue-announcement',
      dedupeKey: 'album:overdue',
      scopeId: 'scope:overdue',
      announceAt: '2026-08-03T11:50:00.000Z'
    }));
    saveAlbumAnnouncement(database, albumAnnouncement({
      id: 'announcement',
      scopeId: 'scope:topo:future',
      announceAt: '2026-08-03T12:00:00.000Z'
    }));
    expect(claimAlbumAnnouncement(database, {
      scopeId: 'scope:topo:future',
      announcementId: 'announcement',
      claimId: 'worker-before-restart',
      claimedAt: '2026-08-03T12:05:00.000Z',
      claimExpiresAt: '2026-08-03T12:45:00.000Z'
    })).toMatchObject({ kind: 'claimed' });
    saveAlbumAnnouncement(database, albumAnnouncement({
      id: 'already-announced',
      dedupeKey: 'album:already-announced',
      scopeId: 'scope:topo',
      status: 'announced',
      announcedAt: '2026-08-03T12:01:00.000Z'
    }));
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });
    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });

    expect(enqueueJob).toHaveBeenCalledTimes(3);
    const jobs = enqueueJob.mock.calls.map(([job]) => job);
    expect(jobs).toEqual([
      expect.objectContaining({
        jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
        scopeId: 'scope:overdue',
        payload: { announcementId: 'overdue-announcement' },
        runAt: new Date('2026-08-03T12:10:00.000Z'),
        dedupeKey: expect.stringMatching(
          new RegExp(`^${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:recovery:[a-f0-9]{64}:${Date.parse('2026-08-03T12:10:00.000Z')}$`)
        )
      }),
      expect.objectContaining({
        jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
        scopeId: 'scope:topo:future',
        payload: { announcementId: 'announcement' },
        runAt: new Date('2026-08-03T12:45:00.000Z'),
        dedupeKey: expect.stringMatching(
          new RegExp(`^${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:recovery:[a-f0-9]{64}:${Date.parse('2026-08-03T12:10:00.000Z')}$`)
        )
      }),
      expect.objectContaining({
        jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
        scopeId: 'scope:topo',
        payload: { announcementId: 'future:announcement' },
        runAt: new Date('2026-08-03T12:30:00.000Z'),
        dedupeKey: expect.stringMatching(
          new RegExp(`^${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:recovery:[a-f0-9]{64}:${Date.parse('2026-08-03T12:10:00.000Z')}$`)
        )
      })
    ]);
    expect(new Set(jobs.map((job) => job.dedupeKey))).toHaveProperty('size', 3);
  });

  it('preserves a pending announcement download backoff and its captured target on startup', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    saveAlbumAnnouncement(database, albumAnnouncement({
      id: 'download-retry-announcement',
      dedupeKey: 'album:download-retry',
      announcementGroupWid: 'captured-announcements@g.us',
      announceAt: '2026-08-03T11:00:00.000Z',
      downloadRetryCount: 2,
      downloadNextRetryAt: '2026-08-03T12:25:00.000Z',
      downloadLastError: 'temporary gateway failure'
    }));
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });

    expect(enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      scopeId: 'scope-topo-mar',
      groupWid: 'captured-announcements@g.us',
      payload: { announcementId: 'download-retry-announcement' },
      runAt: new Date('2026-08-03T12:25:00.000Z'),
      dedupeKey: expect.stringMatching(
        new RegExp(`^${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:recovery:[a-f0-9]{64}:${Date.parse('2026-08-03T12:10:00.000Z')}$`)
      )
    }));
  });

  it('uses a fresh announcement recovery generation on a later startup', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    saveAlbumAnnouncement(database, albumAnnouncement({
      id: 'retained-job-announcement',
      dedupeKey: 'album:retained-job',
      announceAt: '2026-08-03T11:00:00.000Z'
    }));
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await reconcileGalleryAnnouncementJobs(database, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });
    await reconcileGalleryAnnouncementJobs(database, {
      enqueueJob,
      now: new Date('2026-08-03T12:11:00.000Z')
    });

    const dedupeKeys = enqueueJob.mock.calls.map(([job]) => job.dedupeKey);
    expect(dedupeKeys).toHaveLength(2);
    expect(dedupeKeys[0]).not.toBe(dedupeKeys[1]);
    expect(dedupeKeys[0]).toMatch(/:1785759000000$/);
    expect(dedupeKeys[1]).toMatch(/:1785759060000$/);
  });

  it('recreates cleanup work for terminal batches whose staged media was not removed', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    createBatch(database, uploadBatch({
      id: 'failed-batch',
      files: [{
        mediaId: 'media-1',
        messageId: 'message-1',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 100,
        status: 'staged'
      }]
    }));
    expect(claimBatchFinalization(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'failed-batch',
      deadlineGeneration: 1,
      claimId: 'worker-a',
      claimedAt: '2026-08-03T12:00:00.000Z',
      claimExpiresAt: '2026-08-03T12:30:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(completeBatchFinalization(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'failed-batch',
      claimId: 'worker-a',
      status: 'failed',
      completedAt: '2026-08-03T12:01:00.000Z',
      error: 'failed before cleanup'
    })).toMatchObject({ kind: 'completed' });
    expect(getBatch(database, 'scope-topo-mar', 'failed-batch')?.files[0])
      .toMatchObject({ cleanupPending: true });
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });

    expect(enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      scopeId: 'scope-topo-mar',
      groupWid: '120363000000111@g.us',
      payload: { batchId: 'failed-batch', deadlineGeneration: 2, phase: 'cleanup' },
      runAt: new Date('2026-08-03T12:10:00.000Z')
    }));
  });

  it('recreates terminal notification work even when media cleanup is already complete', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    createBatch(database, uploadBatch({ id: 'expired-notification-batch' }));
    expect(claimBatchFinalization(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'expired-notification-batch',
      deadlineGeneration: 1,
      claimId: 'worker-a',
      claimedAt: '2026-08-03T12:00:00.000Z',
      claimExpiresAt: '2026-08-03T12:30:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(completeBatchFinalization(database, {
      scopeId: 'scope-topo-mar',
      batchId: 'expired-notification-batch',
      claimId: 'worker-a',
      status: 'expired',
      completedAt: '2026-08-03T12:01:00.000Z',
      notification: {
        text: 'No documents received.',
        deliveryKey: 'gallery-batch-terminal:scope-topo-mar:expired-notification-batch'
      }
    })).toMatchObject({
      kind: 'completed',
      batch: { terminalNotification: { status: 'pending' } }
    });
    const enqueueJob = vi.fn(async (_job: GalleryRuntimeRecoveryJob) => undefined);

    await prepareAndReconcileGalleryDatabase(store, registry, {
      enqueueJob,
      now: new Date('2026-08-03T12:10:00.000Z')
    });

    expect(enqueueJob).toHaveBeenCalledOnce();
    expect(enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      scopeId: 'scope-topo-mar',
      payload: { batchId: 'expired-notification-batch', deadlineGeneration: 2 },
      runAt: new Date('2026-08-03T12:10:00.000Z')
    }));
  });

  it('prunes drafts after their durable flow is missing or terminal', async () => {
    const store = new MemoryPluginDataStore();
    const { registry } = await migratedRegistry();
    const database = await preparedGalleryDatabase(store, registry);
    for (const flowSessionId of ['active-flow', 'cancelled-flow', 'missing-flow']) {
      saveDraft(database, { ...legacyDraft('120363000000111@g.us'), flowSessionId });
    }
    const getSessionSnapshot = vi.fn(async (flowSessionId: string) => {
      if (flowSessionId === 'missing-flow') return undefined;
      return {
        id: flowSessionId,
        flowType: 'official.piwigo-gallery.upload.v1',
        status: flowSessionId === 'active-flow' ? 'ACTIVE' : 'CANCELLED',
        scopeId: 'scope-topo-mar'
      } as never;
    });

    await expect(reconcileGalleryUploadDrafts(database, { getSessionSnapshot } as never)).resolves.toEqual({
      inspected: 3,
      pruned: ['cancelled-flow', 'missing-flow'],
      retained: ['active-flow'],
      lookupFailures: []
    });
    expect(getDraft(database, 'scope-topo-mar', 'active-flow')).toBeDefined();
    expect(getDraft(database, 'scope-topo-mar', 'cancelled-flow')).toBeUndefined();
    expect(getDraft(database, 'scope-topo-mar', 'missing-flow')).toBeUndefined();
  });

  async function migratedRegistry(): Promise<{ registry: PluginDatabaseRegistry }> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-prepared-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'account-diogo',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('src/plugins/official/piwigo-gallery')
    };
    await migratePluginDatabases(options);
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    return { registry };
  }
});

function legacyDraft(targetGroupWid: string) {
  return {
    flowSessionId: 'legacy-flow',
    flowType: 'official.piwigo-gallery.upload.v1',
    scopeId: 'scope-topo-mar',
    groupId: 'group-cordas',
    groupWid: targetGroupWid,
    chatId: targetGroupWid,
    actorWid: 'diogo@c.us',
    actorAliases: ['diogo@lid'],
    actorIdentityId: 'identity-diogo',
    piwigoLinkedWid: 'diogo@c.us',
    actorLabel: 'Diogo Batista',
    acceptedExtensions: ['jpg', 'png'],
    maxFileBytes: 12_000_000,
    autoFinalizeMinutes: 30,
    createdAt: '2026-08-02T22:34:53.000Z'
  };
}

function legacyLinkRequest() {
  return {
    requestId: 'owned-link',
    requestToken: 'OWNEDTOKEN',
    whatsappJid: 'diogo@c.us',
    whatsappAliases: ['diogo@lid'],
    siteLabel: 'gallery.example',
    linkChoiceCount: 2,
    scopeOptions: [
      { scopeId: 'scope-topo-mar', label: 'Topo do Mar' },
      { scopeId: 'scope-foreign', label: 'Foreign account' }
    ],
    createdAt: '2026-08-03T12:00:00.000Z',
    expiresAt: '2026-08-03T12:10:00.000Z'
  };
}

function legacyOtp(requestId: string) {
  return {
    requestId,
    wid: 'diogo@c.us',
    otpHash: `${requestId}-hash`,
    expiresAt: '2026-08-03T12:10:00.000Z',
    attempts: 0
  };
}

function uploadBatch(overrides: Partial<GalleryUploadBatch> = {}): GalleryUploadBatch {
  return {
    id: 'batch-1',
    status: 'collecting',
    scopeId: 'scope-topo-mar',
    groupId: 'group-cordas',
    groupWid: '120363000000111@g.us',
    chatId: '120363000000111@g.us',
    actorWid: 'diogo@c.us',
    actorAliases: ['diogo@lid'],
    actorIdentityId: 'identity-diogo',
    piwigoLinkedWid: 'diogo@c.us',
    actorLabel: 'Diogo Batista',
    albumSource: { kind: 'manual' },
    onde: 'Sintra',
    quando: '2026-08-03',
    withUserIds: [],
    acceptedExtensions: ['jpg'],
    maxFileBytes: 12_000_000,
    autoFinalizeMinutes: 30,
    files: [],
    createdAt: '2026-08-03T12:00:00.000Z',
    updatedAt: '2026-08-03T12:00:00.000Z',
    autoFinalizeAt: '2026-08-03T12:30:00.000Z',
    ...overrides
  };
}

function albumAnnouncement(overrides: Record<string, unknown> = {}) {
  return {
    id: 'announcement-1',
    dedupeKey: 'album:42',
    scopeId: 'scope-topo-mar',
    announcementGroupWid: 'announcements@g.us',
    albumId: '42',
    albumName: 'Summer album',
    siteLabel: 'gallery.example',
    userDisplayName: 'Diogo Batista',
    files: [{ imageId: 42, filename: 'photo.jpg', mimeType: 'image/jpeg' }],
    observedAt: '2026-08-03T11:00:00.000Z',
    announceAt: '2026-08-03T12:00:00.000Z',
    status: 'pending' as const,
    ...overrides
  };
}
