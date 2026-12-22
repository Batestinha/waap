import { panelTask } from './chatSurfacesContract';
import { consoleExtensionId } from '../../../packages/plugin-sdk/src/console-extensions';
import { consoleExtensions } from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';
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

export function pluginExtensionPath(pluginId: string, extensionId: string): string {
  return `/plugins/${encodeURIComponent(pluginId)}/extensions/${encodeURIComponent(extensionId)}`;
}

/** Keep source compatibility for host integrations that still use the old helper. */
export const pluginToolPath = pluginExtensionPath;

export function pluginPackageModuleManifest(input: {
  pluginId: string;
  pluginName: string;
  pluginDescription: string;
  operatorConsole: PluginOperatorConsoleMetadata;
  bundledControls?: ControlDescriptor[];
  unitClock?: { timezoneConfigPaths: string[] } | undefined;
  messageNamespace?: string | undefined;
  configuredMessages?: boolean | undefined;
}): OperatorConsoleModuleManifest | null {
  const metadata = input.operatorConsole;
  const controls: Array<Pick<ControlDescriptor, 'id' | 'section' | 'order' | 'ui'>> = input.bundledControls ? [...input.bundledControls] : metadata.controls.filter(control => !input.unitClock?.timezoneConfigPaths.includes(control.path)).map(control => ({
    ...control, id: control.id ?? `plugin.${input.pluginId}.${control.path}`, section: control.section ?? input.pluginName
  }));
  if (input.messageNamespace && !input.configuredMessages) controls.push(messageCatalogControl(input.messageNamespace, input.pluginId));
  const legacy = metadata.pages.filter(page => Array.isArray(page.rendererOptions?.settingsSections));
  const extensions = consoleExtensions(metadata);
  // The target-bound builder is mounted by the workspace after a verified selection.
  // Installation operators use a separate endpoint, independent of the current profile.
  const settingsPanels = new Set<string>();
  const configurationIds = new Set(metadata.panels.filter(panel => panel.purpose === 'configuration').map(panel => panel.id));
  const installation = (extension: typeof extensions[number]) =>
    extension.targets.length === 1 && extension.targets[0] === 'installation' && metadata.extensions !== undefined;
  for (const extension of extensions) {
    if (installation(extension)) continue;
    for (const id of extension.panelIds) if (configurationIds.has(id)) settingsPanels.add(id);
  }
  for (const panel of metadata.panels) {
    if (!settingsPanels.has(panel.id)) continue;
    const id = `plugin.${input.pluginId}.${panel.id}`;
    if (!controls.some(control => control.id === id)) controls.push({
      id, section: panel.section ?? panel.label, order: panel.order, ui: { widget: 'builder', builderId: panel.builderId }
    });
  }
  const toolControls = new Set(extensions.flatMap(tool => tool.panelIds.filter(id => !settingsPanels.has(id)).map(id => `plugin.${input.pluginId}.${id}`)));
  const sections = pluginSettingsSections(controls.filter(control => !toolControls.has(control.id)), metadata.settings?.sections ?? legacy.flatMap(page =>
    (page.rendererOptions!.settingsSections as Array<{ title: string; controlIds: string[] }>).map(section => ({
      ...section, id: slug(section.title)
    })))).map(section => ({ ...section, controlIds: section.controlIds.filter(id => !toolControls.has(id)) })).filter(section => section.controlIds.length);
  const pages = metadata.pages.filter(page => !legacy.includes(page)).map(page => pluginPackagePageDescriptor(input.pluginId, page));
  if (controls.length || extensions.length) pages.unshift({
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
  for (const tool of extensions) {
    const installationExtension = installation(tool);
    const configurationControlIds = tool.panelIds.filter(id => configurationIds.has(id)).map(id => `plugin.${input.pluginId}.${id}`);
    const controlIds = tool.panelIds.map(id => `plugin.${input.pluginId}.${id}`);
    pages.push({
      id: `plugin.${input.pluginId}.tool.${tool.id}`, title: tool.label, navLabel: tool.label,
      description: input.pluginName, path: pluginExtensionPath(input.pluginId, tool.id), navHidden: true,
      routeAliases: [{ path: `/plugins/${encodeURIComponent(input.pluginId)}/tools/${encodeURIComponent(tool.id)}` }],
      apiPath: installationExtension
        ? `/api/v1/operator-console/plugins/${encodeURIComponent(input.pluginId)}/extensions/${encodeURIComponent(tool.id)}/controls`
        : '/api/v1/operator-console/controls',
      renderer: 'pluginExtension', order: 110,
      rendererOptions: { pluginId: input.pluginId, extensionId: tool.id, toolId: tool.id, installationExtension, targets: tool.targets, controlIds,
        ...(configurationControlIds.length ? { configurationControlIds } : {}),
        ...(metadata.chatPanels ? { chatLocations: metadata.chatPanels.filter(slot => consoleExtensionId(slot) === tool.id &&
          !slot.availableOperation && !slot.inherit && !['member','poll','chat-menu'].includes(slot.placement))
          .map(slot => ({ id: slot.id, placement: slot.placement, ...panelTask(slot), title: slot.title, targets: slot.targets,
            controlIds: slot.panelIds.map(id => `plugin.${input.pluginId}.${id}`)})) } : {}),
        queues: metadata.workQueues?.filter(queue => consoleExtensionId(queue) === tool.id) ?? [] },
      runtimeContext: installationExtension ? 'hidden' : 'single-required', mutation: 'durable'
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
