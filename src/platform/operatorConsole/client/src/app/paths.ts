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
  'bot-accounts': '/whatsapp/accounts',
  'bot-profiles': '/bot/profiles',
  groups: '/whatsapp/groups',
  scopes: '/bot/scopes',
  'access-permissions': '/bot/access',
  'plugin-catalog': '/bot/plugins/wabs',
  'chat-archive': '/whatsapp/archive',
  'runtime-policy': '/runtime/policy',
  'audit-ops': '/bot/developer/audit-ops',
  'command-parity': '/bot/developer/command-parity',
  'advanced-catalog': '/bot/developer/catalog',
  'developer-actions': '/bot/developer/actions',
  'plugin-sideload': '/bot/plugins/sideload'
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
