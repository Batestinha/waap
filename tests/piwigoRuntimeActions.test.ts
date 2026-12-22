import { bindHostPluginJobs } from './platform/plugins/official/testUtils';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../src/platform/logging/logger';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from './fixtures/historicalDatabase';
import { HistoricalActions as PluginExternalActionRegistry } from './fixtures/historicalHost';
import type { PluginExternalActionRegistrationContext } from '../.cache/official-plugin-tests/piwigo-gallery/src/runtime';
import { HistoricalPluginDataStore as MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import {
  createPiwigoGalleryExternalActions
} from '../.cache/official-plugin-tests/piwigo-gallery/src/externalActions';
import {
  PIWIGO_GALLERY_EXTERNAL_ACTIONS,
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL,
  piwigoGalleryDatabases,
  piwigoGalleryManifest
} from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import {
  galleryDatabase,
  getAlbumAnnouncement,
  getAlbumAnnouncementByDedupeKey,
  saveAlbumAnnouncement
} from '../.cache/official-plugin-tests/piwigo-gallery/src/store';

const roots: string[] = [];
const databaseRegistries: PluginDatabaseRegistry[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const registry of databaseRegistries.splice(0)) registry.closeAll();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('Piwigo plugin external actions', () => {
  it('registers only the retained album-upload observation callback', async () => {
    const harness = await createHarness();
    expect(harness.registrations.map((registration) => registration.actionId)).toEqual([
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved
    ]);
    expect(piwigoGalleryManifest.externalActions?.map((action) => action.actionId)).toEqual([
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved
    ]);
  });

  it('stores and schedules deduplicated new-album announcements in SQLite', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const payload = {
      eventId: 'upload-1',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno',
      observedAt: '2026-07-07T09:30:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    };

    const result = await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, payload);
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      downloadRetryCount: 2,
      downloadNextRetryAt: '2026-07-07T12:00:00.000Z',
      downloadLastError: 'temporary gateway failure'
    }, pending.version);
    const duplicate = await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, payload);
    expect(result).toMatchObject({ accepted: true, duplicate: false, announceAt: '2026-07-07T11:30:00.000Z' });
    expect(duplicate).toMatchObject({ accepted: true, duplicate: true, announceAt: '2026-07-07T11:30:00.000Z' });
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
    expect(harness.queue.add).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          pluginId: PIWIGO_GALLERY_PLUGIN_ID,
          jobName: 'piwigo-gallery.announce-new-album',
          unitId: 'scope-1',
          groupWid: 'announcements@g.us'
        })
      }),
      expect.objectContaining({ delay: 90 * 60 * 1000 })
    );
    const queueCalls = harness.queue.add.mock.calls as unknown as Array<[
      string,
      unknown,
      { delay?: number | undefined; jobId?: string | undefined }
    ]>;
    expect(queueCalls[1]?.[2]).toMatchObject({
      delay: 120 * 60 * 1000,
      jobId: expect.stringContaining('callback-recovery')
    });
    expect(queueCalls[1]?.[2].jobId).not.toBe(queueCalls[0]?.[2].jobId);
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      status: 'pending',
      announcementGroupWid: 'announcements@g.us',
      downloadRetryCount: 2,
      downloadNextRetryAt: '2026-07-07T12:00:00.000Z',
      albumName: 'Praia',
      files: [{ imageId: 100, sha256: sha256ForImage(100) }]
    });
  });

  it('accepts a WebUI upload observation through the source-neutral album callback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 30
      }
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      eventId: 'webui:scope-1:album-73:image-901',
      scopeId: 'scope-1',
      albumId: 73,
      albumName: 'WebUI Summer Upload',
      siteLabel: 'topomare.de',
      userDisplayName: 'Piwigo Administrator',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{
        imageId: 901,
        sha256: sha256ForImage(901),
        filename: 'webui-photo.jpg',
        mimeType: 'image/jpeg'
      }]
    })).resolves.toMatchObject({
      accepted: true,
      duplicate: false,
      announceAt: '2026-07-07T10:30:00.000Z'
    });

    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:73')).toMatchObject({
      albumId: '73',
      albumName: 'WebUI Summer Upload',
      userDisplayName: 'Piwigo Administrator',
      files: [{
        imageId: 901,
        sha256: sha256ForImage(901),
        filename: 'webui-photo.jpg',
        mimeType: 'image/jpeg'
      }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('aggregates album upload callbacks and extends the quiet-period deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-1',
      observedAt: '2026-07-07T09:30:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).resolves.toMatchObject({
      accepted: true,
      duplicate: false,
      announceAt: '2026-07-07T11:30:00.000Z'
    });
    const retrying = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...retrying,
      downloadNextRetryAt: '2026-07-07T10:30:00.000Z',
      downloadLastError: 'temporary gateway failure'
    }, retrying.version);
    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-2',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'video.mp4', mimeType: 'video/mp4' }]
    })).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announceAt: '2026-07-07T12:00:00.000Z'
    });

    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      dedupeKey: 'album:42',
      observedAt: '2026-07-07T09:30:00.000Z',
      announceAt: '2026-07-07T12:00:00.000Z',
      downloadNextRetryAt: '2026-07-07T10:30:00.000Z',
      files: [
        { imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg' },
        { imageId: 101, sha256: sha256ForImage(101), filename: 'video.mp4' }
      ]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
    const queueCalls = harness.queue.add.mock.calls as unknown as Array<[
      string,
      unknown,
      { delay?: number | undefined; jobId?: string | undefined }
    ]>;
    expect(queueCalls[1]?.[2]).toMatchObject({
      delay: 120 * 60 * 1000,
      jobId: expect.stringContaining('callback-recovery')
    });
  });

  it('retries a merge blocked by an active claim and accepts it after the claim clears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-claimed-1',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      claimId: 'active-claim',
      claimExpiresAt: '2026-07-07T10:05:00.000Z'
    }, pending.version);
    const retryPayload = {
      ...base,
      eventId: 'upload-claimed-2',
      observedAt: '2026-07-07T10:01:00.000Z',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'video.mp4', mimeType: 'video/mp4' }]
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      retryPayload
    )).rejects.toMatchObject({ statusCode: 425 });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      claimId: 'active-claim',
      announceAt: '2026-07-07T12:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100) }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);

    const claimed = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...claimed,
      claimExpiresAt: '2026-07-07T09:59:00.000Z'
    }, claimed.version);
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      retryPayload
    )).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announceAt: '2026-07-07T12:01:00.000Z'
    });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      announceAt: '2026-07-07T12:01:00.000Z',
      files: [
        { imageId: 100, sha256: sha256ForImage(100) },
        { imageId: 101, sha256: sha256ForImage(101) }
      ]
    });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')?.claimId).toBeUndefined();
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
  });

  it('requires immutable image IDs for durable album announcement callbacks', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    const base = {
      eventId: 'upload-token-only',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        files: [{
          downloadToken: 'one-time-token',
          sha256: sha256ForImage(100),
          filename: 'photo.jpg',
          mimeType: 'image/jpeg'
        }]
      }
    )).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-file-only',
        files: [{
          fileId: 'mutable-file-ref',
          sha256: sha256ForImage(100),
          filename: 'photo.jpg',
          mimeType: 'image/jpeg'
        }]
      }
    )).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-missing-digest',
        files: [{ imageId: 100, filename: 'photo.jpg', mimeType: 'image/jpeg' }]
      }
    )).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.queue.add).not.toHaveBeenCalled();
  });

  it('rejects a changed digest for an already observed immutable image ID', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-digest-original',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-digest-conflict',
      files: [{ imageId: 100, sha256: 'f'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('rejects upload observations without an album ID', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      eventId: 'webui:scope-1:image-100',
      scopeId: 'scope-1',
      albumName: 'Unscoped album identity',
      siteLabel: 'topomare.de',
      userDisplayName: 'Piwigo Administrator',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.queue.add).not.toHaveBeenCalled();
  });

  it('returns stable acceptance when an exact callback retries after its album becomes terminal', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };

    const payload = {
      ...base,
      eventId: 'webui:scope-1:album-42:image-100',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    };
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    ) as { announcementId: string; announceAt: string };
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      status: 'announced',
      announcedAt: '2026-07-07T12:00:00.000Z'
    }, pending.version);

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    )).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announcementId: first.announcementId,
      announceAt: first.announceAt
    });

    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      status: 'announced',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg' }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('keeps an exact pending retry accepted after announcements are disabled', async () => {
    const config = {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    };
    const harness = await createHarness({ config });
    const payload = {
      eventId: 'upload-config-retry',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    };
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    ) as { announcementId: string; announceAt: string };
    config.newAlbumAnnouncementsEnabled = false;

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    )).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announcementId: first.announcementId,
      announceAt: first.announceAt
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('creates a late follow-up after an active base claim completes without the new image', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-base',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      claimId: 'active-claim',
      claimExpiresAt: '2026-07-07T10:15:00.000Z'
    }, pending.version);
    const latePayload = {
      ...base,
      eventId: 'upload-late',
      observedAt: '2026-07-07T10:01:00.000Z',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg', mimeType: 'image/jpeg' }]
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    )).rejects.toMatchObject({ statusCode: 425 });

    const claimed = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...claimed,
      status: 'announced',
      announcedAt: '2026-07-07T10:02:00.000Z',
      claimId: undefined,
      claimExpiresAt: undefined
    }, claimed.version);
    vi.setSystemTime(new Date('2026-07-07T10:02:00.000Z'));
    const result = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    ) as { accepted: boolean; duplicate: boolean; announcementId: string; announceAt: string };

    expect(result).toMatchObject({
      accepted: true,
      duplicate: false,
      announceAt: '2026-07-07T12:02:00.000Z'
    });
    const expectedFollowupDedupeKey = `album-followup:${createHash('sha256')
      .update(JSON.stringify(['scope-1', pending.id]))
      .digest('hex')}`;
    expect(getAlbumAnnouncement(harness.database, 'scope-1', result.announcementId)).toMatchObject({
      dedupeKey: expectedFollowupDedupeKey,
      albumId: '42',
      status: 'pending',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg' }]
    });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      status: 'announced',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg' }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
  });

  it('returns stable acceptance and re-enqueues recovery for an exact follow-up retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 30
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-base',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      status: 'announced',
      announcedAt: '2026-07-07T10:01:00.000Z'
    }, pending.version);
    const latePayload = {
      ...base,
      eventId: 'upload-late',
      observedAt: '2026-07-07T10:01:00.000Z',
      files: [
        { imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' },
        { imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg', mimeType: 'image/jpeg' }
      ]
    };
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    ) as { announcementId: string; announceAt: string };
    const duplicate = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    );

    expect(duplicate).toMatchObject({
      accepted: true,
      duplicate: true,
      announcementId: first.announcementId,
      announceAt: first.announceAt
    });
    expect(getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)).toMatchObject({
      status: 'pending',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg' }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(3);
    const queueCalls = harness.queue.add.mock.calls as unknown as Array<[
      string,
      unknown,
      { jobId?: string | undefined }
    ]>;
    expect(queueCalls[2]?.[2].jobId).toContain('callback-recovery');
  });

  it('coalesces pre-completion omissions into one catch-up and rejects later album additions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 30
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-base',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      status: 'announced',
      announcedAt: '2026-07-07T10:05:00.000Z'
    }, pending.version);

    vi.setSystemTime(new Date('2026-07-07T10:05:00.000Z'));
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-omitted-1',
        observedAt: '2026-07-07T10:01:00.000Z',
        files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'second.jpg', mimeType: 'image/jpeg' }]
      }
    ) as { accepted: boolean; duplicate: boolean; announcementId: string };
    vi.setSystemTime(new Date('2026-07-07T10:06:00.000Z'));
    const second = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-omitted-2',
        observedAt: '2026-07-07T10:02:00.000Z',
        files: [{ imageId: 102, sha256: sha256ForImage(102), filename: 'third.jpg', mimeType: 'image/jpeg' }]
      }
    ) as { accepted: boolean; duplicate: boolean; announcementId: string };

    expect(first).toMatchObject({ accepted: true, duplicate: false });
    expect(second).toMatchObject({ accepted: true, duplicate: true, announcementId: first.announcementId });
    expect(getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)).toMatchObject({
      announcementGroupWid: 'announcements@g.us',
      announceAt: '2026-07-07T10:36:00.000Z',
      files: [
        { imageId: 101, sha256: sha256ForImage(101) },
        { imageId: 102, sha256: sha256ForImage(102) }
      ]
    });

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-genuinely-later',
        observedAt: '2026-07-07T10:05:00.001Z',
        files: [{ imageId: 103, sha256: sha256ForImage(103), filename: 'later.jpg', mimeType: 'image/jpeg' }]
      }
    )).resolves.toMatchObject({
      accepted: false,
      duplicate: true,
      announcementId: pending.id,
      reason: expect.stringContaining('after')
    });
    expect(getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)?.files).toHaveLength(2);
    const catchUp = getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)!;
    saveAlbumAnnouncement(harness.database, {
      ...catchUp,
      status: 'announced',
      announcedAt: '2026-07-07T10:07:00.000Z'
    }, catchUp.version);
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-after-catch-up',
        observedAt: '2026-07-07T10:04:00.000Z',
        files: [{ imageId: 104, sha256: sha256ForImage(104), filename: 'fourth.jpg', mimeType: 'image/jpeg' }]
      }
    )).resolves.toMatchObject({
      accepted: false,
      duplicate: true,
      announcementId: first.announcementId,
      reason: expect.stringContaining('catch-up')
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(3);
  });

  it('uses the scoped community announcement group and rejects groups outside the scope', async () => {
    const accepted = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: '',
        newAlbumAnnouncementDelayMinutes: 1
      },
      defaultAnnouncementGroupWid: 'community-announcements@g.us',
      coveredGroupWids: ['community-announcements@g.us']
    });
    const payload = {
      eventId: 'upload-default',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Bruno',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    };
    await expect(accepted.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    )).resolves.toMatchObject({ accepted: true, duplicate: false });

    const rejected = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'outside@g.us'
      },
      coveredGroupWids: ['inside@g.us']
    });
    await expect(rejected.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      { ...payload, eventId: 'upload-outside' }
    )).resolves.toMatchObject({
      accepted: false,
      duplicate: false,
      reason: expect.stringContaining('scope')
    });
    expect(rejected.queue.add).not.toHaveBeenCalled();
  });
});


interface HarnessOptions {
  config?: Record<string, unknown> | undefined;
  coveredGroupWids?: string[] | undefined;
  defaultAnnouncementGroupWid?: string | undefined;
}

async function createHarness(options: HarnessOptions = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-external-actions-'));
  roots.push(rootDir);
  const databaseOptions = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    declarations: piwigoGalleryDatabases,
    packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
    operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
  };
  await migratePluginDatabases(databaseOptions);
  const databases = createPluginDatabaseRegistry(databaseOptions);
  databaseRegistries.push(databases);
  const queue = { add: vi.fn(async () => undefined) };
  const context = bindHostPluginJobs({
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    manifest: piwigoGalleryManifest,
    whatsAppAccountId: 'account-1',
    runtimeBindingId: 'binding-1',
    config: {
      PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.example',
      TOPOMARE_OIDC_ISSUER: 'https://id.example/realms/topomare',
      TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: 'topomare-wabp-gallery-service',
      TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
      TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: 'piwigo-production',
      topomareWabpGalleryServiceOidcClientSecret: '0123456789abcdef'
    },
    logger,
    audit: { record: vi.fn(async () => undefined) },
    dataStore: new MemoryPluginDataStore(),
    databases,
    queue,
    configFor: vi.fn(async () => options.config ?? {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us',
      newAlbumAnnouncementDelayMinutes: 120
    }),
    enabledFor: vi.fn(async () => true),
    communityAnnouncementGroupWidForScope: vi.fn(async () => options.defaultAnnouncementGroupWid),
    coveredGroupsForScope: vi.fn(async (scopeId: string) =>
      (options.coveredGroupWids ?? ['announcements@g.us']).map((groupWid, index) => ({
        scopeId,
        groupId: `group-${index}`,
        groupWid,
        managementMode: 'MANAGE' as const
      })))
  }) as unknown as PluginExternalActionRegistrationContext;
  const registrations = createPiwigoGalleryExternalActions(context);
  const isEnabled = vi.fn(async (_pluginId: string, scopeId: string) => scopeId === 'scope-1');
  const actions = new PluginExternalActionRegistry({
    pluginManager: { isEnabled },
    isPluginLoaded: (pluginId) => pluginId === PIWIGO_GALLERY_PLUGIN_ID,
    audit: { record: vi.fn(async () => undefined) },
    logger
  });
  actions.register({ manifest: piwigoGalleryManifest }, registrations);
  return {
    actions,
    registrations,
    queue,
    database: galleryDatabase(databases)
  };
}

function sha256ForImage(imageId: number): string {
  return createHash('sha256').update(`image:${imageId}`).digest('hex');
}
