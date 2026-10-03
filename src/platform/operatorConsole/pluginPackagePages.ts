import type { OperatorConsoleModuleManifest, OperatorConsolePageDescriptor } from './types';
import type {
  OperatorConsolePluginPage,
  PluginOperatorConsoleMetadata
} from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';

const PLUGIN_NAV_GROUP = { id: 'bot', label: 'Bot', order: 30, icon: 'bot' as const };
const PLUGIN_NAV_SECTION = { id: 'plugins', label: 'Plugins', order: 50, icon: 'plugins' as const };

export function pluginPackageModuleManifest(input: {
  pluginId: string;
  pluginName: string;
  pluginDescription: string;
  operatorConsole: PluginOperatorConsoleMetadata;
}): OperatorConsoleModuleManifest | null {
  if (!input.operatorConsole.pages.length) {
    return null;
  }
  return {
    id: `plugin:${input.pluginId}`,
    title: input.pluginName,
    description: input.pluginDescription,
    navOrder: 95,
    permissions: ['operator_console.read', 'plugin.inspect'],
    pages: input.operatorConsole.pages.map((page) => pluginPackagePageDescriptor(input.pluginId, page))
  };
}

function pluginPackagePageDescriptor(pluginId: string, page: OperatorConsolePluginPage): OperatorConsolePageDescriptor {
  const id = page.id ?? `plugin.${pluginId}.${slug(page.title)}`;
  return {
    id,
    title: page.title,
    navLabel: page.navLabel ?? page.title,
    description: page.description,
    path: page.path ?? `/bot/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(id)}`,
    apiPath: page.apiPath ?? '/api/v1/operator-console/controls',
    renderer: page.renderer,
    ...(page.rendererOptions ? { rendererOptions: page.rendererOptions } : {}),
    ...(page.controlFilter ? { controlFilter: page.controlFilter } : {}),
    order: page.order,
    navGroup: page.navGroup ?? PLUGIN_NAV_GROUP,
    navSection: page.navSection ?? PLUGIN_NAV_SECTION,
    ...(page.refreshIntervalMs ? { refreshIntervalMs: page.refreshIntervalMs } : {}),
    mutation: page.mutation ?? 'none',
    ...(page.dangerous ? { dangerous: page.dangerous } : {}),
    ...(page.permission ? { permission: page.permission } : {}),
    ...(page.runtimeContext ? { runtimeContext: page.runtimeContext } : {})
  };
}

function slug(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized || 'page';
}
