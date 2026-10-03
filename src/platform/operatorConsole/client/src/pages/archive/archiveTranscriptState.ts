export const DEFAULT_ARCHIVE_PAGE_SIZE = 50;
export const MAX_ARCHIVE_PAGE_SIZE = 100;

export type ArchiveTab = 'conversations' | 'transcript' | 'policy';

export interface ArchiveFilters {
  query: string;
  chatId: string;
  authorWid: string;
  since: string;
  until: string;
  pageSize: string;
}

export interface ArchiveUrlState {
  tab: ArchiveTab;
  filters: ArchiveFilters;
  cursor: string;
}

export const DEFAULT_ARCHIVE_FILTERS: ArchiveFilters = {
  query: '',
  chatId: '',
  authorWid: '',
  since: '',
  until: '',
  pageSize: String(DEFAULT_ARCHIVE_PAGE_SIZE)
};

export function archiveUrlState(search: string): ArchiveUrlState {
  const params = new URLSearchParams(search);
  const tab = archiveTab(params.get('tab'));
  const parsedPageSize = Number(params.get('pageSize'));
  const pageSize = Number.isInteger(parsedPageSize) && parsedPageSize > 0
    ? Math.min(parsedPageSize, MAX_ARCHIVE_PAGE_SIZE)
    : DEFAULT_ARCHIVE_PAGE_SIZE;
  return {
    tab,
    filters: {
      query: params.get('query')?.trim() ?? '',
      chatId: params.get('chatId')?.trim() ?? '',
      authorWid: params.get('authorWid')?.trim() ?? '',
      since: params.get('since')?.trim() ?? '',
      until: params.get('until')?.trim() ?? '',
      pageSize: String(pageSize)
    },
    cursor: params.get('cursor')?.trim() ?? ''
  };
}

export function archiveSearchParams(
  currentSearch: string,
  state: ArchiveUrlState
): URLSearchParams {
  const params = new URLSearchParams(currentSearch);
  setOptionalParam(params, 'tab', state.tab === 'conversations' ? '' : state.tab);
  setOptionalParam(params, 'query', state.filters.query);
  setOptionalParam(params, 'chatId', state.filters.chatId);
  setOptionalParam(params, 'authorWid', state.filters.authorWid);
  setOptionalParam(params, 'since', state.filters.since);
  setOptionalParam(params, 'until', state.filters.until);
  setOptionalParam(
    params,
    'pageSize',
    state.filters.pageSize === String(DEFAULT_ARCHIVE_PAGE_SIZE) ? '' : state.filters.pageSize
  );
  setOptionalParam(params, 'cursor', state.cursor);
  return params;
}

export function sameArchiveFilters(left: ArchiveFilters, right: ArchiveFilters): boolean {
  return left.query === right.query &&
    left.chatId === right.chatId &&
    left.authorWid === right.authorWid &&
    left.since === right.since &&
    left.until === right.until &&
    left.pageSize === right.pageSize;
}

export function archiveUrlStateAfterRuntimeChange(state: ArchiveUrlState): ArchiveUrlState {
  return {
    tab: state.tab,
    filters: DEFAULT_ARCHIVE_FILTERS,
    cursor: ''
  };
}

export function archiveRuntimeBindingChanged(
  previousRuntimeBindingId: string | undefined,
  runtimeBindingId: string | undefined
): boolean {
  return previousRuntimeBindingId !== undefined && previousRuntimeBindingId !== runtimeBindingId;
}

export function archiveDateInputValue(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(value.trim());
  return match?.[1] ?? '';
}

export function archiveBodyPreview(value: unknown, maxCharacters = 420): { text: string; truncated: boolean } {
  const text = typeof value === 'string' ? value : '';
  const characters = Array.from(text);
  if (characters.length <= maxCharacters) {
    return { text, truncated: false };
  }
  return {
    text: `${characters.slice(0, Math.max(0, maxCharacters - 1)).join('').trimEnd()}\u2026`,
    truncated: true
  };
}

function archiveTab(value: string | null): ArchiveTab {
  return value === 'transcript' || value === 'policy' ? value : 'conversations';
}

function setOptionalParam(params: URLSearchParams, key: string, value: string): void {
  const normalized = value.trim();
  if (normalized) {
    params.set(key, normalized);
  } else {
    params.delete(key);
  }
}
