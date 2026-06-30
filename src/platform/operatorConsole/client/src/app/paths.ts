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
    return 'overview';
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
