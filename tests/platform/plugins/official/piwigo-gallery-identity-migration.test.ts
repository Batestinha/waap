import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import {
  PIWIGO_GALLERY_PLUGIN_ID,
  piwigoGalleryDatabases,
  piwigoGalleryManifest
} from '../../../../src/plugins/official/piwigo-gallery/manifest';
import { finalizeGalleryIdentityMigration } from '../../../../src/plugins/official/piwigo-gallery/identityMigration';
import { piwigoGalleryPlugin } from '../../../../src/plugins/official/piwigo-gallery';
import {
  createBatch,
  galleryDatabase,
  getBatch,
  getDraft,
  saveDraft,
  saveLinkRequest,
  saveRegistrationOtp,
  type GalleryUploadBatch
} from '../../../../src/plugins/official/piwigo-gallery/store';

describe('official.piwigo-gallery authoritative identity migration', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) registry.closeAll();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('atomically replaces historical WIDs with stable principals and restores immutable guards', async () => {
    const db = await openDatabase();
    saveDraft(db, uploadDraft('118000720031768:12@lid', '118000720031768:12@lid'));
    createBatch(db, uploadBatch('118000720031768@lid', '118000720031768@lid'));
    saveLinkRequest(db, {
      requestId: 'link-1',
      requestToken: 'TOKEN1',
      identityId: '351910000000@c.us',
      whatsappJid: '351910000000@c.us',
      siteLabel: 'gallery.example',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Target group' }],
      createdAt: '2026-08-04T12:00:00.000Z',
      expiresAt: '2026-08-04T12:10:00.000Z'
    });
    expect(saveRegistrationOtp(db, {
      requestId: 'otp-1',
      identityId: '351910000000@c.us',
      whatsappJid: '351910000000@c.us',
      displayName: 'Actor',
      otpHash: 'hash',
      expiresAt: '2026-08-04T12:10:00.000Z',
      attempts: 0,
      createdAt: '2026-08-04T12:00:00.000Z'
    })).toBe(true);

    const resolve = vi.fn(async (wid: string) => {
      if (wid.startsWith('118000720031768')) return 'identity-lid';
      if (wid === '351910000000@c.us') return 'identity-phone';
      throw new Error(`unexpected ${wid}`);
    });
    const result = await finalizeGalleryIdentityMigration(db, resolve);

    expect(result).toEqual({
      batchesBackfilled: 1,
      draftsBackfilled: 1,
      activeBatchesBackfilled: 1,
      linkRequestsBackfilled: 1,
      registrationOtpsBackfilled: 1
    });
    expect(getBatch(db, 'scope-1', 'batch-1')?.actorIdentityId).toBe('identity-lid');
    expect(getDraft(db, 'scope-1', 'flow-1')?.actorIdentityId).toBe('identity-lid');
    expect(db.get<{ actor_identity_id: string }>(
      'SELECT actor_identity_id FROM gallery_active_batch_identities WHERE batch_id = ?',
      'batch-1'
    )).toEqual({ actor_identity_id: 'identity-lid' });
    expect(db.get<{ identity_id: string }>(
      'SELECT identity_id FROM gallery_link_requests WHERE token_key = ?',
      'TOKEN1'
    )).toEqual({ identity_id: 'identity-phone' });
    expect(db.get<{ identity_id: string }>(
      'SELECT identity_id FROM gallery_registration_otps WHERE request_id = ?',
      'otp-1'
    )).toEqual({ identity_id: 'identity-phone' });
    expect(() => db.run(
      'UPDATE gallery_upload_batches SET actor_identity_id = ? WHERE id = ?',
      'other-identity',
      'batch-1'
    )).toThrow(/target is immutable/);

    await expect(finalizeGalleryIdentityMigration(db, resolve)).resolves.toEqual({
      batchesBackfilled: 0,
      draftsBackfilled: 0,
      activeBatchesBackfilled: 0,
      linkRequestsBackfilled: 0,
      registrationOtpsBackfilled: 0
    });
  });

  it('fails conflicting stored principals closed without changing history', async () => {
    const db = await openDatabase();
    createBatch(db, uploadBatch('actor@c.us', 'identity-other'));

    await expect(finalizeGalleryIdentityMigration(db, async () => 'identity-actor'))
      .rejects.toThrow(/stored identity identity-other conflicts with authoritative identity identity-actor/);
    expect(getBatch(db, 'scope-1', 'batch-1')?.actorIdentityId).toBe('identity-other');
  });

  it('fences a stale snapshot instead of overwriting concurrent ownership state', async () => {
    const db = await openDatabase();
    saveDraft(db, uploadDraft('actor@c.us', 'actor@c.us'));
    let inserted = false;

    await expect(finalizeGalleryIdentityMigration(db, async () => {
      if (!inserted) {
        inserted = true;
        saveLinkRequest(db, {
          requestId: 'concurrent-link',
          requestToken: 'CONCURRENT',
          identityId: 'identity-actor',
          whatsappJid: 'actor@c.us',
          siteLabel: 'gallery.example',
          linkChoiceCount: 0,
          scopeOptions: [],
          createdAt: '2026-08-04T12:00:00.000Z',
          expiresAt: '2026-08-04T12:10:00.000Z'
        });
      }
      return 'identity-actor';
    })).rejects.toThrow(/identity rows changed while authoritative identities were resolving/);
    expect(getDraft(db, 'scope-1', 'flow-1')?.actorIdentityId).toBe('actor@c.us');
  });

  it('declares the lifecycle migration as data version 10', () => {
    expect(piwigoGalleryManifest.dataVersion).toBe('10');
    expect(piwigoGalleryPlugin.lifecycle?.migrateData).toBeDefined();
  });

  async function openDatabase() {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-identity-migration-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('src/plugins/official/piwigo-gallery')
    };
    await migratePluginDatabases(options);
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    return galleryDatabase(registry);
  }
});

function uploadDraft(actorWid: string, actorIdentityId: string) {
  return {
    flowSessionId: 'flow-1',
    flowType: 'official.piwigo-gallery.upload.v1',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'target@g.us',
    chatId: 'target@g.us',
    collectionChatId: 'target@g.us',
    actorWid,
    actorIdentityId,
    actorLabel: 'Actor',
    acceptedExtensions: ['jpg'],
    maxFileBytes: 10_000_000,
    autoFinalizeMinutes: 30,
    createdAt: '2026-08-04T12:00:00.000Z'
  };
}

function uploadBatch(actorWid: string, actorIdentityId: string): GalleryUploadBatch {
  return {
    id: 'batch-1',
    status: 'collecting',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'target@g.us',
    chatId: 'target@g.us',
    collectionChatId: 'target@g.us',
    actorWid,
    actorIdentityId,
    actorLabel: 'Actor',
    onde: 'Sintra',
    quando: '2026-08-04',
    withUserIds: [],
    albumSource: { kind: 'manual' },
    acceptedExtensions: ['jpg'],
    maxFileBytes: 10_000_000,
    autoFinalizeMinutes: 30,
    files: [],
    createdAt: '2026-08-04T12:00:00.000Z',
    updatedAt: '2026-08-04T12:00:00.000Z',
    autoFinalizeAt: '2026-08-04T12:30:00.000Z'
  };
}
