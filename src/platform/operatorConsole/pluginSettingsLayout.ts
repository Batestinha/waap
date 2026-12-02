import type { ControlDescriptor, PluginSettingsSection } from '../../../packages/plugin-sdk/src/controls-types';

export const pluginSettingsPath = (pluginId: string): string => `/bot/plugins/${encodeURIComponent(pluginId)}/settings`;

/** Old packages acquire a workspace from their existing ordering metadata. */
export function pluginSettingsSections(
  controls: Array<Pick<ControlDescriptor, 'id' | 'section' | 'order' | 'ui'>>,
  declared: PluginSettingsSection[] = []
): PluginSettingsSection[] {
  const sections = declared.map(section => ({ ...section, controlIds: [...section.controlIds] }));
  const assigned = new Set(sections.flatMap(section => section.controlIds));
  const builders = new Set(controls.filter(control => !control.ui.hideWhenBuilderMounted).map(control => control.ui.builderId).filter(Boolean));
  for (const control of [...controls].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) {
    if (assigned.has(control.id) || control.ui.textDefinitions?.every(definition => definition.placement) && control.ui.textDefinitions.length) continue;
    if (control.ui.hideWhenBuilderMounted && builders.has(control.ui.builderId)) continue;
    let section = sections.find(row => row.title === control.section);
    if (!section) {
      const base = control.section.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'general';
      let id = base;
      for (let suffix = 2; sections.some(row => row.id === id); suffix += 1) id = `${base}-${suffix}`;
      section = { id, title: control.section || 'General', controlIds: [] };
      sections.push(section);
    }
    section.controlIds.push(control.id);
    assigned.add(control.id);
  }
  return sections;
}

export interface PluginSettingsPage { id: string; title: string; sections: PluginSettingsSection[]; }

/** A plugin this small reads better as one page with headings than as a menu. */
const ONE_PAGE_CONTROLS = 10;
/** Settings every plugin keeps in the same place: whether it runs, then in which way and where it does not. */
const GENERAL_LAST = ['dryRun', 'exemptGroupChatIds'];
const GENERAL_TITLES = new Set(['general', 'overview', 'defaults', 'basics']);
const ADVANCED_TITLE = /\b(advanced|cache|caching|diagnostics|limits|providers?|retention)\b/i;

/**
 * The one order every plugin's settings follow, whatever the package declares: General (the plugin's
 * switch first), its feature pages in its own order, Messages, Integrations, Advanced.
 * Section IDs never change, so message placements and saved links keep working.
 */
export function pluginSettingsPages(input: {
  pluginId: string;
  pluginName: string;
  controls: Array<Pick<ControlDescriptor, 'id' | 'ui'>>;
  sections: PluginSettingsSection[];
  integrations?: PluginSettingsSection[] | undefined;
}): PluginSettingsPage[] {
  const name = input.pluginName.trim().toLowerCase();
  const kindOf = (section: PluginSettingsSection): 'general' | 'feature' | 'messages' | 'integrations' | 'advanced' => {
    const title = section.title.trim().toLowerCase();
    if (section.id === 'general' || GENERAL_TITLES.has(title) || title === name || name.startsWith(`${title} `)) return 'general';
    if (section.id === 'messages' || title === 'messages') return 'messages';
    if (section.id === 'integrations' || title === 'integrations') return 'integrations';
    return section.id === 'advanced' || ADVANCED_TITLE.test(title) ? 'advanced' : 'feature';
  };
  // "Weather units" inside Weather is just "Units".
  const sections = input.sections.map(section => {
    const rest = name && section.title.toLowerCase().startsWith(`${name} `) ? section.title.slice(name.length + 1).trim() : '';
    return { ...section, title: rest ? rest[0]!.toUpperCase() + rest.slice(1) : section.title, controlIds: [...section.controlIds] };
  });
  const prefix = `plugin.${input.pluginId}.`;
  const placed = new Set(sections.flatMap(section => section.controlIds));
  const first = [`${prefix}enabled`].filter(id => placed.has(id));
  const last = GENERAL_LAST.map(path => prefix + path).filter(id => placed.has(id));
  if (first.length || last.length) {
    let general = sections.find(section => section.id === 'general') ?? sections.find(section => kindOf(section) === 'general');
    if (!general) sections.unshift(general = { id: 'general', title: 'General', controlIds: [] });
    const moved = new Set([...first, ...last]);
    for (const section of sections) section.controlIds = section.controlIds.filter(id => !moved.has(id));
    general.controlIds = [...first, ...general.controlIds, ...last];
    sections.splice(sections.indexOf(general), 1);
    sections.unshift(general);
  }
  const of = (kind: ReturnType<typeof kindOf>) => sections.filter(section => kindOf(section) === kind);
  const page = (id: string, title: string, rows: PluginSettingsSection[]): PluginSettingsPage[] => rows.length ? [{ id, title, sections: rows }] : [];
  const general = of('general');
  const features = of('feature');
  const main = [...general, ...features];
  const shown = new Set(main.flatMap(section => section.controlIds));
  const plain = input.controls.every(control => !shown.has(control.id) || control.ui.widget !== 'builder' && !control.ui.builderId)
    && !input.controls.some(control => control.ui.textDefinitions?.some(definition => definition.placement));
  return [
    ...(plain && shown.size <= ONE_PAGE_CONTROLS ? page('general', 'General', main)
      : [...page('general', 'General', general), ...features.map(section => ({ id: section.id, title: section.title, sections: [section] }))]),
    ...page('messages', 'Messages', of('messages')),
    ...page('integrations', 'Integrations', [...of('integrations'), ...(input.integrations ?? [])]),
    ...page('advanced', 'Advanced', of('advanced'))
  ];
}
