import { describe, expect, it } from 'vitest';
import { pluginPackageModuleManifest } from '../src/platform/operatorConsole/pluginPackagePages';
import { OperatorConsolePluginPageService } from '../src/platform/operatorConsole/pluginPageService';
import { pluginSettingsSections } from '../src/platform/operatorConsole/pluginSettingsLayout';
import { pluginOperatorConsoleMetadataSchema } from '../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata';

const control = (path: string, section = 'General', order = 10, ui: Record<string, unknown> = {}) => ({
  id: `plugin.example.test.${path}`, path, section, order, label: path, description: `Configure ${path}`,
  schema: { type: 'string' }, ui: { widget: 'text', helpText: `Configure ${path}`, ...ui }
});
const metadata = (extra: Record<string, unknown> = {}) => pluginOperatorConsoleMetadataSchema.parse({
  configPaths: ['first', 'second'], controls: [control('second', 'Later', 20), control('first', 'Earlier', 10)], ...extra
});
const page = (operatorConsole = metadata()) => pluginPackageModuleManifest({
  pluginId: 'example.test', pluginName: 'Example Plugin', pluginDescription: 'Example settings', operatorConsole
})!;

describe('platform plugin settings workspaces', () => {
  it('declares the scoped personality panel in the bundled AI Assistant settings page', async () => {
    const modules = await new OperatorConsolePluginPageService({} as never).moduleManifests();
    const page = modules.flatMap(module => module.pages).find(row => row.path === '/bot/plugins/official.nl-assistant/settings');
    expect(page?.rendererOptions?.settingsSections).toContainEqual({ id: 'personality', title: 'Personality', controlIds: [
      'plugin.official.nl-assistant.personality',
      ...['tone', 'warmth', 'enthusiasm', 'emoji', 'visuals', 'headings', 'lists'].map(field => 'plugin.official.nl-assistant.replyStyle.' + field)
    ] });
  });

  it('generates a sidebar workspace for a controls-only package in declared control order', () => {
    const result = page().pages[0]!;
    expect(result).toMatchObject({ title: 'Example Plugin', navLabel: 'Example Plugin', renderer: 'pluginSettings', path: '/bot/plugins/example.test/settings' });
    expect(result.rendererOptions?.settingsSections).toEqual([
      { id: 'earlier', title: 'Earlier', controlIds: ['plugin.example.test.first'] },
      { id: 'later', title: 'Later', controlIds: ['plugin.example.test.second'] }
    ]);
  });
  it('preserves legacy URLs while replacing the legacy settings page exactly once', () => {
    const result = page(metadata({ pages: [{ title: 'Old settings', description: 'Legacy page', path: '/plugins/example/settings',
      apiPath: '/api/v1/operator-console/controls', renderer: 'workbench', order: 10,
      rendererOptions: { settingsSections: [{ title: 'General', controlIds: ['plugin.example.test.first', 'plugin.example.test.second'] }] } }] }));
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.routeAliases).toEqual([{ path: '/plugins/example/settings' }]);
  });
  it('supports explicit order and appends controls added by a later package version', () => {
    const result = page(metadata({ settings: { sections: [{ id: 'main', title: 'Main', controlIds: ['plugin.example.test.first'] }] } }));
    expect(result.pages[0]!.rendererOptions?.settingsSections).toEqual([
      { id: 'main', title: 'Main', controlIds: ['plugin.example.test.first'] },
      { id: 'later', title: 'Later', controlIds: ['plugin.example.test.second'] }
    ]);
  });
  it('hides a covered control only when its owner builder exists', () => {
    const controls = metadata({ controls: [control('first', 'Main', 10, { widget: 'builder', builderId: 'example.editor.v1' }),
      control('second', 'Main', 20, { builderId: 'example.editor.v1', hideWhenBuilderMounted: true })] }).controls;
    const rows = controls.map(row => ({ ...row, id: row.id!, section: row.section! }));
    expect(pluginSettingsSections(rows)[0]!.controlIds).toEqual(['plugin.example.test.first']);
    expect(pluginSettingsSections(rows.slice(1))[0]!.controlIds).toEqual(['plugin.example.test.second']);
  });
  it('rejects unplaced messages, unknown slots, and repeated section membership', () => {
    const base = { configPaths: ['messages'], controls: [control('messages', 'General', 10, { textDefinitions: [
      { key: 'example.test.reply', label: 'Reply', topic: 'General', destination: 'Reply', order: 1, variables: [] }
    ] })], settings: { sections: [{ id: 'general', title: 'General', controlIds: ['plugin.example.test.messages'] }] } };
    expect(() => pluginOperatorConsoleMetadataSchema.parse(base)).toThrow(/placement/);
    const definition = (base.controls[0]!.ui as Record<string, unknown>).textDefinitions as Array<Record<string, unknown>>;
    definition[0]!.placement = { sectionId: 'general', controlId: 'plugin.example.test.messages', slotId: 'missing', groupId: 'replies', groupLabel: 'Replies' };
    expect(() => pluginOperatorConsoleMetadataSchema.parse(base)).toThrow(/slot/);
    delete (definition[0]!.placement as Record<string, unknown>).slotId;
    expect(pluginOperatorConsoleMetadataSchema.parse(base).settings?.sections).toHaveLength(1);
    base.settings.sections[0]!.controlIds.push('plugin.example.test.messages');
    expect(() => pluginOperatorConsoleMetadataSchema.parse(base)).toThrow(/Duplicate/);
  });
});
