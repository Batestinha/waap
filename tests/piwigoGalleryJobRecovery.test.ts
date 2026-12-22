import { bindHostPluginJobs } from './platform/plugins/official/testUtils';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseRegistry
} from './fixtures/historicalDatabase';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginAction } from '../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/actions';
import type { PluginJobEvent } from '../.cache/official-plugin-tests/piwigo-gallery/src/runtime';
import { createPiwigoGalleryHooks } from '../.cache/official-plugin-tests/piwigo-gallery/src/hooks';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import {
  PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
  PIWIGO_GALLERY_FINALIZE_JOB,
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL,
  piwigoGalleryDatabases
} from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import { piwigoGalleryMessages } from '../.cache/official-plugin-tests/piwigo-gallery/src/messages';
import {
  appendBatchFile,
  beginBatchFileUpload,
  claimAlbumAnnouncement,
  claimBatchFinalization,
  completeAlbumAnnouncement,
  completeBatchFinalization,
  createBatch,
  galleryDatabase,
  getAlbumAnnouncement,
  getBatch,
  renewAlbumAnnouncementClaim,
  renewBatchFinalizationClaim,
  saveAlbumAnnouncement,
  type NewGalleryUploadBatch
} from '../.cache/official-plugin-tests/piwigo-gallery/src/store';
import { HistoricalPluginDataStore as MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { identityAddressResolution } from './identityAddressTestDouble';
import { OidcClientCredentialsTokenProvider } from '../.cache/official-plugin-tests/piwigo-gallery/node_modules/@wabs/plugin-sdk/dist/client-credentials';
import { FederatedTopomareGalleryPrincipalResolver } from '../.cache/official-plugin-tests/piwigo-gallery/src/topomarePrincipal';
import { PiwigoGalleryClient } from '../.cache/official-plugin-tests/piwigo-gallery/src/piwigoClient';

const PHOTO_SHA256 = createHash('sha256').update('photo').digest('hex');
const NOW = new Date('2026-08-03T12:00:00.000Z');

describe('Piwigo gallery worker recovery', () => {
  let databaseRoot: string;
  let databases: PluginDatabaseRegistry;
  let db: PluginDatabase;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    databaseRoot = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-job-recovery-'));
    const options = {
      rootDir: databaseRoot,
      whatsAppAccountId: 'account-1',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    };
    await migratePluginDatabases(options);
    databases = createPluginDatabaseRegistry(options);
    db = galleryDatabase(databases);
    vi.spyOn(OidcClientCredentialsTokenProvider.prototype, 'accessToken')
      .mockResolvedValue('service-token');
    vi.spyOn(FederatedTopomareGalleryPrincipalResolver.prototype, 'resolveForIdentity')
      .mockResolvedValue({
        topomareUserId: '0198b63a-c716-7ced-a969-7e11f03a9085',
        wabpProviderNamespace: 'wabp-production',
        wabpIdentityId: 'identity-actor'
      });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    databases.closeAll();
    await rm(databaseRoot, { recursive: true, force: true });
  });

  it('repairs a lost current deadline enqueue when a stale generation job runs', async () => {
    createBatch(db, uploadBatch());
    const appended = appendBatchFile(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      file: stagedFile(),
      acceptedAt: '2026-08-03T11:40:00.000Z',
      autoFinalizeAt: '2026-08-03T12:10:00.000Z'
    });
    expect(appended).toMatchObject({ kind: 'appended', batch: { deadlineGeneration: 2 } });

    const { hooks, queueAdd } = createHooks(databases);
    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1 }
    )));
    const recovery = actions.find((action) => action.type === 'plugin.enqueueJob');

    expect(recovery).toMatchObject({
      type: 'plugin.enqueueJob',
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      runAt: new Date('2026-08-03T12:10:00.000Z'),
      abortBatchOnFailure: true,
      payload: {
        batchId: 'batch-1',
        deadlineGeneration: 2,
        recoveryReason: 'stale-deadline',
        sourceDeadlineGeneration: 1
      }
    });
    expect(recovery && 'dedupeKey' in recovery ? recovery.dedupeKey : undefined)
      .toBe(`${PIWIGO_GALLERY_FINALIZE_JOB}:batch-1:2:recovery:stale-deadline:1`);
    expect(recovery && 'dedupeKey' in recovery ? recovery.dedupeKey : undefined)
      .not.toBe(`${PIWIGO_GALLERY_FINALIZE_JOB}:batch-1:2`);
    expect(getBatch(db, 'scope-1', 'batch-1')).toMatchObject({ status: 'collecting', deadlineGeneration: 2 });
    expect(queueAdd).toHaveBeenCalledOnce();
    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          jobName: PIWIGO_GALLERY_FINALIZE_JOB,
          payload: { batchId: 'batch-1', deadlineGeneration: 2 }
        })
      }),
      expect.objectContaining({
        delay: 10 * 60_000
      })
    );
  });

  it('repairs an active batch claim with a claim-bound job at lease expiry', async () => {
    createBatch(db, uploadBatch());
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'worker-a',
      claimedAt: '2026-08-03T11:55:00.000Z',
      claimExpiresAt: '2026-08-03T12:10:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    const { hooks, queueAdd } = createHooks(databases);

    expect(await hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    ))).toBeUndefined();

    expect(queueAdd).toHaveBeenCalledWith(
      'plugin.job',
      {
        type: 'plugin.job',
        payload: {
          pluginId: PIWIGO_GALLERY_PLUGIN_ID,
          jobName: PIWIGO_GALLERY_FINALIZE_JOB,
          unitId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'target@g.us',
          payload: {
            batchId: 'batch-1',
            deadlineGeneration: 1,
            recoveryClaimId: 'worker-a'
          }
        }
      },
      expect.objectContaining({
        delay: 10 * 60_000,
        jobId: expect.stringContaining('claim-recovery:worker-a')
      })
    );
    const activeJobDedupe = `${PIWIGO_GALLERY_FINALIZE_JOB}:batch-1:1`;
    const recoveryJobId = queueAdd.mock.calls
      .map((call) => call[2]?.jobId)
      .find((jobId) => jobId?.includes('claim-recovery'));
    expect(recoveryJobId).not.toBe(activeJobDedupe);

    expect(renewBatchFinalizationClaim(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      claimId: 'worker-a',
      renewedAt: NOW.toISOString(),
      claimExpiresAt: '2026-08-03T12:20:00.000Z'
    })).toMatchObject({ kind: 'renewed' });
    queueAdd.mockClear();
    await hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    ));
    const renewedRecoveryJobId = queueAdd.mock.calls
      .map((call) => call[2]?.jobId)
      .find((jobId) => jobId?.includes('claim-recovery'));
    expect(renewedRecoveryJobId).toBeDefined();
    expect(renewedRecoveryJobId).not.toBe(recoveryJobId);
  });

  it('keeps announcements pending until the ordered completion phase acknowledges the claim', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain('topomare.gallery.downloadAnnouncementMedia');
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('image_id')).toBe('10');
      expect(body.get('expected_sha256')).toBe(PHOTO_SHA256);
      expect(body.has('download_token')).toBe(false);
      expect(body.has('file_id')).toBe(false);
      expect(getAlbumAnnouncement(db, 'scope-1', 'announcement-1')).toMatchObject({
        status: 'pending',
        files: [expect.objectContaining({
          imageId: 10,
          deliveryStatus: 'dispatching',
          deliveryClaimId: expect.any(String)
        })]
      });
      return new Response(JSON.stringify({
        stat: 'ok',
        result: announcementDownloadPayload()
      }));
    }));
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'changed-after-callback@g.us'
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1', announcementGroupWid: 'payload-drift@g.us' },
      { groupWid: 'job-drift@g.us' }
    )));
    const beforeAcknowledgement = getAlbumAnnouncement(db, 'scope-1', 'announcement-1');

    expect(beforeAcknowledgement).toMatchObject({
      status: 'pending',
      claimId: expect.any(String),
      claimExpiresAt: '2026-08-03T12:15:00.000Z'
    });
    expect(actions).toHaveLength(3);
    expect(actions[0]).toMatchObject({
      type: 'plugin.enqueueJob',
      runAt: new Date('2026-08-03T12:15:00.000Z'),
      abortBatchOnFailure: true,
      payload: {
        announcementId: 'announcement-1',
        recoveryClaimId: beforeAcknowledgement?.claimId
      }
    });
    expect(actions[1]).toMatchObject({
      type: 'message.sendMedia',
      chatId: 'announcements@g.us',
      waitUntilMsgSent: true,
      abortBatchOnFailure: true,
      idempotencyKey: 'album-announcement:scope-1:announcement-1:file:0'
    });
    expect(actions[2]).toMatchObject({
      type: 'plugin.enqueueJob',
      abortBatchOnFailure: true,
      payload: {
        announcementId: 'announcement-1',
        phase: 'file-delivered',
        claimId: beforeAcknowledgement?.claimId,
        position: 0,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    expect(pluginJobDedupe(actions[0])).not.toBe(`${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:announcement-1`);
    expect(pluginJobDedupe(actions[2])).not.toBe(pluginJobDedupe(actions[0]));

    const completionPayload = actions[2]?.type === 'plugin.enqueueJob' ? actions[2].payload : undefined;
    await hooks.onPluginJob?.(job(PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB, completionPayload));

    const acknowledged = getAlbumAnnouncement(db, 'scope-1', 'announcement-1');
    expect(acknowledged).toMatchObject({
      status: 'announced',
      announcedAt: NOW.toISOString(),
      files: [expect.objectContaining({
        position: 0,
        deliveryStatus: 'delivered',
        deliveredAt: NOW.toISOString()
      })]
    });
    expect(acknowledged).not.toHaveProperty('claimId');
    expect(acknowledged).not.toHaveProperty('claimExpiresAt');
  });

  it('fails a legacy pending announcement without a digest before downloading media', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    db.run(
      'UPDATE gallery_album_announcement_files SET sha256 = NULL WHERE announcement_id = ?',
      'announcement-1'
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' },
      { groupWid: 'announcements@g.us' }
    )));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getAlbumAnnouncement(db, 'scope-1', 'announcement-1')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('SHA-256')
    });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.announce.failed',
      metadataJson: expect.objectContaining({ reason: expect.stringContaining('SHA-256') })
    }));
  });

  it('durably retries transient Piwigo downloads with unique jobs and fails after the bound', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'changed-after-callback@g.us'
    });
    let payload: unknown = { announcementId: 'announcement-1' };
    const retryKeys: string[] = [];

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const actions = await hookActions(hooks.onPluginJob?.(job(
        PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
        payload,
        { groupWid: 'job-drift@g.us', runAt: new Date() }
      )));
      const stored = getAlbumAnnouncement(db, 'scope-1', 'announcement-1');
      expect(stored?.downloadRetryCount).toBe(attempt);
      expect(stored?.downloadLastError).toBe(
        'Piwigo request failed for topomare.gallery.downloadAnnouncementMedia.'
      );

      if (attempt < 4) {
        const retry = actions.find((action) => action.type === 'plugin.enqueueJob');
        expect(stored).toMatchObject({
          status: 'pending',
          downloadNextRetryAt: expect.any(String),
          files: [expect.objectContaining({ deliveryStatus: 'pending' })]
        });
        expect(stored).not.toHaveProperty('claimId');
        expect(retry).toMatchObject({
          type: 'plugin.enqueueJob',
          runAt: new Date(stored!.downloadNextRetryAt!),
          abortBatchOnFailure: true,
          payload: expect.objectContaining({
            announcementId: 'announcement-1',
            recoveryReason: 'download-retry',
            retryCount: attempt,
            position: 0,
            sourceClaimId: expect.any(String)
          })
        });
        const retryKey = pluginJobDedupe(retry)!;
        expect(retryKey).not.toBe(`${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:announcement-1`);
        retryKeys.push(retryKey);
        payload = retry?.type === 'plugin.enqueueJob' ? retry.payload : undefined;
        vi.setSystemTime(new Date(stored!.downloadNextRetryAt!));
      } else {
        expect(stored).toMatchObject({
          status: 'failed',
          error: 'Piwigo request failed for topomare.gallery.downloadAnnouncementMedia.'
        });
        expect(stored).not.toHaveProperty('downloadNextRetryAt');
        expect(actions).toEqual([
          expect.objectContaining({
            type: 'audit.record',
            action: 'piwigo-gallery.announce.failed',
            metadataJson: expect.objectContaining({ retryCount: 4 })
          })
        ]);
      }
    }

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(new Set(retryKeys).size).toBe(3);
  });

  it('retries a transient Piwigo error code returned inside HTTP 200', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      stat: 'fail',
      err: 503,
      message: 'Piwigo temporarily unavailable'
    }))));
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' }
    )));

    const stored = getAlbumAnnouncement(db, 'scope-1', 'announcement-1');
    expect(stored).toMatchObject({
      status: 'pending',
      downloadRetryCount: 1,
      downloadLastError: 'Piwigo temporarily unavailable',
      downloadNextRetryAt: expect.any(String)
    });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'plugin.enqueueJob',
      runAt: new Date(stored!.downloadNextRetryAt!),
      payload: expect.objectContaining({
        announcementId: 'announcement-1',
        recoveryReason: 'download-retry',
        retryCount: 1
      })
    }));
  });

  it('terminalizes a definitive Piwigo download rejection without retrying', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      stat: 'fail',
      err: 404,
      message: 'Image not found'
    }))));
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' }
    )));

    expect(getAlbumAnnouncement(db, 'scope-1', 'announcement-1')).toMatchObject({
      status: 'failed',
      error: 'Image not found',
      downloadRetryCount: 0
    });
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'piwigo-gallery.announce.failed',
        metadataJson: expect.objectContaining({ reason: 'Image not found' })
      })
    ]);
  });

  it('skips a captured announcement target that no longer belongs to the scope', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    }, {
      coveredGroupsForScope: vi.fn(async () => [{
        scopeId: 'scope-1',
        groupId: 'remaining-group',
        groupWid: 'remaining@g.us',
        managementMode: 'MANAGE'
      }])
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' },
      { groupWid: 'announcements@g.us' }
    )));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getAlbumAnnouncement(db, 'scope-1', 'announcement-1')).toMatchObject({
      status: 'skipped',
      announcementGroupWid: 'announcements@g.us',
      error: 'The captured announcement group no longer belongs to this scope.'
    });
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'piwigo-gallery.announce.skipped',
        metadataJson: expect.objectContaining({ reason: 'captured target no longer belongs to scope' })
      })
    ]);
  });

  it('makes a not-yet-due announcement recovery enqueue failure job-fatal', async () => {
    saveAlbumAnnouncement(db, {
      ...albumAnnouncement(),
      announceAt: '2026-08-03T12:30:00.000Z'
    });
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' },
      { groupWid: 'announcements@g.us' }
    )));

    expect(actions).toEqual([
      expect.objectContaining({
        type: 'plugin.enqueueJob',
        runAt: new Date('2026-08-03T12:30:00.000Z'),
        abortBatchOnFailure: true
      })
    ]);
  });

  it('reuses the deterministic WhatsApp message key when an unacknowledged file dispatch is recovered', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: announcementDownloadPayload()
    }))));
    const { hooks } = createHooks(databases, {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    });
    const first = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' },
      { groupWid: 'announcements@g.us' }
    )));
    const firstSend = first.find((action) => action.type === 'message.sendMedia');
    const firstClaimId = getAlbumAnnouncement(db, 'scope-1', 'announcement-1')?.claimId;
    expect(firstSend).toMatchObject({
      type: 'message.sendMedia',
      idempotencyKey: 'album-announcement:scope-1:announcement-1:file:0'
    });

    vi.setSystemTime(new Date('2026-08-03T12:16:00.000Z'));
    const recovered = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1', recoveryClaimId: firstClaimId },
      { groupWid: 'announcements@g.us', runAt: new Date('2026-08-03T12:16:00.000Z') }
    )));
    const recoveredSend = recovered.find((action) => action.type === 'message.sendMedia');
    const recoveredAnnouncement = getAlbumAnnouncement(db, 'scope-1', 'announcement-1');

    expect(recoveredSend).toMatchObject({
      type: 'message.sendMedia',
      idempotencyKey: firstSend?.type === 'message.sendMedia' ? firstSend.idempotencyKey : undefined
    });
    expect(recoveredAnnouncement?.claimId).not.toBe(firstClaimId);
    expect(recoveredAnnouncement).toMatchObject({
      status: 'pending',
      claimId: expect.any(String),
      files: [expect.objectContaining({
        position: 0,
        deliveryStatus: 'dispatching',
        deliveryClaimId: recoveredAnnouncement?.claimId
      })]
    });
  });

  it('repairs active announcement leases and never reschedules terminal records', async () => {
    saveAlbumAnnouncement(db, albumAnnouncement());
    expect(claimAlbumAnnouncement(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-1',
      claimId: 'announcement-worker-a',
      claimedAt: '2026-08-03T11:55:00.000Z',
      claimExpiresAt: '2026-08-03T12:10:00.000Z'
    })).toMatchObject({ kind: 'claimed' });
    const { hooks, queueAdd } = createHooks(databases);

    const recovery = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' }
    )));
    expect(recovery).toEqual([
      expect.objectContaining({
        type: 'plugin.enqueueJob',
        runAt: new Date('2026-08-03T12:10:00.000Z'),
        payload: {
          announcementId: 'announcement-1',
          recoveryClaimId: 'announcement-worker-a'
        },
        abortBatchOnFailure: true
      })
    ]);
    expect(pluginJobDedupe(recovery[0])).toContain('claim-recovery:announcement-worker-a');
    const firstRecoveryDedupe = pluginJobDedupe(recovery[0]);
    expect(renewAlbumAnnouncementClaim(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-1',
      claimId: 'announcement-worker-a',
      claimExpiresAt: '2026-08-03T12:20:00.000Z'
    })).toMatchObject({ kind: 'renewed' });
    const renewedRecovery = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1' }
    )));
    expect(pluginJobDedupe(renewedRecovery[0])).not.toBe(firstRecoveryDedupe);

    completeAlbumAnnouncement(db, {
      scopeId: 'scope-1',
      announcementId: 'announcement-1',
      claimId: 'announcement-worker-a',
      status: 'announced',
      completedAt: NOW.toISOString()
    });
    expect(await hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      { announcementId: 'announcement-1', recoveryClaimId: 'announcement-worker-a' }
    ))).toBeUndefined();

    createBatch(db, { ...uploadBatch(), id: 'batch-terminal' });
    const claimed = claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-terminal',
      deadlineGeneration: 1,
      claimId: 'terminal-worker',
      claimedAt: '2026-08-03T11:55:00.000Z',
      claimExpiresAt: '2026-08-03T12:10:00.000Z',
      forced: true
    });
    expect(claimed).toMatchObject({ kind: 'claimed' });
    completeBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-terminal',
      claimId: 'terminal-worker',
      status: 'expired',
      completedAt: NOW.toISOString()
    });
    queueAdd.mockClear();

    expect(await hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-terminal', deadlineGeneration: 1 }
    ))).toBeUndefined();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('fails safely without replay when Piwigo does not advertise upload idempotency', async () => {
    createBatch(db, { ...uploadBatch(), files: [stagedFile()] });
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'crashed-worker',
      claimedAt: '2026-08-03T10:00:00.000Z',
      claimExpiresAt: '2026-08-03T11:00:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(beginBatchFileUpload(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      messageId: 'message-1',
      claimId: 'crashed-worker',
      attemptId: 'v4:remote-attempt-1',
      startedAt: '2026-08-03T10:01:00.000Z'
    })).toMatchObject({ kind: 'uploading' });
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight').mockResolvedValue({
      releaseReady: true,
      capabilities: { subjectUploadIdempotencyVersion: 3 }
    } as never);
    vi.spyOn(PiwigoGalleryClient.prototype, 'people').mockResolvedValue(subjectPeople());
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const deleteMedia = vi.fn(async () => undefined);
    const { hooks } = createHooks(databases, { enabled: true }, {
      mediaStore: {
        read: vi.fn(async () => ({
          media: { id: 'media-1', filename: 'photo.jpg', mimeType: 'image/jpeg' },
          buffer: Buffer.from('photo')
        })),
        delete: deleteMedia,
        stageMessage: vi.fn()
      }
    });

    const actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    )));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(deleteMedia).toHaveBeenCalledWith('media-1');
    expect(getBatch(db, 'scope-1', 'batch-1')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('did not advertise upload idempotency'),
      files: [expect.objectContaining({
        status: 'uploading',
        uploadAttemptId: 'v4:remote-attempt-1',
        cleanupCompletedAt: NOW.toISOString()
      })]
    });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.finalize.failed',
      metadataJson: expect.objectContaining({ reason: expect.stringContaining('did not advertise upload idempotency') })
    }));
  });

  it('does not claim or mutate a pending batch when release preflight fails', async () => {
    createBatch(db, { ...uploadBatch(), files: [stagedFile()] });
    const before = getBatch(db, 'scope-1', 'batch-1');
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight')
      .mockRejectedValue(new Error('release is not ready'));
    const mediaRead = vi.fn();
    const { hooks } = createHooks(databases, { enabled: true }, {
      mediaStore: {
        read: mediaRead,
        delete: vi.fn(),
        stageMessage: vi.fn()
      }
    });

    await expect(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    ))).rejects.toThrow('Piwigo Gallery release preflight failed');

    expect(mediaRead).not.toHaveBeenCalled();
    expect(getBatch(db, 'scope-1', 'batch-1')).toEqual(before);
  });

  it('retries an ambiguous timeout with the same durable upload key and no new attempt', async () => {
    createBatch(db, { ...uploadBatch(), files: [stagedFile()] });
    const uploadKeys: string[] = [];
    let uploadCalls = 0;
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight').mockResolvedValue(releaseReadyStatus());
    vi.spyOn(PiwigoGalleryClient.prototype, 'people').mockResolvedValue(subjectPeople());
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.uploadForSubject') {
        uploadCalls += 1;
        const uploadKey = String((init?.body as FormData).get('idempotency_key'));
        uploadKeys.push(uploadKey);
        if (uploadCalls === 1) {
          throw new DOMException('request timed out', 'AbortError');
        }
        return new Response(JSON.stringify({
          stat: 'ok',
          result: subjectUploadPayload(uploadKey)
        }));
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));
    const deleteMedia = vi.fn(async () => undefined);
    const { hooks } = createHooks(databases, { enabled: true }, {
      mediaStore: {
        read: vi.fn(async () => ({
          media: { id: 'media-1', filename: 'photo.jpg', mimeType: 'image/jpeg' },
          buffer: Buffer.from('photo')
        })),
        delete: deleteMedia,
        stageMessage: vi.fn()
      }
    });

    const firstActions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    )));
    const afterTimeout = getBatch(db, 'scope-1', 'batch-1');
    const retry = firstActions.find((action) => action.type === 'plugin.enqueueJob');
    expect(afterTimeout).toMatchObject({
      status: 'finalizing',
      files: [expect.objectContaining({
        status: 'uploading',
        uploadAttemptId: expect.stringMatching(/^v4:[A-Za-z0-9][A-Za-z0-9._:-]{12,123}$/),
        uploadRetryCount: 1,
        uploadNextRetryAt: '2026-08-03T12:00:30.000Z',
        uploadLastError: 'Piwigo request failed for topomare.gallery.uploadForSubject.'
      })]
    });
    expect(afterTimeout).not.toHaveProperty('finalizationClaimId');
    expect(retry).toMatchObject({
      type: 'plugin.enqueueJob',
      runAt: new Date('2026-08-03T12:00:30.000Z'),
      abortBatchOnFailure: true,
      payload: expect.objectContaining({
        batchId: 'batch-1',
        uploadRetryAttemptId: afterTimeout?.files[0]?.uploadAttemptId,
        uploadRetryCount: 1
      })
    });
    expect(deleteMedia).not.toHaveBeenCalled();

    const earlyActions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      retry?.type === 'plugin.enqueueJob' ? retry.payload : undefined
    )));
    const earlyRetry = earlyActions.find((action) => action.type === 'plugin.enqueueJob');
    expect(earlyRetry).toMatchObject({
      type: 'plugin.enqueueJob',
      runAt: new Date('2026-08-03T12:00:30.000Z'),
      payload: retry?.type === 'plugin.enqueueJob' ? retry.payload : undefined
    });
    expect(pluginJobDedupe(earlyRetry)).toMatch(/:early-reschedule:/);
    expect(pluginJobDedupe(earlyRetry)).not.toBe(pluginJobDedupe(retry));
    expect(uploadCalls).toBe(1);
    expect(getBatch(db, 'scope-1', 'batch-1')).not.toHaveProperty('finalizationClaimId');

    vi.setSystemTime(new Date('2026-08-03T12:00:30.000Z'));
    await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      earlyRetry?.type === 'plugin.enqueueJob' ? earlyRetry.payload : undefined,
      { runAt: new Date('2026-08-03T12:00:30.000Z') }
    )));

    expect(uploadKeys).toHaveLength(2);
    expect(new Set(uploadKeys)).toEqual(new Set([afterTimeout?.files[0]?.uploadAttemptId]));
    expect(getBatch(db, 'scope-1', 'batch-1')).toMatchObject({
      status: 'completed',
      files: [expect.objectContaining({
        status: 'uploaded',
        uploadAttemptId: afterTimeout?.files[0]?.uploadAttemptId,
        uploadRetryCount: 1,
        imageId: 42,
        cleanupCompletedAt: '2026-08-03T12:00:30.000Z'
      })]
    });
    expect(deleteMedia).toHaveBeenCalledOnce();
  });

  it('retries a transient Piwigo album lock and bounds same-key ambiguous upload retries', async () => {
    createBatch(db, { ...uploadBatch(), files: [stagedFile()] });
    const uploadKeys: string[] = [];
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight').mockResolvedValue(releaseReadyStatus());
    vi.spyOn(PiwigoGalleryClient.prototype, 'people').mockResolvedValue(subjectPeople());
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.uploadForSubject') {
        uploadKeys.push(String((init?.body as FormData).get('idempotency_key')));
        if (uploadKeys.length === 1) {
          return new Response(JSON.stringify({
            stat: 'fail',
            err: 423,
            message: 'Another upload is resolving this album'
          }));
        }
        throw new TypeError('connection reset after upload');
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));
    const deleteMedia = vi.fn(async () => undefined);
    const { hooks } = createHooks(databases, { enabled: true }, {
      mediaStore: {
        read: vi.fn(async () => ({
          media: { id: 'media-1', filename: 'photo.jpg', mimeType: 'image/jpeg' },
          buffer: Buffer.from('photo')
        })),
        delete: deleteMedia,
        stageMessage: vi.fn()
      }
    });

    let actions = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    )));
    while (getBatch(db, 'scope-1', 'batch-1')?.status === 'finalizing') {
      const retry = actions.find((action) => action.type === 'plugin.enqueueJob');
      const retryAt = getBatch(db, 'scope-1', 'batch-1')?.files[0]?.uploadNextRetryAt;
      expect(retry?.type).toBe('plugin.enqueueJob');
      expect(retryAt).toBeDefined();
      vi.setSystemTime(new Date(retryAt!));
      actions = await hookActions(hooks.onPluginJob?.(job(
        PIWIGO_GALLERY_FINALIZE_JOB,
        retry?.type === 'plugin.enqueueJob' ? retry.payload : undefined,
        { runAt: new Date(retryAt!) }
      )));
    }

    const terminal = getBatch(db, 'scope-1', 'batch-1');
    expect(uploadKeys).toHaveLength(4);
    expect(new Set(uploadKeys).size).toBe(1);
    expect(terminal).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('remained ambiguous after 4 attempts'),
      files: [expect.objectContaining({
        status: 'uploading',
        uploadAttemptId: uploadKeys[0],
        uploadRetryCount: 4,
        uploadLastError: 'Piwigo request failed for topomare.gallery.uploadForSubject.',
        cleanupCompletedAt: expect.any(String)
      })]
    });
    expect(terminal?.files[0]).not.toHaveProperty('uploadNextRetryAt');
    expect(deleteMedia).toHaveBeenCalledOnce();
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.finalize.failed'
    }));
  });

  it('retries durable terminal media cleanup until the staged object is removed', async () => {
    createBatch(db, { ...uploadBatch(), files: [stagedFile()] });
    expect(claimBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      deadlineGeneration: 1,
      claimId: 'worker-a',
      claimedAt: '2026-08-03T11:00:00.000Z',
      claimExpiresAt: '2026-08-03T13:00:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    expect(completeBatchFinalization(db, {
      scopeId: 'scope-1',
      batchId: 'batch-1',
      claimId: 'worker-a',
      status: 'failed',
      completedAt: '2026-08-03T11:01:00.000Z',
      error: 'terminal failure'
    })).toMatchObject({
      kind: 'completed',
      batch: { files: [expect.objectContaining({ cleanupPending: true })] }
    });
    const deleteMedia = vi.fn()
      .mockRejectedValueOnce(new Error('temporary filesystem failure'))
      .mockResolvedValueOnce(undefined);
    const { hooks } = createHooks(databases, { enabled: true }, {
      mediaStore: {
        read: vi.fn(),
        delete: deleteMedia,
        stageMessage: vi.fn()
      }
    });

    const first = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 2, phase: 'cleanup' }
    )));
    expect(first).toEqual([expect.objectContaining({
      type: 'plugin.enqueueJob',
      runAt: new Date('2026-08-03T12:01:00.000Z'),
      payload: { batchId: 'batch-1', deadlineGeneration: 2, phase: 'cleanup' }
    })]);
    expect(getBatch(db, 'scope-1', 'batch-1')?.files[0]).toMatchObject({ cleanupPending: true });

    expect(await hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 2, phase: 'cleanup' }
    ))).toBeUndefined();
    expect(deleteMedia).toHaveBeenCalledTimes(2);
    expect(getBatch(db, 'scope-1', 'batch-1')?.files[0]).toMatchObject({
      cleanupCompletedAt: NOW.toISOString()
    });
    expect(getBatch(db, 'scope-1', 'batch-1')?.files[0]).not.toHaveProperty('cleanupPending');
  });

  it('replays terminal batch notifications with one stable WhatsApp delivery key until acknowledged', async () => {
    createBatch(db, uploadBatch());
    const { hooks } = createHooks(databases);

    const first = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 1, forced: true }
    )));
    const firstSend = first.find((action) => action.type === 'message.sendText');
    const firstAck = first.find((action) =>
      action.type === 'plugin.enqueueJob' &&
      typeof action.payload === 'object' &&
      action.payload !== null &&
      'phase' in action.payload
    );
    const afterFirst = getBatch(db, 'scope-1', 'batch-1');

    expect(afterFirst).toMatchObject({
      status: 'expired',
      terminalNotification: {
        status: 'dispatching',
        deliveryKey: 'gallery-batch-terminal:scope-1:batch-1',
        attemptId: expect.any(String),
        startedAt: NOW.toISOString()
      }
    });
    expect(firstSend).toMatchObject({
      type: 'message.sendText',
      idempotencyKey: 'gallery-batch-terminal:scope-1:batch-1',
      requiredRemoteChatId: 'target@g.us',
      abortBatchOnFailure: true
    });
    expect(firstAck).toMatchObject({
      type: 'plugin.enqueueJob',
      abortBatchOnFailure: true,
      payload: {
        batchId: 'batch-1',
        phase: 'notification-delivered',
        notificationAttemptId: afterFirst?.terminalNotification?.attemptId
      }
    });

    const recovered = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      { batchId: 'batch-1', deadlineGeneration: 2 }
    )));
    const recoveredSend = recovered.find((action) => action.type === 'message.sendText');
    const recoveredAck = recovered.find((action) => action.type === 'plugin.enqueueJob');
    const afterRecovery = getBatch(db, 'scope-1', 'batch-1');

    expect(recoveredSend).toMatchObject({
      type: 'message.sendText',
      idempotencyKey: firstSend?.type === 'message.sendText' ? firstSend.idempotencyKey : undefined,
      requiredRemoteChatId: 'target@g.us',
      abortBatchOnFailure: true
    });
    expect(afterRecovery?.terminalNotification?.attemptId)
      .not.toBe(afterFirst?.terminalNotification?.attemptId);

    const acknowledged = await hookActions(hooks.onPluginJob?.(job(
      PIWIGO_GALLERY_FINALIZE_JOB,
      recoveredAck?.type === 'plugin.enqueueJob' ? recoveredAck.payload : undefined
    )));
    expect(acknowledged).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.finalize.notification-delivered'
    }));
    expect(getBatch(db, 'scope-1', 'batch-1')).toMatchObject({
      status: 'expired',
      terminalNotification: {
        status: 'delivered',
        deliveryKey: 'gallery-batch-terminal:scope-1:batch-1',
        deliveredAt: NOW.toISOString()
      }
    });
  });
});

function createHooks(
  databases: PluginDatabaseRegistry,
  pluginConfig: Record<string, unknown> = { enabled: true },
  contextPatch: Record<string, unknown> = {}
) {
  const queueAdd = vi.fn(async (
    _name: string,
    _data: unknown,
    _options: { jobId?: string | undefined } = {}
  ) => undefined);
  const translator = () => (key: string, params: Record<string, unknown> = {}) => (
    piwigoGalleryMessages[key] ?? key
  ).replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
  const actorIdentity = identityAddressResolution(
    'actor@c.us',
    ['actor@c.us'],
    'actor@c.us',
    undefined,
    'identity-actor'
  );
  const hooks = createPiwigoGalleryHooks(bindHostPluginJobs({
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    manifest: piwigoGalleryPlugin.manifest,
    config: {
      PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.example',
      TOPOMARE_OIDC_ISSUER: 'https://id.example/realms/topomare',
      TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: 'topomare-wabp-gallery-service',
      TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
      TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: 'piwigo-production',
      topomareWabpGalleryServiceOidcClientSecret: '0123456789abcdef'
    } as never,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    audit: { record: vi.fn(async () => undefined) },
    dataStore: new MemoryPluginDataStore(),
    databases,
    ephemeralStore: new MemoryPluginEphemeralStore(PIWIGO_GALLERY_PLUGIN_ID),
    queue: { add: queueAdd } as never,
    i18n: {
      getDefaultLocale: () => 'en',
      translator,
      translatorForIdentity: vi.fn(async () => translator()),
      translatorForScope: vi.fn(async () => translator())
    } as never,
    configFor: vi.fn(async () => pluginConfig),
    enabledFor: vi.fn(async () => true),
    resolveStableIdentityById: vi.fn(async (identityId: string) => {
      if (identityId !== actorIdentity.identityId) throw new Error(`Unknown test identity ${identityId}.`);
      return actorIdentity;
    }),
    resolveIdentityAddress: vi.fn(async (wid: string) => {
      if (!actorIdentity.aliases.includes(wid)) throw new Error(`Unknown test address ${wid}.`);
      return actorIdentity;
    }),
    ...contextPatch
  }) as never);
  return { hooks, queueAdd };
}

function uploadBatch(): NewGalleryUploadBatch {
  return {
    id: 'batch-1',
    status: 'collecting',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'target@g.us',
    chatId: 'target@g.us',
    collectionChatId: 'target@g.us',
    actorWid: 'actor@c.us',
    actorIdentityId: 'identity-actor',
    topomareUserId: '0198b63a-c716-7ced-a969-7e11f03a9085',
    piwigoUserId: 17,
    actorLabel: 'Actor',
    albumSource: { kind: 'manual' },
    onde: 'Sintra',
    quando: '2026-08-03',
    withUserIds: [10],
    acceptedExtensions: ['jpg'],
    maxFileBytes: 10_000_000,
    autoFinalizeMinutes: 30,
    files: [],
    createdAt: '2026-08-03T11:00:00.000Z',
    updatedAt: '2026-08-03T11:00:00.000Z',
    autoFinalizeAt: '2026-08-03T11:30:00.000Z'
  };
}

function stagedFile() {
  return {
    mediaId: 'media-1',
    messageId: 'message-1',
    filename: 'photo.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 100,
    status: 'staged' as const
  };
}

function albumAnnouncement() {
  return {
    id: 'announcement-1',
    dedupeKey: 'event-1:album-1',
    scopeId: 'scope-1',
    announcementGroupWid: 'announcements@g.us',
    albumId: 'album-1',
    albumName: 'Sintra',
    siteLabel: 'gallery.example',
    userDisplayName: 'Actor',
    observedAt: '2026-08-03T10:00:00.000Z',
    announceAt: '2026-08-03T11:00:00.000Z',
    status: 'pending' as const,
    files: [{ imageId: 10, sha256: PHOTO_SHA256, filename: 'photo.jpg', mimeType: 'image/jpeg' }]
  };
}

function job(
  jobName: string,
  payload: unknown,
  patch: Partial<PluginJobEvent> = {}
): PluginJobEvent {
  return {
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'target@g.us',
    jobName,
    payload,
    runAt: NOW,
    receivedAt: NOW,
    ...patch
  };
}

async function hookActions(
  value: Promise<PluginAction[] | void> | PluginAction[] | void | undefined
): Promise<PluginAction[]> {
  return await value ?? [];
}

function pluginJobDedupe(action: PluginAction | undefined): string | undefined {
  return action?.type === 'plugin.enqueueJob' ? action.dedupeKey : undefined;
}

function announcementDownloadPayload() {
  return {
    schema_version: 1,
    image_id: 10,
    filename: 'photo.jpg',
    mime_type: 'image/jpeg',
    size_bytes: Buffer.byteLength('photo'),
    content_base64: Buffer.from('photo').toString('base64'),
    sha256: PHOTO_SHA256
  };
}

function subjectPeople() {
  return {
    piwigoUserId: 17,
    people: [{ id: 10, label: 'Actor' }]
  };
}

function releaseReadyStatus() {
  return {
    plugin: 'topomare_wabp_gallery' as const,
    version: '0.4.0',
    releaseReady: true,
    blockingGaps: [],
    announcementDownloadMaxBytes: 32 * 1024 * 1024,
    capabilities: {
      activePeopleContractVersion: 1 as const,
      uploadResolutionContractVersion: 1 as const,
      subjectUploadContractVersion: 1 as const,
      subjectUploadIdempotencyVersion: 4 as const,
      eventCommunityAlbumSourceVersion: 1 as const,
      acceptedMediaTypesVersion: 1 as const,
      announcementMediaDownloadVersion: 1 as const,
      albumUploadObservedCallbackVersion: 3 as const
    }
  };
}

function subjectUploadPayload(idempotencyKey: string) {
  return {
    schema_version: 1,
    topomare_user_id: '0198b63a-c716-7ced-a969-7e11f03a9085',
    wabp_provider_namespace: 'wabp-production',
    wabp_identity_id: 'identity-actor',
    piwigo_provider_namespace: 'piwigo-production',
    piwigo_user_id: 17,
    scope_id: 'scope-1',
    category_id: 7,
    category_label: 'Sintra',
    category_url: 'https://gallery.example/index.php?/category/7',
    created_category: false,
    onde: 'Sintra',
    quando: '2026-08-03',
    with_user_ids: [10],
    album_source: null,
    image_id: 42,
    url: 'https://gallery.example/picture.php?/42',
    idempotency_key: idempotencyKey
  };
}
