import type { OperatorConsoleManifest } from './types';

const MACHINE_PAGE_PATHS = new Set(['/bot/access', '/plugins/wabs']);
const MACHINE_API_PATHS = new Set([
  '/api/v1/operator-console/session',
  '/api/v1/operator-console/manifest',
  '/api/v1/runtime-context',
  '/api/v1/permissions',
  '/api/v1/scopes/list',
  '/api/v1/plugin-store',
  '/api/v1/health'
]);

export function machineReadApiAllowed(method: string, path: string): boolean {
  return method === 'GET' && MACHINE_API_PATHS.has(path);
}

export function machineReadManifest(manifest: OperatorConsoleManifest): OperatorConsoleManifest {
  return { ...manifest, modules: manifest.modules.flatMap((module) => {
    const pages = module.pages.filter((page) => MACHINE_PAGE_PATHS.has(page.path))
      .map((page) => ({ ...page, rendererOptions: { machineRead: true } }));
    return pages.length ? [{ ...module, pages, actions: [],
      permissions: module.permissions.filter((permission) =>
        ['operator_console.read', 'permission.inspect', 'plugin.inspect'].includes(permission)) }] : [];
  }) };
}

export function machineReadPluginStore(input: unknown): { plugins: Record<string, unknown>[] } {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const plugins = Array.isArray(source.plugins) ? source.plugins : [];
  return { plugins: plugins.flatMap((value): Record<string, unknown>[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const key of ['pluginId', 'name', 'description', 'version', 'installedVersion',
      'latestVersion', 'latestCompatibleVersion', 'installed', 'category', 'tags', 'compatible', 'updateAvailable']) {
      if (record[key] !== undefined) safe[key] = record[key];
    }
    if (record.author && typeof record.author === 'object' && !Array.isArray(record.author)) {
      const name = (record.author as Record<string, unknown>).name;
      if (typeof name === 'string') safe.author = { name };
    }
    return [safe];
  }) };
}
