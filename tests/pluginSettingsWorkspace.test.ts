import { workspacePresentation } from '../src/platform/operatorConsole/workspacePresentation';
import { describe, expect, it } from 'vitest';
import { pluginPackageModuleManifest } from '../src/platform/operatorConsole/pluginPackagePages';
import { OperatorConsolePluginPageService } from '../src/platform/operatorConsole/pluginPageService';
import { pluginSettingsPages, pluginSettingsSections } from '../src/platform/operatorConsole/pluginSettingsLayout';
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
  it('gives an extension-only package a configuration page and keeps its target-bound panels out of settings', () => {
    const tools = [{ id: 'events', label: 'Events', panelIds: ['first'], targets: ['group' as const] }];
    const settings = { sections: [{ id: 'tasks', title: 'Tasks', controlIds: ['plugin.example.test.first'] }] };
    for (const controls of [[], [control('first')]]) {
      const result = page({ ...metadata({ controls, configPaths: controls.map(row => row.path) }), settings, tools });
      expect(result.pages.map(row => row.renderer)).toEqual(['pluginSettings', 'pluginExtension']);
      for (const entry of workspacePresentation(result).pages) {
        expect(entry).toMatchObject({ workspace: { id: 'whatsapp' }, navHidden: true, navParentId: 'scopes' });
      }
      expect(result.pages[0]?.rendererOptions?.settingsSections).toEqual([]);
      expect(result.pages[1]).toMatchObject({
        path: '/plugins/example.test/extensions/events',
        routeAliases: [{ path: '/plugins/example.test/tools/events' }],
        rendererOptions: { extensionId: 'events', targets: ['group'], installationExtension: false }
      });
    }
  });

  it('places configuration once, keeps tasks contextual and separates installation settings', () => {
    const panel = (id: string, purpose: string) => ({ id, purpose, label: id, section: 'Delivery', order: 10,
      description: id, builderId: 'generic.console-view.v1', stateOperation: 'read', builderEndpoints: { state: '/read' } });
    const extension = (id: string, target: string, ...panelIds: string[]) => ({ id, label: id, targets: [target], panelIds });
    const result = page(metadata({
      panels: [panel('address', 'configuration'), panel('send', 'task'), panel('access', 'configuration'), panel('choice', 'configuration')],
      extensions: [extension('delivery', 'group', 'address', 'send', 'choice'), extension('person', 'person', 'address'),
        extension('admin', 'installation', 'access')],
      settings: { sections: [{ id: 'routing', title: 'Routing', controlIds: ['plugin.example.test.address', 'plugin.example.test.send'] }] }
    }));
    expect(result.pages[0]?.rendererOptions?.settingsSections).toEqual([
      { id: 'routing', title: 'Routing', controlIds: ['plugin.example.test.address'] },
      { id: 'delivery', title: 'Delivery', controlIds: ['plugin.example.test.choice'] },
      { id: 'earlier', title: 'Earlier', controlIds: ['plugin.example.test.first'] },
      { id: 'later', title: 'Later', controlIds: ['plugin.example.test.second'] }
    ]);
    expect(result.pages[1]?.rendererOptions).toMatchObject({
      configurationControlIds: ['plugin.example.test.address', 'plugin.example.test.choice'],
      controlIds: ['plugin.example.test.address', 'plugin.example.test.send', 'plugin.example.test.choice']
    });
    expect(result.pages[3]?.rendererOptions).toMatchObject({ installationExtension: true,
      configurationControlIds: ['plugin.example.test.access'] });
  });

  it('omits the assistant settings page when the package is absent', async () => {
    const modules = await new OperatorConsolePluginPageService({} as never).moduleManifests();
    const page = modules.flatMap(module => module.pages).find(row => row.path === '/bot/plugins/official.nl-assistant/settings');
    expect(page).toBeUndefined();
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

describe('the one order every plugin settings page follows', () => {
  const id = (path: string) => `plugin.example.weather.${path}`;
  const section = (title: string, paths: string[], sectionId = title.toLowerCase().replace(/[^a-z0-9]+/g, '-')) => ({ id: sectionId, title, controlIds: paths.map(id) });
  const pages = (sections: Array<ReturnType<typeof section>>, extra: Partial<Parameters<typeof pluginSettingsPages>[0]> = {}) => pluginSettingsPages({
    pluginId: 'example.weather', pluginName: 'Weather', sections,
    controls: sections.flatMap(row => row.controlIds).map(controlId => ({ id: controlId, ui: { widget: 'text' as const } })), ...extra
  });
  const many = (prefix: string) => Array.from({ length: 6 }, (_, index) => `${prefix}${index}`);

  it('puts General first, then features, Messages, Integrations and Advanced, whatever the package declares', () => {
    const result = pages([section('Diagnostics', ['lastFailure']), section('Messages', ['messages']), section('Weather units', many('unit')),
      section('Marine metrics', many('tide')), section('Weather provider', ['baseUrl']), section('Weather', ['style'])],
    { integrations: [{ id: 'integration-example.peer', title: 'Peer', controlIds: ['plugin.example.peer.on'] }] });
    expect(result.map(page => page.title)).toEqual(['General', 'Units', 'Marine metrics', 'Messages', 'Integrations', 'Advanced']);
    expect(result.at(-1)!.sections.map(row => [row.id, row.title])).toEqual([['diagnostics', 'Diagnostics'], ['weather-provider', 'Provider']]);
  });

  it('keeps the plugin switch first and test mode and excluded groups last on General', () => {
    const result = pages([section('People', ['exemptGroupChatIds', 'reports.enabled', 'dryRun', 'enabled', ...many('person')]), section('Actions', many('action'))]);
    expect(result[0]).toMatchObject({ id: 'general', title: 'General' });
    expect(result[0]!.sections[0]!.controlIds).toEqual([id('enabled'), id('dryRun'), id('exemptGroupChatIds')]);
    expect(result[1]!.sections[0]!.controlIds).toContain(id('reports.enabled'));
  });

  it('shows a small plugin as one page, but keeps pages for panels and placed messages', () => {
    const small = [section('Bot defaults', ['enabled', 'size']), section('Parents', ['create'])];
    expect(pages(small).map(page => [page.id, page.sections.map(row => row.id)])).toEqual([['general', ['general', 'bot-defaults', 'parents']]]);
    const panel = small.flatMap(row => row.controlIds).map(controlId => ({ id: controlId, ui: controlId === id('create')
      ? { widget: 'builder' as const, builderId: 'generic.console-view.v1' } : { widget: 'text' as const } }));
    expect(pages(small, { controls: panel }).map(page => page.id)).toEqual(['general', 'bot-defaults', 'parents']);
  });

  it('puts sections that name the same page on one page, in the package order, under the first one\'s id', () => {
    const named = (title: string, paths: string[], page?: string) => ({ ...section(title, paths), ...(page ? { page } : {}) });
    const result = pages([named('General', ['enabled']), named('New events', many('event'), 'General'), named('Links', many('link'), 'Spam and raids'),
      named('Group rules', many('rule')), named('Flood', many('flood'), 'Spam and raids'), named('Raids', many('raid'), 'spam and raids'),
      named('Cache', many('cache'), 'Advanced'), named('Overview', many('view'), 'Dashboard')]);
    expect(result.map(row => [row.id, row.title, row.sections.map(item => item.id)])).toEqual([
      ['general', 'General', ['general', 'new-events']],
      ['links', 'Spam and raids', ['links', 'flood', 'raids']],
      ['group-rules', 'Group rules', ['group-rules']],
      ['overview', 'Dashboard', ['overview']],
      ['advanced', 'Advanced', ['cache']]
    ]);
    // A link to any of a shared page's sections still opens that page; the package's sections are left as given.
    expect(result.find(row => row.sections.some(item => item.id === 'raids'))!.id).toBe('links');
  });

  it('lets a section join the page another section opened under its own title, and never merges two without a page', () => {
    const named = (title: string, paths: string[], page?: string) => ({ ...section(title, paths), ...(page ? { page } : {}) });
    const result = pages([named('Events', many('event')), named('Adopt an existing event', many('adopt'), 'Events'),
      named('Profiles', many('profile'), 'Event profiles'), named('Event profiles', many('calendar')), named('Event profiles', many('extra'), undefined)]);
    expect(result.map(row => [row.id, row.title, row.sections.map(item => item.title)])).toEqual([
      ['events', 'Events', ['Events', 'Adopt an existing event']],
      ['profiles', 'Event profiles', ['Profiles', 'Event profiles', 'Event profiles']]
    ]);
    const plain = pages([named('Twice', many('a')), { ...named('Twice', many('b')), id: 'twice-2' }]);
    expect(plain.map(row => row.id)).toEqual(['twice', 'twice-2']);
  });

  it('accepts a section\'s page in a package and hands it to the console', () => {
    const declared = metadata({ settings: { sections: [{ id: 'early', title: 'Earlier', controlIds: ['plugin.example.test.first'], page: 'Together' },
      { id: 'late', title: 'Later', controlIds: ['plugin.example.test.second'], page: 'Together' }] } });
    expect(page(declared).pages[0]!.rendererOptions!.settingsSections).toEqual([
      { id: 'early', title: 'Earlier', controlIds: ['plugin.example.test.first'], page: 'Together' },
      { id: 'late', title: 'Later', controlIds: ['plugin.example.test.second'], page: 'Together' }
    ]);
    expect(() => metadata({ settings: { sections: [{ id: 'early', title: 'Earlier', controlIds: [], page: ' ' }] } })).toThrow();
  });

  it('loses no setting, repeats none and leaves the sections it was given alone', () => {
    const input = [section('Limits and retention', ['max', 'exemptGroupChatIds']), section('Closing', ['tie', 'enabled'])];
    const before = structuredClone(input);
    const placed = pages(input).flatMap(page => page.sections).flatMap(row => row.controlIds);
    expect([...placed].sort()).toEqual(input.flatMap(row => row.controlIds).sort());
    expect(input).toEqual(before);
  });
});
