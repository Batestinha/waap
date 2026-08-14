import { describe, expect, it } from 'vitest';
import { mergeConfigPaths } from '../src/platform/operatorConsole/client/src/app/pluginConfigAutosave';

describe('operator-console plugin config autosave', () => {
  it('keeps concurrent sibling Piwigo announcement changes when responses finish out of order', () => {
    let current = galleryConfig(false, '');
    const enabledDraft = galleryConfig(true, '');
    const targetDraft = galleryConfig(true, 'announcements@g.us');

    // The target request finishes first and may update only its declared path.
    current = mergeConfigPaths(current, targetDraft, ['announcementGroupWid']);
    expect(current).toEqual(galleryConfig(false, 'announcements@g.us'));

    // The older enable response merges into the latest config, retaining the target.
    current = mergeConfigPaths(current, enabledDraft, ['newAlbumAnnouncementsEnabled']);
    expect(current).toEqual(galleryConfig(true, 'announcements@g.us'));
  });

  it('does not apply a sibling draft value when only one managed-scope path was saved', () => {
    const current = galleryConfig(false, '');
    const combinedLocalDraft = galleryConfig(true, 'announcements@g.us');

    expect(mergeConfigPaths(current, combinedLocalDraft, [
      'announcementGroupWid'
    ])).toEqual(galleryConfig(false, 'announcements@g.us'));
  });
});

function galleryConfig(
  announcementsEnabled: boolean,
  announcementGroupWid: string
): Record<string, unknown> {
  return {
    newAlbumAnnouncementsEnabled: announcementsEnabled,
    announcementGroupWid
  };
}
