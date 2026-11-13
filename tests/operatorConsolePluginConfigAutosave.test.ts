import { describe, expect, it } from 'vitest';
import { mergeConfigPaths, mergeTranslatedTextField } from '../src/platform/operatorConsole/client/src/app/pluginConfigAutosave';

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

// Translation responses may arrive while another message is being edited.
it('merges only the translated field and leaves sibling source/translation edits alone', () => {
  const current = { messages: { catalogs: { en: { a: 'A draft', b: 'B saved' }, 'pt-PT': { a: 'Old A', b: 'B translated' } } } };
  const staleResponse = { catalogs: { en: { a: 'A saved', b: 'Old B' }, 'pt-PT': { a: 'A translated', b: 'Old B translation' }, fr: { a: 'A français' } } };
  expect(mergeTranslatedTextField(current, 'messages', ['catalogs', 'en', 'a'], staleResponse)).toEqual({ messages: { catalogs: {
    en: { a: 'A saved', b: 'B saved' }, 'pt-PT': { a: 'A translated', b: 'B translated' }, fr: { a: 'A français' }
  } } });
});

it('merges generated authored text without replacing sibling profile settings', () => {
  const current = { profiles: [{ id: 'one', enabled: false, label: { defaultLocale: 'en', $text: { en: 'Old', 'pt-PT': 'Antigo' } } }] };
  const response = [{ id: 'one', enabled: true, label: { defaultLocale: 'en', $text: { en: 'New', 'pt-PT': 'Novo' } } }];
  expect(mergeTranslatedTextField(current, 'profiles', [0, 'label', '$text', 'en'], response)).toEqual({ profiles: [{
    id: 'one', enabled: false, label: response[0]!.label
  }] });
});

it('merges an original-language correction atomically without replacing sibling edits', () => {
  const current = { profiles: [{ id: 'one', enabled: false, label: { defaultLocale: 'en', $text: { en: 'Bonjour', fr: 'Salut' } } }] };
  const response = [{ id: 'one', enabled: true, label: { defaultLocale: 'fr', $text: { en: 'Hello', fr: 'Bonjour' } } }];
  expect(mergeTranslatedTextField(current, 'profiles', [0, 'label', '$text', 'en'], response)).toEqual({ profiles: [{
    id: 'one', enabled: false, label: response[0]!.label
  }] });
});
