import type { OperatorConsolePageDescriptor } from '../types';

export function routeForPage(page: OperatorConsolePageDescriptor | string): string {
  if (typeof page !== 'string') {
    return page.path.startsWith('/') ? page.path : `/pages/${encodeURIComponent(page.id)}`;
  }
  return `/pages/${encodeURIComponent(page)}`;
}

export function pageIdForPath(pathname: string, pages: OperatorConsolePageDescriptor[]): string {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    return '';
  }
  const matched = pages.find((page) => routeForPage(page) === normalized);
  if (matched) {
    return matched.id;
  }
  if (normalized.startsWith('/pages/')) {
    return decodeURIComponent(normalized.replace(/^\/pages\//, ''));
  }
  return '';
}

export function inboxListSearch(params: URLSearchParams): URLSearchParams {
  const list = new URLSearchParams(params);
  for (const key of ['chatId', 'panel', 'focusMessage', 'messageId', 'messageSnapshot', 'mediaSnapshot', 'info', 'unit']) list.delete(key);
  list.set('inbox', 'list');
  return list;
}
