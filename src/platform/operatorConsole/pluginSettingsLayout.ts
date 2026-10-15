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
