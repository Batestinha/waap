import type { OperatorConsoleManifest } from './types';

const settingsPath = '/bot/plugins/official.community-admin/settings';
const MACHINE_PAGE_PATHS = new Set(['/bot/access', '/plugins/wabs', settingsPath]);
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
      .map((page) => page.path === settingsPath
        ? { ...page, apiPath: '/api/v1/plugin-store', routeAliases: [], mutation: 'none' as const,
          rendererOptions: { machineRead: true, pluginId: 'official.community-admin' } }
        : { ...page, rendererOptions: { machineRead: true } });
    return pages.length ? [{ ...module, pages, actions: [],
      permissions: module.permissions.filter((permission) =>
        ['operator_console.read', 'permission.inspect', 'plugin.inspect'].includes(permission)) }] : [];
  }) };
}

const safeAdministrationSettings = new Set([
  'enabled', 'dryRun', 'joinApproval.policy', 'joinApproval.autoApprove', 'suspension.defaultDays',
  'suspension.maxDays', 'reports.enabled', 'maxParticipants', 'creationPolicy.joinApproval',
  'creationPolicy.infoEditPermission', 'requireConfirmForHighRisk', 'fanout.enabled',
  'raid.enabled', 'etiquette.enabled'
]);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

interface ReadSetting { section: string; label: string; value?: string | number | boolean }

/** Only public control labels and explicitly permitted scalar scope overrides reach this reader. */
function administrationSettings(source: Record<string, unknown>, scopeId: string): ReadSetting[] {
  const instances = Array.isArray(source.instances) ? source.instances.map(object) : [];
  const row = instances.find(i => i.pluginId === 'official.community-admin' && i.scopeId === scopeId);
  if (!row) return [];
  const installations = Array.isArray(source.installations) ? source.installations.map(object) : [];
  const installation = installations.find(i => i.pluginId === 'official.community-admin' && i.status === 'INSTALLED' &&
    (i.trustLevel === 'OFFICIAL' || i.trustLevel === 'VERIFIED'));
  const controls = object(object(installation?.packageManifestJson).operatorConsole).controls;
  if (!Array.isArray(controls)) return [];
  return controls.map(object).flatMap(control => {
    if (typeof control.path !== 'string' || !safeAdministrationSettings.has(control.path) ||
        typeof control.section !== 'string' || typeof control.label !== 'string') return [];
    const value = control.path.split('.').reduce<unknown>((data,key) => object(data)[key], row.configJson);
    const safeValue = typeof value === 'boolean' || (typeof value === 'number' && Number.isSafeInteger(value)) ||
      (typeof value === 'string' && ['require','leave','all_members','admins_only'].includes(value));
    return [{ section: control.section, label: control.label, ...(safeValue ? { value: value as string | number | boolean } : {}) }];
  });
}

export function machineReadPluginStore(input: unknown, scopeId?: string): { plugins: Record<string, unknown>[]; settings?: ReadSetting[] } {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const plugins = Array.isArray(source.plugins) ? source.plugins : [];
  return { ...(scopeId ? { settings: administrationSettings(source,scopeId) } : {}), plugins: plugins.flatMap((value): Record<string, unknown>[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const key of ['pluginId', 'name', 'description', 'version', 'installedVersion',
      'latestVersion', 'latestCompatibleVersion', 'supersededBy', 'replacementName', 'installed', 'category', 'tags', 'compatible', 'updateAvailable']) {
      if (record[key] !== undefined) safe[key] = record[key];
    }
    if (Array.isArray(record.dependencies)) {
      safe.dependencies = record.dependencies.map(object).flatMap(dep =>
        typeof dep.pluginId === 'string' && typeof dep.versionRange === 'string'
          ? [{ pluginId: dep.pluginId, versionRange: dep.versionRange, optional: dep.optional === true }] : []);
    }
    if (record.author && typeof record.author === 'object' && !Array.isArray(record.author)) {
      const name = (record.author as Record<string, unknown>).name;
      if (typeof name === 'string') safe.author = { name };
    }
    return [safe];
  }) };
}
