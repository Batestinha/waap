import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { mapStandaloneGallery, verifyStandaloneGalleryDrain } from '../src/platform/pluginRuntime/manager/workspaceSplitRelease';
import { describe, expect, it } from 'vitest';
import { validateWorkspaceOwners } from '../packages/plugin-sdk/src/workspace-capabilities';
import { pluginDeploymentConfig } from '../src/platform/pluginRuntime/runtime/pluginDeploymentConfig';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

const claim = { capabilityId: 'gallery.media.upload.v1', commands: ['/gallery'], triggers: ['gallery.media-dump-hint.v1'] };
const owner = { pluginId: 'official.piwigo-gallery', commands: ['/gallery'], workspaceCapabilities: [claim] };
describe('Workspace activation', () => {
  it('rejects a second capability owner, trigger, or ordinary command handler', () => {
    expect(() => validateWorkspaceOwners([owner])).not.toThrow();
    for (const other of [
      { commands: [], workspaceCapabilities: [{ capabilityId: claim.capabilityId }] },
      { commands: ['/gallery upload'] },
      { commands: [], workspaceCapabilities: [{ capabilityId: 'another.capability', triggers: claim.triggers }] }
    ]) expect(() => validateWorkspaceOwners([owner, { ...other, pluginId: 'other.plugin' }])).toThrow(/duplicate/i);
  });
  it('exposes the machine credential only to the connection owner', () => {
    const config = { workspaceConnectorOidcClientSecret: 'fixture', WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '/fixture' } as AppConfig;
    expect(pluginDeploymentConfig(config, 'official.integration-manager')).toBe(config);
    expect(pluginDeploymentConfig(config, owner.pluginId)).toEqual({});
    const legacy = pluginDeploymentConfig(config, 'official.community-events', { dependencies: [{ pluginId: 'official.workspace-connector' }] });
    expect(legacy.workspaceConnectorOidcClientSecret).toBeTruthy();
    expect(JSON.stringify(legacy)).not.toContain('fixture');
    // Any plugin that declares the registration contract owns the credential, whatever its id (Core API 0.3.47).
    expect(pluginDeploymentConfig(config, 'vendor.registrar', { hostContracts: [{ contract: 'host.workspace-registration.v1' }] })).toBe(config);
  });
});

it('blocks standalone migration while a callback is pending and retains the completed receipt', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gallery-drain-'));
  const file = path.join(root, 'gallery.sqlite'), gallery = new DatabaseSync(file);
  try {
    gallery.exec("CREATE TABLE gallery_upload_drafts(id TEXT); CREATE TABLE gallery_upload_batches(status TEXT); CREATE TABLE gallery_album_announcements(id TEXT,status TEXT); INSERT INTO gallery_album_announcements VALUES('existing-key','pending')");
    expect(() => verifyStandaloneGalleryDrain(file)).toThrow(/Finish outstanding/);
    gallery.exec("UPDATE gallery_album_announcements SET status='announced' WHERE id='existing-key'");
    expect(() => verifyStandaloneGalleryDrain(file)).not.toThrow();
    expect(gallery.prepare('SELECT id FROM gallery_album_announcements').get()?.id).toBe('existing-key');
    const target = { installationId: 'known', maximumFileBytes: 2048, inactivitySeconds: 1800, announcementDelaySeconds: 7200,
      announcementsEnabled: true, announcementTarget: { scopeId: 'destination', chatId: 'group@g.us' },
      announcementTemplate: 'Album ready', albumHintsEnabled: true, albumHintText: 'Send a file' };
    const settings = { enabled: true, access: { allowScopeMemberUploads: true }, maxFileBytes: 1024,
      announcementGroupWid: 'group@g.us', newAlbumAnnouncementTemplate: 'Album ready', newAlbumAnnouncementsEnabled: true, mediaDumpDocumentsHint: 'Send a file' };
    expect(mapStandaloneGallery(settings, target)).toMatchObject({ uploadsEnabled: true, maximumFileBytes: 1024, announcementsEnabled: true });
    expect(() => mapStandaloneGallery(settings, { ...target, inactivitySeconds: 4 })).toThrow(/Map the standalone/);
  } finally { gallery.close(); rmSync(root, { recursive: true, force: true }); }
});
