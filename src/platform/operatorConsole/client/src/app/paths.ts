import type { OperatorConsolePageDescriptor } from '../types';

const EXPLICIT_PAGE_PATHS: Record<string, string> = {
  overview: '/home',
  database: '/runtime/database',
  'container-runtime': '/runtime/services',
  'platform-remote-access': '/runtime/remote-access',
  'app-bootstrap': '/runtime/bootstrap',
  'operator-console-settings': '/runtime/console',
  'secret-resolution': '/runtime/secrets',
  'database-settings': '/runtime/database-settings',
  'platform-language': '/runtime/language',
  'wa-accounts-bot-profiles': '/accounts/profiles',
  'groups-scopes': '/groups',
  groups: '/groups',
  scopes: '/groups/scopes',
  'access-permissions': '/access',
  permissions: '/access',
  'plugin-catalog': '/plugins/catalog',
  'plugin-management': '/plugins/installed',
  plugins: '/plugins/installed',
  'chat-archive': '/archive',
  'runtime-policy': '/runtime/policy',
  settings: '/runtime/policy',
  'audit-ops': '/observability',
  audit: '/observability/audit',
  outbox: '/observability/outbox',
  'command-parity': '/developer/command-parity',
  commands: '/developer/command-parity',
  'advanced-catalog': '/developer/catalog',
  catalog: '/developer/catalog',
  'developer-actions': '/developer/actions',
  'plugin-sideload': '/developer/plugin-sideload'
};

export function routeForPage(page: OperatorConsolePageDescriptor | string): string {
  const id = typeof page === 'string' ? page : page.id;
  return EXPLICIT_PAGE_PATHS[id] ?? `/pages/${encodeURIComponent(id)}`;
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
  const explicit = Object.entries(EXPLICIT_PAGE_PATHS).find(([, path]) => path === normalized);
  return explicit?.[0] ?? '';
}

export function hashPageId(): string {
  return window.location.hash.replace(/^#/, '').trim();
}
