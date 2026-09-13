import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL,
  piwigoGalleryDatabases
} from '../../../../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import {
  GalleryStorageInvariantError,
  appendBatchFile,
  beginAlbumAnnouncementFileDelivery,
  beginBatchFileUpload,
  claimAlbumAnnouncement,
  claimBatchFinalization,
  completeAlbumAnnouncement,
  completeAlbumAnnouncementFileDelivery,
  completeBatchFinalization,
  createBatch,
  galleryDatabase,
  getActiveBatch,
  getActiveBatchAcrossScopes,
  getAlbumAnnouncement,
  getBatch,
  getDraft,
  markBatchFileUploaded,
  recordBatchFileUploadFailure,
  renewBatchFinalizationClaim,
  renewAlbumAnnouncementClaim,
  requestBatchFinalization,
  saveAlbumAnnouncement,
  saveDraft,
  type NewGalleryUploadBatch
} from '../../../../.cache/official-plugin-tests/piwigo-gallery/src/store';

describe('official.piwigo-gallery SQLite store', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) registry.closeAll();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('isolates state by WhatsApp account and keeps the physical group target immutable', async () => {
    const rootDir = await temporaryRoot();
    const first = await openStore(rootDir, 'account-a');
    const second = await openStore(rootDir, 'account-b');

    const draft = uploadDraft();
    expect(saveDraft(first.db, draft)).toMatchObject({
      version: 1,
      groupWid: 'target@g.us',
      collectionChatId: 'target@g.us'
    });
    expect(() => saveDraft(first.db, {
      ...draft,
      groupWid: 'sibling@g.us',
      chatId: 'sibling@g.us',
      version: 1
    })).toThrow(GalleryStorageInvariantError);
    expect(getDraft(first.db, draft.scopeId, draft.flowSessionId)).toMatchObject({
      groupWid: 'target@g.us',
      chatId: 'target@g.us',
      collectionChatId: 'target@g.us',
      version: 1
    });
    expect(getDraft(second.db, draft.scopeId, draft.flowSessionId)).toBeUndefined();
  });

  it('keeps draft ownership stable by identity when the actor address changes aliases', async () => {
    const { db } = await isolatedStore();
    const draft = uploadDraft();
    saveDraft(db, draft);

    expect(saveDraft(db, {
      ...draft,
      actorWid: '3515551234567@c.us',
      actorIdentityId: draft.actorIdentityId,
      version: 1
    })).toMatchObject({
      actorWid: draft.actorWid,
      actorIdentityId: draft.actorIdentityId,
      version: 2
    });
  });

  it('creates a batch and canonical identity claim in the same transaction', async () => {
    const { db } = await isolatedStore();
    const draft = uploadDraft();
    saveDraft(db, draft);

    const stored = createBatch(db, uploadBatch(), { draftFlowSessionId: draft.flowSessionId });

    expect(stored).toMatchObject({ status: 'collecting', version: 1, deadlineGeneration: 1 });
    expect(getDraft(db, draft.scopeId, draft.flowSessionId)).toBeUndefined();
    expect(getActiveBatch(db, 'scope-1', 'target@g.us', 'identity-1'))
      .toMatchObject({ id: 'batch-1' });
    expect(getActiveBatch(db, 'scope-1', 'target@g.us', 'actor@lid')).toBeUndefined();

    expect(() => createBatch(db, {
      ...uploadBatch(),
      id: 'batch-2',
      actorWid: 'actor@lid'
    }))
      .toThrow(/already has active gallery upload/);
    expect(getBatch(db, 'scope-1', 'batch-2')).toBeUndefined();
  });

  it('fails closed when durable upload ownership has no authoritative identity', async () => {
    const { db } = await isolatedStore();

    expect(() => saveDraft(db, { ...uploadDraft(), actorIdentityId: '' }))
      .toThrow(/requires an authoritative actor identity ID/);
    expect(getDraft(db, 'scope-1', 'flow-1')).toBeUndefined();

    expect(() => createBatch(db, { ...uploadBatch(), actorIdentityId: '' }))
      .toThrow(/requires an authoritative actor identity ID/);
    expect(getBatch(db, 'scope-1', 'batch-1')).toBeUndefined();

    expect(() => saveDraft(db, { ...uploadDraft(), collectionChatId: '' }))
      .toThrow(/require a collection inbox/);
    expect(() => createBatch(db, { ...uploadBatch(), collectionChatId: '' }))
      .toThrow(/require a collection inbox/);
  });

  it('persists an event source snapshot and makes its identity immutable', async () => {
    const { db } = await isolatedStore();
    const albumSource = {
      kind: 'community-event' as const,
      eventId: 'event-1',
      revision: 'a'.repeat(64),
      title: 'Cordas em Portugal dos Pequeninos',
      startsAt: '2026-08-02T08:30:00.000Z',
      localDate: '2026-08-02',
      localTime: '09:30',
      timezone: 'Europe/Lisbon',
      place: 'Portugal dos Pequenitos',
      eventStatus: 'completed' as const
    };

    createBatch(db, { ...uploadBatch(), albumSource });

    expect(getBatch(db, 'scope-1', 'batch-1')?.albumSource).toEqual(albumSource);
    expect(() => db.run(
      'UPDATE gallery_upload_batches SET source_ref = ? WHERE id = ?',
      'event-2',
      'batch-1'
    )).toThrow(/album source is immutable/);
  });

  it('routes an upload through its collection inbox while preserving exact group provenance', async () => {
    const { db } = await isolatedStore();
    const collectionChatId = 'actor@c.us';
    const draft = { ...uploadDraft(), collectionChatId };
    expect(saveDraft(db, draft)).toMatchObject({
      groupWid: 'target@g.us',
      chatId: 'target@g.us',
      collectionChatId
    });
    expect(() => saveDraft(db, {
      ...draft,
      collectionChatId: 'other-inbox@c.us',
      version: 1
    })).toThrow(GalleryStorageInvariantError);

    const stored = createBatch(db, { ...uploadBatch(), collectionChatId }, {
      draftFlowSessionId: draft.flowSessionId
    });
    expect(stored).toMatchObject({
      groupWid: 'target@g.us',
      chatId: 'target@g.us',
      collectionChatId
    });
    expect(getActiveBatch(db, 'scope-1', collectionChatId, 'identity-1'))
      .toMatchObject({ id: 'batch-1' });
    expect(getActiveBatch(db, 'scope-1', 'target@g.us', 'identity-1'))
      .toBeUndefined();
    expect(getActiveBatchAcrossScopes(db, collectionChatId, 'identity-1'))
      .toMatchObject({ id: 'batch-1', scopeId: 'scope-1' });
    expect(getActiveBatchAcrossScopes(db, collectionChatId, 'actor@lid')).toBeUndefined();

    expect(() => createBatch(db, {
      ...uploadBatch(),
      id: 'batch-2',
      scopeId: 'scope-2',
      groupId: 'group-record-2',
      groupWid: 'other-target@g.us',
      chatId: 'other-target@g.us',
      collectionChatId,
      actorWid: 'actor@lid'
    })).toThrow(/already has active gallery upload batch-1/);
    expect(getBatch(db, 'scope-2', 'batch-2')).toBeUndefined();
  });

  it('appends files without lost updates and rejects stale deadline jobs and competing workers', async () => {
    const { db } = await isolatedStore();
    createBatch(db, uploadBatch());

    const first = appendBatchFile(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      file: stagedFile('message-1', 'media-1'),
      acceptedAt: '2026-08-02T12:01:00.000Z',
      autoFinalizeAt: '2026-08-02T12:31:00.000Z'
    });
    expect(first).toMatchObject({
      kind: 'appended',
      fileCount: 1,
      batch: { version: 2, deadlineGeneration: 2, lastAcceptedAt: '2026-08-02T12:01:00.000Z' }
    });

    const second = appendBatchFile(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      file: stagedFile('message-2', 'media-2'),
      acceptedAt: '2026-08-02T12:02:00.000Z',
      autoFinalizeAt: '2026-08-02T12:32:00.000Z'
    });
    expect(second).toMatchObject({ kind: 'appended', fileCount: 2, batch: { version: 3, deadlineGeneration: 3 } });

    const duplicate = appendBatchFile(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      file: stagedFile('message-2', 'discard-this-media'),
      acceptedAt: '2026-08-02T12:03:00.000Z',
      autoFinalizeAt: '2026-08-02T12:33:00.000Z'
    });
    expect(duplicate).toMatchObject({ kind: 'duplicate', fileCount: 2, batch: { version: 3, deadlineGeneration: 3 } });

    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 2,
      claimId: 'worker-stale',
      claimedAt: '2026-08-02T12:40:00.000Z',
      claimExpiresAt: '2026-08-02T12:45:00.000Z'
    })).toMatchObject({ kind: 'stale_deadline', batch: { deadlineGeneration: 3 } });

    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 3,
      claimId: 'worker-a',
      claimedAt: '2026-08-02T12:40:00.000Z',
      claimExpiresAt: '2026-08-02T12:45:00.000Z'
    })).toMatchObject({ kind: 'claimed', batch: { status: 'finalizing', finalizationClaimId: 'worker-a' } });

    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 3,
      claimId: 'worker-b',
      claimedAt: '2026-08-02T12:41:00.000Z',
      claimExpiresAt: '2026-08-02T12:46:00.000Z'
    })).toMatchObject({ kind: 'already_claimed', batch: { finalizationClaimId: 'worker-a' } });

    for (const [messageId, imageId] of [['message-1', 101], ['message-2', 102]] as const) {
      const attemptId = `v4:attempt-${messageId}`;
      expect(beginBatchFileUpload(db, {
        scopeId: 'scope-1',
        batchId: 'batch-1',
        messageId,
        claimId: 'worker-a',
        attemptId,
        startedAt: '2026-08-02T12:41:30.000Z'
      })).toMatchObject({ kind: 'uploading', file: { status: 'uploading', uploadAttemptId: attemptId } });
      expect(markBatchFileUploaded(db, {
        scopeId: 'scope-1',
        batchId: 'batch-1',
        messageId,
        claimId: 'worker-a',
        attemptId,
        imageId,
        albumLabel: 'Target album',
        uploadedAt: '2026-08-02T12:42:00.000Z'
      })).toMatchObject({ kind: 'uploaded', file: { status: 'uploaded', imageId } });
    }

    expect(completeBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      claimId: 'worker-a',
      status: 'completed',
      completedAt: '2026-08-02T12:43:00.000Z'
    })).toMatchObject({ kind: 'completed', batch: { status: 'completed', deadlineGeneration: 4 } });
    expect(getActiveBatch(db, 'scope-1', 'target@g.us', 'identity-1')).toBeUndefined();
  });

  it('renews finalization claims with compare-and-swap semantics', async () => {
    const { db } = await isolatedStore();
    createBatch(db, uploadBatch());
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'worker-a',
      claimedAt: '2026-08-02T12:00:00.000Z',
      claimExpiresAt: '2026-08-02T12:05:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(renewBatchFinalizationClaim(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      claimId: 'worker-a',
      renewedAt: '2026-08-02T12:04:00.000Z',
      claimExpiresAt: '2026-08-02T12:10:00.000Z'
    })).toMatchObject({ kind: 'renewed', batch: { finalizationClaimExpiresAt: '2026-08-02T12:10:00.000Z' } });
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'worker-b',
      claimedAt: '2026-08-02T12:06:00.000Z',
      claimExpiresAt: '2026-08-02T12:11:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'already_claimed', batch: { finalizationClaimId: 'worker-a' } });
    expect(renewBatchFinalizationClaim(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      claimId: 'worker-b',
      renewedAt: '2026-08-02T12:06:00.000Z',
      claimExpiresAt: '2026-08-02T12:11:00.000Z'
    })).toMatchObject({ kind: 'claim_lost' });
  });

  it('increments the generation for manual finalization and makes the prior job harmless', async () => {
    const { db } = await isolatedStore();
    createBatch(db, uploadBatch());
    appendBatchFile(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      file: stagedFile('message-1', 'media-1'),
      acceptedAt: '2026-08-02T12:01:00.000Z',
      autoFinalizeAt: '2026-08-02T12:31:00.000Z'
    });

    const requested = requestBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      requestedAt: '2026-08-02T12:05:00.000Z'
    });
    expect(requested).toMatchObject({ kind: 'queued', batch: { deadlineGeneration: 3, autoFinalizeAt: '2026-08-02T12:05:00.000Z' } });
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 2,
      claimId: 'old-job',
      claimedAt: '2026-08-02T12:31:00.000Z',
      claimExpiresAt: '2026-08-02T12:36:00.000Z'
    })).toMatchObject({ kind: 'stale_deadline' });
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 3,
      claimId: 'manual-job',
      claimedAt: '2026-08-02T12:05:00.000Z',
      claimExpiresAt: '2026-08-02T12:10:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
  });

  it('claims an announcement once and records its terminal delivery atomically', async () => {
    const { db } = await isolatedStore();
    saveAlbumAnnouncement(db, {
      id: 'announcement-1',
      dedupeKey: 'event:1',
      scopeId: 'scope-1',
      albumName: 'Album',
      siteLabel: 'gallery.example',
      userDisplayName: 'Actor',
      files: [{ imageId: 1, sha256: 'a'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }],
      observedAt: '2026-08-02T12:00:00.000Z',
      announceAt: '2026-08-02T13:00:00.000Z',
      status: 'pending'
    });
    expect(claimAlbumAnnouncement(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-1',
      claimId: 'announcer-a',
      claimedAt: '2026-08-02T13:00:00.000Z',
      claimExpiresAt: '2026-08-02T13:05:00.000Z'
    })).toMatchObject({ kind: 'claimed', announcement: { claimId: 'announcer-a', version: 2 } });
    expect(claimAlbumAnnouncement(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-1',
      claimId: 'announcer-b',
      claimedAt: '2026-08-02T13:01:00.000Z',
      claimExpiresAt: '2026-08-02T13:06:00.000Z'
    })).toMatchObject({ kind: 'already_claimed' });
    expect(completeAlbumAnnouncement(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-1',
      claimId: 'announcer-a',
      status: 'announced',
      completedAt: '2026-08-02T13:02:00.000Z'
    })).toMatchObject({ status: 'announced', announcedAt: '2026-08-02T13:02:00.000Z', version: 3 });
  });

  it('rejects announcement files without an immutable Piwigo image ID', async () => {
    const { db } = await isolatedStore();
    expect(() => saveAlbumAnnouncement(db, {
      id: 'announcement-unstable',
      dedupeKey: 'event:unstable',
      scopeId: 'scope-1',
      albumName: 'Album',
      siteLabel: 'gallery.example',
      userDisplayName: 'Actor',
      files: [{ fileId: 'file-1', sha256: 'a'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }],
      observedAt: '2026-08-02T12:00:00.000Z',
      announceAt: '2026-08-02T13:00:00.000Z',
      status: 'pending'
    })).toThrow('positive immutable Piwigo image ID');
  });

  it('requires and persists a lowercase SHA-256 digest for announcement files', async () => {
    const { db } = await isolatedStore();
    const base = {
      id: 'announcement-digest',
      dedupeKey: 'event:digest',
      scopeId: 'scope-1',
      albumName: 'Album',
      siteLabel: 'gallery.example',
      userDisplayName: 'Actor',
      observedAt: '2026-08-02T12:00:00.000Z',
      announceAt: '2026-08-02T13:00:00.000Z',
      status: 'pending' as const
    };
    expect(() => saveAlbumAnnouncement(db, {
      ...base,
      files: [{ imageId: 1, filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).toThrow('lowercase SHA-256 digest');
    expect(() => saveAlbumAnnouncement(db, {
      ...base,
      files: [{ imageId: 1, sha256: 'A'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).toThrow('lowercase SHA-256 digest');

    saveAlbumAnnouncement(db, {
      ...base,
      files: [{ imageId: 1, sha256: 'a'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    });
    expect(getAlbumAnnouncement(db, 'scope-1', base.id)).toMatchObject({
      files: [{ imageId: 1, sha256: 'a'.repeat(64) }]
    });
  });

  it('renews announcement leases and persists each media delivery transition', async () => {
    const { db } = await isolatedStore();
    saveAlbumAnnouncement(db, {
      id: 'announcement-progress',
      dedupeKey: 'event:progress',
      scopeId: 'scope-1',
      albumName: 'Album',
      siteLabel: 'gallery.example',
      userDisplayName: 'Actor',
      files: [{ imageId: 1, sha256: 'a'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }],
      observedAt: '2026-08-02T12:00:00.000Z',
      announceAt: '2026-08-02T13:00:00.000Z',
      status: 'pending'
    });
    expect(claimAlbumAnnouncement(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-progress',
      claimId: 'announcer-a',
      claimedAt: '2026-08-02T13:00:00.000Z',
      claimExpiresAt: '2026-08-02T13:05:00.000Z'
    })).toMatchObject({ kind: 'claimed' });
    expect(renewAlbumAnnouncementClaim(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-progress',
      claimId: 'announcer-a',
      claimExpiresAt: '2026-08-02T13:10:00.000Z'
    })).toMatchObject({ kind: 'renewed', announcement: { claimExpiresAt: '2026-08-02T13:10:00.000Z' } });
    expect(beginAlbumAnnouncementFileDelivery(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-progress',
      claimId: 'announcer-a',
      position: 0,
      startedAt: '2026-08-02T13:01:00.000Z'
    })).toMatchObject({
      kind: 'dispatching',
      file: { position: 0, deliveryStatus: 'dispatching', deliveryClaimId: 'announcer-a' }
    });
    expect(completeAlbumAnnouncementFileDelivery(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-progress',
      claimId: 'announcer-a',
      position: 0,
      deliveredAt: '2026-08-02T13:02:00.000Z'
    })).toMatchObject({
      kind: 'delivered',
      file: { position: 0, deliveryStatus: 'delivered', deliveredAt: '2026-08-02T13:02:00.000Z' }
    });
    expect(renewAlbumAnnouncementClaim(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-progress',
      claimId: 'announcer-b',
      claimExpiresAt: '2026-08-02T13:20:00.000Z'
    })).toMatchObject({ kind: 'claim_lost' });
  });

  it('persists bounded upload retry state without replacing the remote attempt ID', async () => {
    const { db } = await isolatedStore();
    createBatch(db, { ...uploadBatch(), files: [stagedFile('message-1', 'media-1')] });
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'worker-a',
      claimedAt: '2026-08-02T13:00:00.000Z',
      claimExpiresAt: '2026-08-02T14:00:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    const attemptId = 'v4:upload-attempt-0001';
    expect(beginBatchFileUpload(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      messageId: 'message-1',
      claimId: 'worker-a',
      attemptId,
      startedAt: '2026-08-02T13:00:01.000Z'
    })).toMatchObject({ kind: 'uploading', file: { uploadAttemptId: attemptId } });
    expect(recordBatchFileUploadFailure(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      messageId: 'message-1',
      claimId: 'worker-a',
      attemptId,
      failedAt: '2026-08-02T13:00:02.000Z',
      error: 'timeout',
      retryAt: '2026-08-02T13:00:32.000Z'
    })).toMatchObject({
      kind: 'recorded',
      batch: { status: 'finalizing' },
      file: {
        uploadAttemptId: attemptId,
        uploadRetryCount: 1,
        uploadNextRetryAt: '2026-08-02T13:00:32.000Z',
        uploadLastError: 'timeout'
      }
    });
    expect(getBatch(db, 'scope-1', 'batch-1')).not.toHaveProperty('finalizationClaimId');
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'worker-b',
      claimedAt: '2026-08-02T13:00:32.000Z',
      claimExpiresAt: '2026-08-02T14:00:32.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(recordBatchFileUploadFailure(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      messageId: 'message-1',
      claimId: 'worker-b',
      attemptId,
      failedAt: '2026-08-02T13:00:33.000Z',
      error: 'timeout again'
    })).toMatchObject({
      kind: 'recorded',
      batch: { finalizationClaimId: 'worker-b' },
      file: {
        uploadAttemptId: attemptId,
        uploadRetryCount: 2,
        uploadLastError: 'timeout again'
      }
    });
    expect(getBatch(db, 'scope-1', 'batch-1')?.files[0]).not.toHaveProperty('uploadNextRetryAt');
  });

  it('contains no removed link, OTP, or legacy-import tables after subject cutover', async () => {
    const { db } = await isolatedStore();
    expect(db.all<{ name: string }>(
      `SELECT name FROM sqlite_schema
        WHERE type = 'table' AND name IN (
          'gallery_link_requests',
          'gallery_link_request_scopes',
          'gallery_registration_otps',
          'gallery_legacy_imports'
        )`
    )).toEqual([]);
  });

  async function temporaryRoot(): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-store-'));
    roots.push(root);
    return root;
  }

  async function isolatedStore() {
    return openStore(await temporaryRoot(), 'account-a');
  }

  async function openStore(rootDir: string, whatsAppAccountId: string) {
    const options = {
      rootDir,
      whatsAppAccountId,
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    };
    await migratePluginDatabases(options);
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    return { registry, db: galleryDatabase(registry) };
  }
});

function uploadDraft() {
  return {
    flowSessionId: 'flow-1',
    flowType: 'official.piwigo-gallery.upload.v1',
    scopeId: 'scope-1',
    groupId: 'group-record-1',
    groupWid: 'target@g.us',
    chatId: 'target@g.us',
    collectionChatId: 'target@g.us',
    actorWid: 'actor@c.us',
    actorIdentityId: 'identity-1',
    topomareUserId: '0198b63a-c716-7ced-a969-7e11f03a9085',
    piwigoUserId: 17,
    actorLabel: 'Actor',
    acceptedExtensions: ['jpg', 'png'],
    maxFileBytes: 10_000_000,
    autoFinalizeMinutes: 30,
    createdAt: '2026-08-02T12:00:00.000Z'
  };
}

function uploadBatch(): NewGalleryUploadBatch {
  return {
    id: 'batch-1',
    status: 'collecting',
    scopeId: 'scope-1',
    groupId: 'group-record-1',
    groupWid: 'target@g.us',
    chatId: 'target@g.us',
    collectionChatId: 'target@g.us',
    actorWid: 'actor@c.us',
    actorIdentityId: 'identity-1',
    topomareUserId: '0198b63a-c716-7ced-a969-7e11f03a9085',
    piwigoUserId: 17,
    actorLabel: 'Actor',
    albumSource: { kind: 'manual' },
    onde: 'Sintra',
    quando: '2026-08-02',
    withUserIds: [10],
    acceptedExtensions: ['jpg'],
    maxFileBytes: 10_000_000,
    autoFinalizeMinutes: 30,
    files: [],
    createdAt: '2026-08-02T12:00:00.000Z',
    updatedAt: '2026-08-02T12:00:00.000Z',
    autoFinalizeAt: '2026-08-02T12:30:00.000Z'
  };
}

function stagedFile(messageId: string, mediaId: string) {
  return {
    mediaId,
    messageId,
    filename: `${messageId}.jpg`,
    mimeType: 'image/jpeg',
    sizeBytes: 100,
    status: 'staged' as const
  };
}
