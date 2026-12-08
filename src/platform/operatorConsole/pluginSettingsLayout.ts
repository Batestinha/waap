import type { ControlDescriptor, PluginSettingsSection } from '../../../packages/plugin-sdk/src/controls-types';

export const pluginSettingsPath = (pluginId: string): string => `/bot/plugins/${encodeURIComponent(pluginId)}/settings`;

/** A section may name the page (tab) it is shown on; sections naming the same page share it, each under its own heading. */
export type SettingsSection = PluginSettingsSection & { page?: string | undefined };

/** Old packages acquire a workspace from their existing ordering metadata. */
export function pluginSettingsSections(
  controls: Array<Pick<ControlDescriptor, 'id' | 'section' | 'order' | 'ui'>>,
  declared: SettingsSection[] = []
): SettingsSection[] {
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
      section = { id, title: control.section || 'General', controlIds: [] } as SettingsSection;
      sections.push(section);
    }
    section.controlIds.push(control.id);
    assigned.add(control.id);
  }
  return sections;
}

export interface PluginSettingsPage { id: string; title: string; sections: SettingsSection[]; }

/** A plugin this small reads better as one page with headings than as a menu. */
const ONE_PAGE_CONTROLS = 10;
/** Settings every plugin keeps in the same place: whether it runs, then in which way and where it does not. */
const GENERAL_LAST = ['dryRun', 'exemptGroupChatIds'];
const GENERAL_TITLES = new Set(['general', 'overview', 'defaults', 'basics']);
const ADVANCED_TITLE = /\b(advanced|cache|caching|diagnostics|limits|providers?|retention)\b/i;

/**
 * The one order every plugin's settings follow, whatever the package declares: General (the plugin's
 * switch first), its feature pages in its own order, Messages, Integrations, Advanced.
 * A section that names its page joins it (General, Advanced or a feature page of that title); otherwise each feature
 * section is a page of its own. A shared page takes the id of its first section.
 * Section IDs never change, so message placements and saved links keep working.
 */
export function pluginSettingsPages(input: {
  pluginId: string;
  pluginName: string;
  controls: Array<Pick<ControlDescriptor, 'id' | 'ui'>>;
  sections: SettingsSection[];
  integrations?: PluginSettingsSection[] | undefined;
}): PluginSettingsPage[] {
  const name = input.pluginName.trim().toLowerCase();
  const kindOf = (section: SettingsSection): 'general' | 'feature' | 'messages' | 'integrations' | 'advanced' => {
    const page = section.page?.trim().toLowerCase();
    if (page && section.id !== 'general') {
      if (GENERAL_TITLES.has(page) || page === name) return 'general';
      if (page === 'messages' || page === 'integrations') return page;
      return page === 'advanced' ? 'advanced' : 'feature';
    }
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
  const featurePages: PluginSettingsPage[] = [];
  const shared = new Map<string, PluginSettingsPage>();
  for (const section of of('feature')) {
    const title = section.page?.trim();
    const joined = title ? shared.get(title.toLowerCase()) : undefined;
    if (joined) { joined.sections.push(section); continue; }
    const row = { id: section.id, title: title || section.title, sections: [section] };
    featurePages.push(row);
    if (title) shared.set(title.toLowerCase(), row);
  }
  const page = (id: string, title: string, rows: PluginSettingsSection[]): PluginSettingsPage[] => rows.length ? [{ id, title, sections: rows }] : [];
  const general = of('general');
  const features = of('feature');
  const main = [...general, ...features];
  const shown = new Set(main.flatMap(section => section.controlIds));
  const plain = input.controls.every(control => !shown.has(control.id) || control.ui.widget !== 'builder' && !control.ui.builderId)
    && !input.controls.some(control => control.ui.textDefinitions?.some(definition => definition.placement));
  return [
    ...(plain && shown.size <= ONE_PAGE_CONTROLS ? page('general', 'General', main)
      : [...page('general', 'General', general), ...featurePages]),
    ...page('messages', 'Messages', of('messages')),
    ...page('integrations', 'Integrations', [...of('integrations'), ...(input.integrations ?? [])]),
    ...page('advanced', 'Advanced', of('advanced'))
  ];
}
