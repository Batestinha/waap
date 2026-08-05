import { describe, expect, it } from 'vitest';
import { mergeConfigPaths } from '../src/platform/operatorConsole/client/src/app/pluginConfigAutosave';

describe('operator-console plugin config autosave', () => {
  it('keeps concurrent sibling Piwigo access changes when responses finish out of order', () => {
    let current = galleryConfig(false, false);
    const uploadDraft = galleryConfig(true, false);
    const downloadDraft = galleryConfig(true, true);

    // The download request finishes first and may update only its declared path.
    current = mergeConfigPaths(current, downloadDraft, ['access.allowScopeMemberDownloads']);
    expect(current).toEqual(galleryConfig(false, true));

    // The older upload response merges into the latest config, retaining downloads.
    current = mergeConfigPaths(current, uploadDraft, ['access.allowScopeMemberUploads']);
    expect(current).toEqual(galleryConfig(true, true));
  });

  it('does not apply a sibling draft value when only one managed-scope path was saved', () => {
    const current = galleryConfig(false, false);
    const combinedLocalDraft = galleryConfig(true, true);

    expect(mergeConfigPaths(current, combinedLocalDraft, [
      'access.allowScopeMemberDownloads'
    ])).toEqual(galleryConfig(false, true));
  });
});

function galleryConfig(uploads: boolean, downloads: boolean): Record<string, unknown> {
  return {
    access: {
      allowScopeMemberUploads: uploads,
      allowScopeMemberDownloads: downloads
    }
  };
}
