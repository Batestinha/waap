import { describe, expect, it } from 'vitest';
import { languageCatalogsSha256, mergeLanguagePackCatalogs } from '../src/platform/i18n/languagePackRefresh';

describe('persisted language pack source refresh', () => {
  it('advances untouched defaults while preserving customized wording, deletions and retained namespaces', () => {
    const previousSource = { core: { unchanged: 'Old default', custom: 'Old source', deleted: 'Deleted default', retired: 'Retained default' },
      'official.disabled': { greeting: 'Disabled plugin default' } };
    const current = { core: { unchanged: 'Old default', custom: 'My wording', retired: 'Retained default', private: 'My addition' },
      'official.disabled': { greeting: 'Disabled plugin wording' } };
    const incoming = { core: { unchanged: 'New default', custom: 'New source', deleted: 'New deleted default', added: 'New key' } };
    const refreshed = mergeLanguagePackCatalogs({ current, previousSource, incoming });
    expect(refreshed.catalogs).toEqual({ core: { unchanged: 'New default', custom: 'My wording', retired: 'Retained default', private: 'My addition', added: 'New key' },
      'official.disabled': { greeting: 'Disabled plugin wording' } });
    expect(refreshed.conflicts).toEqual([
      { namespace: 'core', key: 'custom', reason: 'customized' },
      { namespace: 'core', key: 'deleted', reason: 'removed' }
    ]);
    expect(refreshed.sourceCatalogs).toEqual({ core: { ...previousSource.core, ...incoming.core }, 'official.disabled': previousSource['official.disabled'] });
    expect(mergeLanguagePackCatalogs({ current: refreshed.catalogs, previousSource: refreshed.sourceCatalogs, previousConflicts: refreshed.conflicts, incoming })).toEqual(refreshed);
    expect(current.core.custom).toBe('My wording');
  });

  it('preserves legacy values with an unknown baseline and reports their ambiguity', () => {
    const result = mergeLanguagePackCatalogs({ current: { core: { old: 'Possibly customized' } }, incoming: { core: { old: 'New default', added: 'New key' } } });
    expect(result.catalogs.core).toEqual({ old: 'Possibly customized', added: 'New key' });
    expect(result.conflicts).toEqual([{ namespace: 'core', key: 'old', reason: 'unknown-baseline' }]);
  });

  it('retains removal of an entire namespace and clears a conflict when its current value matches the source', () => {
    const result = mergeLanguagePackCatalogs({ current: { core: { name: 'Current' } }, previousSource: { core: { name: 'Old' }, 'official.absent': { name: 'Old' } },
      incoming: { core: { name: 'Current' }, 'official.absent': { name: 'New' } }, previousConflicts: [{ namespace: 'core', key: 'name', reason: 'customized' }] });
    expect(result.catalogs).toEqual({ core: { name: 'Current' }, 'official.absent': {} });
    expect(result.conflicts).toEqual([{ namespace: 'official.absent', key: 'name', reason: 'removed' }]);
  });

  it('hashes exact catalog content independently of object insertion order', () => {
    expect(languageCatalogsSha256({ z: { second: '2', first: '1' }, a: { value: 'x' } }))
      .toBe(languageCatalogsSha256({ a: { value: 'x' }, z: { first: '1', second: '2' } }));
    expect(languageCatalogsSha256({ core: { value: 'a\nb' } })).not.toBe(languageCatalogsSha256({ core: { value: 'a b' } }));
  });
});
