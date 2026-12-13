import { pluginSettingsPath, pluginSettingsSections } from './pluginSettingsLayout';
import { messageCatalogControl } from './controlCatalog/messageCatalogControls';
import type { ControlDescriptor } from '../../../packages/plugin-sdk/src/controls-types';
import type { OperatorConsoleModuleManifest, OperatorConsolePageDescriptor } from './types';
import type {
  OperatorConsolePluginPage,
  PluginOperatorConsoleMetadata
} from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';

const PLUGIN_NAV_GROUP = { id: 'bot', label: 'Bot', order: 30, icon: 'bot' as const };
const PLUGIN_NAV_SECTION = { id: 'plugins', label: 'Plugins', order: 50, icon: 'plugins' as const };

export function pluginToolPath(pluginId: string, toolId: string): string {
  return `/plugins/${encodeURIComponent(pluginId)}/tools/${encodeURIComponent(toolId)}`;
}

export function pluginPackageModuleManifest(input: {
  pluginId: string;
  pluginName: string;
  pluginDescription: string;
  operatorConsole: PluginOperatorConsoleMetadata;
  bundledControls?: ControlDescriptor[];
  scopeClock?: { timezoneConfigPaths: string[] } | undefined;
  messageNamespace?: string | undefined;
  configuredMessages?: boolean | undefined;
}): OperatorConsoleModuleManifest | null {
  const metadata = input.operatorConsole;
  const controls: Array<Pick<ControlDescriptor, 'id' | 'section' | 'order' | 'ui'>> = input.bundledControls ? [...input.bundledControls] : metadata.controls.filter(control => !input.scopeClock?.timezoneConfigPaths.includes(control.path)).map(control => ({
    ...control, id: control.id ?? `plugin.${input.pluginId}.${control.path}`, section: control.section ?? input.pluginName
  }));
  if (input.messageNamespace && !input.configuredMessages) controls.push(messageCatalogControl(input.messageNamespace, input.pluginId));
  const legacy = metadata.pages.filter(page => Array.isArray(page.rendererOptions?.settingsSections));
  const toolControls = new Set((metadata.tools ?? []).flatMap(tool => tool.panelIds.map(id => `plugin.${input.pluginId}.${id}`)));
  const sections = pluginSettingsSections(controls.filter(control => !toolControls.has(control.id)), metadata.settings?.sections ?? legacy.flatMap(page =>
    (page.rendererOptions!.settingsSections as Array<{ title: string; controlIds: string[] }>).map(section => ({
      ...section, id: slug(section.title)
    })))).map(section => ({ ...section, controlIds: section.controlIds.filter(id => !toolControls.has(id)) })).filter(section => section.controlIds.length);
  const pages = metadata.pages.filter(page => !legacy.includes(page)).map(page => pluginPackagePageDescriptor(input.pluginId, page));
  if (controls.length || metadata.tools?.length) pages.unshift({
    id: `plugin.${input.pluginId}.settings`, title: input.pluginName, navLabel: input.pluginName,
    description: `Configure ${input.pluginName} for a Bot Profile.`,
    path: pluginSettingsPath(input.pluginId),
    routeAliases: [...new Set([...(metadata.settings?.routeAliases ?? []), ...legacy.flatMap(page => page.path ?? [])])]
      .filter(path => path !== pluginSettingsPath(input.pluginId)).map(path => ({ path })),
    apiPath: '/api/v1/operator-console/controls', renderer: 'pluginSettings',
    rendererOptions: { pluginId: input.pluginId, settingsSections: sections },
    order: 100, navGroup: PLUGIN_NAV_GROUP, navSection: PLUGIN_NAV_SECTION,
    runtimeContext: 'single-required', mutation: 'durable'
  });
  for (const tool of metadata.tools ?? []) {
    const controlIds = tool.panelIds.map(id => `plugin.${input.pluginId}.${id}`);
    pages.push({
      id: `plugin.${input.pluginId}.tool.${tool.id}`, title: tool.label, navLabel: tool.label,
      description: input.pluginName, path: pluginToolPath(input.pluginId, tool.id), navHidden: true,
      apiPath: '/api/v1/operator-console/controls', renderer: 'pluginTool', order: 110,
      rendererOptions: { pluginId: input.pluginId, toolId: tool.id, targets: tool.targets, controlIds,
        ...(metadata.chatPanels ? { chatLocations: metadata.chatPanels.filter(slot => slot.toolId === tool.id &&
          !slot.availableOperation && !slot.inherit && !['member','poll','chat-menu'].includes(slot.placement))
          .map(slot => ({placement: slot.placement, title: slot.title, targets: slot.targets,
            controlIds: slot.panelIds.map(id => `plugin.${input.pluginId}.${id}`)})) } : {}),
        queues: metadata.workQueues?.filter(queue => queue.toolId === tool.id) ?? [] },
      runtimeContext: 'single-required', mutation: 'durable'
    });
  }
  if (!pages.length) return null;
  return {
    id: `plugin:${input.pluginId}`, title: input.pluginName, description: input.pluginDescription,
    navOrder: 95, permissions: ['operator_console.read', 'plugin.inspect'], pages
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
