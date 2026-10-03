import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ARCHIVE_FILTERS,
  archiveBodyPreview,
  archiveDateInputValue,
  archiveRuntimeBindingChanged,
  archiveSearchParams,
  archiveUrlStateAfterRuntimeChange,
  archiveUrlState
} from './archiveTranscriptState';

describe('operator-console archive transcript URL state', () => {
  it('round-trips the selected transcript, filters, and opaque cursor', () => {
    const search = archiveSearchParams('?unrelated=kept', {
      tab: 'transcript',
      cursor: 'cursor+/=',
      filters: {
        ...DEFAULT_ARCHIVE_FILTERS,
        query: 'trail plans',
        chatId: '120363000@g.us',
        authorWid: 'member@lid',
        since: '2026-08-01T00:00:00.000Z',
        until: '2026-08-10T00:00:00.000Z',
        pageSize: '75'
      }
    });

    expect(search.get('unrelated')).toBe('kept');
    expect(archiveUrlState(`?${search.toString()}`)).toEqual({
      tab: 'transcript',
      cursor: 'cursor+/=',
      filters: {
        query: 'trail plans',
        chatId: '120363000@g.us',
        authorWid: 'member@lid',
        since: '2026-08-01T00:00:00.000Z',
        until: '2026-08-10T00:00:00.000Z',
        pageSize: '75'
      }
    });
  });

  it('uses bounded defaults for invalid tab and page-size values', () => {
    expect(archiveUrlState('?tab=unknown&pageSize=500').tab).toBe('conversations');
    expect(archiveUrlState('?pageSize=500').filters.pageSize).toBe('100');
    expect(archiveUrlState('?pageSize=nope').filters.pageSize).toBe('50');
  });

  it('keeps a cross-chat query URL-backed without requiring a conversation', () => {
    const search = archiveSearchParams('', {
      tab: 'transcript',
      cursor: '',
      filters: {
        ...DEFAULT_ARCHIVE_FILTERS,
        query: 'incident report'
      }
    });

    expect(archiveUrlState(`?${search.toString()}`)).toEqual({
      tab: 'transcript',
      cursor: '',
      filters: {
        ...DEFAULT_ARCHIVE_FILTERS,
        query: 'incident report'
      }
    });
  });

  it('shortens previews by Unicode characters without altering the stored body', () => {
    const preview = archiveBodyPreview('🥾🥾🥾 complete body', 4);

    expect(preview).toEqual({ text: '🥾🥾🥾…', truncated: true });
  });

  it('renders URL-backed date filters as controlled date input values', () => {
    expect(archiveDateInputValue('2026-08-01T14:35:00.000Z')).toBe('2026-08-01');
    expect(archiveDateInputValue('2026-08-10')).toBe('2026-08-10');
    expect(archiveDateInputValue('')).toBe('');
  });

  it('clears filter-bound transcript state when an established runtime changes', () => {
    const current = archiveUrlState('?tab=transcript&chatId=old%40g.us&query=old&since=2026-08-01&cursor=bound');

    expect(archiveRuntimeBindingChanged(undefined, 'binding-a')).toBe(false);
    expect(archiveRuntimeBindingChanged('binding-a', 'binding-b')).toBe(true);
    expect(archiveUrlStateAfterRuntimeChange(current)).toEqual({
      tab: 'transcript',
      filters: DEFAULT_ARCHIVE_FILTERS,
      cursor: ''
    });
  });
});
