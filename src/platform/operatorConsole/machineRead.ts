import type { OperatorConsoleManifest } from './types';
import { LEGACY_MACHINE_READ } from './legacyMachineReadSettings';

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

/** `readablePluginIds`: plugins with machine-readable settings (machineReadablePlugins); their settings pages show. */
export function machineReadManifest(manifest: OperatorConsoleManifest, readablePluginIds: ReadonlySet<string> = new Set()): OperatorConsoleManifest {
  const readableSettings = (page: OperatorConsoleManifest['modules'][number]['pages'][number]) =>
    page.renderer === 'pluginSettings' && typeof page.rendererOptions?.pluginId === 'string' && readablePluginIds.has(page.rendererOptions.pluginId);
  return { ...manifest, modules: manifest.modules.flatMap((module) => {
    const pages = module.pages.filter((page) => MACHINE_PAGE_PATHS.has(page.path) || readableSettings(page))
      .map((page) => readableSettings(page)
        ? { ...page, apiPath: '/api/v1/plugin-store', routeAliases: [], mutation: 'none' as const,
          rendererOptions: { machineRead: true, pluginId: page.rendererOptions!.pluginId } }
        : { ...page, rendererOptions: { machineRead: true } });
    return pages.length ? [{ ...module, pages, actions: [],
      permissions: module.permissions.filter((permission) =>
        ['operator_console.read', 'permission.inspect', 'plugin.inspect'].includes(permission)) }] : [];
  }) };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

interface ReadSetting { section: string; label: string; value?: string | number | boolean }
interface ReadableControl { path: string; section: string; label: string; strings: ReadonlySet<string> }

/** The installed, trusted release of each plugin with its machine-readable controls (declared, or the legacy list). */
function readableControls(source: Record<string, unknown>): Map<string, { name: string; controls: ReadableControl[] }> {
  const result = new Map<string, { name: string; controls: ReadableControl[] }>();
  const installations = Array.isArray(source.installations) ? source.installations.map(object) : [];
  for (const installation of installations) {
    if (installation.status !== 'INSTALLED' || (installation.trustLevel !== 'OFFICIAL' && installation.trustLevel !== 'VERIFIED')) continue;
    const pluginId = typeof installation.pluginId === 'string' ? installation.pluginId : '';
    const manifest = object(installation.packageManifestJson);
    const controls = Array.isArray(object(manifest.operatorConsole).controls) ? (object(manifest.operatorConsole).controls as unknown[]).map(object) : [];
    const labelled = controls.filter(control => typeof control.path === 'string' && typeof control.section === 'string' && typeof control.label === 'string');
    const declared = labelled.filter(control => control.machineRead === true);
    const chosen = declared.length ? declared.map(control => ({ control, strings: declaredStrings(control) }))
      : pluginId === LEGACY_MACHINE_READ.pluginId
        ? labelled.filter(control => LEGACY_MACHINE_READ.paths.has(control.path as string)).map(control => ({ control, strings: LEGACY_MACHINE_READ.strings }))
        : [];
    if (!chosen.length) continue;
    result.set(pluginId, { name: typeof manifest.name === 'string' ? manifest.name : pluginId,
      controls: chosen.map(({ control, strings }) => ({ path: control.path as string, section: control.section as string, label: control.label as string, strings })) });
  }
  return result;
}

/** A declared control's allowed string values: its ui.options and its schema.enum (plain strings or { value }). */
function declaredStrings(control: Record<string, unknown>): Set<string> {
  const values = (list: unknown) => (Array.isArray(list) ? list : [])
    .flatMap(entry => typeof entry === 'string' ? [entry] : typeof object(entry).value === 'string' ? [object(entry).value as string] : []);
  return new Set([...values(object(control.ui).options), ...values(object(control.schema).enum)]);
}

/** Plugins whose settings the machine reader may show. */
export function machineReadablePlugins(input: unknown): Set<string> {
  return new Set(readableControls(object(input)).keys());
}

/** Only public control labels and scalar scope overrides of controls the plugin marked machine-readable. */
function pluginSettings(source: Record<string, unknown>, pluginId: string, scopeId: string): { name: string; settings: ReadSetting[] } | undefined {
  const readable = readableControls(source).get(pluginId);
  if (!readable) return undefined;
  const instances = Array.isArray(source.instances) ? source.instances.map(object) : [];
  const row = instances.find(i => i.pluginId === pluginId && i.scopeId === scopeId);
  if (!row) return { name: readable.name, settings: [] };
  return { name: readable.name, settings: readable.controls.map(control => {
    const value = control.path.split('.').reduce<unknown>((data, key) => object(data)[key], row.configJson);
    const safeValue = typeof value === 'boolean' || (typeof value === 'number' && Number.isSafeInteger(value)) ||
      (typeof value === 'string' && control.strings.has(value));
    return { section: control.section, label: control.label, ...(safeValue ? { value: value as string | number | boolean } : {}) };
  }) };
}

/**
 * `pluginId`: whose settings to read; without it, the one plugin with readable settings (the reader's earlier
 * single-plugin behaviour), else none.
 */
export function machineReadPluginStore(input: unknown, scopeId?: string, pluginId?: string): {
  plugins: Record<string, unknown>[]; settings?: ReadSetting[]; settingsPluginName?: string;
} {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const plugins = Array.isArray(source.plugins) ? source.plugins : [];
  const readable = [...machineReadablePlugins(source)];
  const target = pluginId ?? (readable.length === 1 ? readable[0] : undefined);
  const read = scopeId && target ? pluginSettings(source, target, scopeId) : undefined;
  return { ...(scopeId ? { settings: read?.settings ?? [] } : {}), ...(read ? { settingsPluginName: read.name } : {}),
    plugins: plugins.flatMap((value): Record<string, unknown>[] => {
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
