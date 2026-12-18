import { describe, expect, it } from 'vitest';
import { parseConsoleView } from '../packages/plugin-sdk/src/console-view';
import { parseStructuredListLayout } from '../packages/plugin-sdk/src/structured-list';
import {
  parsePluginRequires,
  pluginRequirementReason,
  pluginRequirements,
  type PluginRequirementState
} from '../packages/plugin-sdk/src/plugin-requires';
import { pluginPackageManifestSchema } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';

describe('requires (Core API 0.3.103)', () => {
  it('reads a short list of distinct plugin ids', () => {
    expect(parsePluginRequires(undefined, 'field')).toBeUndefined();
    expect(parsePluginRequires(['official.weather', 'official.calendar'], 'field')).toEqual(['official.weather', 'official.calendar']);
    expect(() => parsePluginRequires([], 'field')).toThrow('field.requires must list 1 to 4 plugin ids');
    expect(() => parsePluginRequires(['a.b', 'c.d', 'e.f', 'g.h', 'i.j'], 'field')).toThrow('1 to 4');
    expect(() => parsePluginRequires(['Weather'], 'field')).toThrow('field.requires[0] must be a plugin id');
    expect(() => parsePluginRequires(['official.weather', 'official.weather'], 'field')).toThrow('names a plugin twice');
  });

  it('says which plugins are off here or missing, and why', () => {
    const states = new Map<string, PluginRequirementState>([
      ['official.weather', { pluginId: 'official.weather', name: 'Weather', installed: true, enabled: false }],
      ['official.calendar', { pluginId: 'official.calendar', name: 'Calendar', installed: true, enabled: true }],
      ['official.community-governor', { pluginId: 'official.community-governor', name: 'Community Governor', installed: true, enabled: false }]
    ]);
    const rows = pluginRequirements(['official.weather', 'official.calendar', 'official.rockdb'], states);
    expect(rows).toEqual([
      { pluginId: 'official.weather', name: 'Weather', status: 'off' },
      { pluginId: 'official.calendar', name: 'Calendar', status: 'available' },
      { pluginId: 'official.rockdb', name: 'official.rockdb', status: 'missing' }
    ]);
    expect(pluginRequirementReason(rows)).toBe('Weather is turned off in this Bot Profile; official.rockdb is not installed.');
    expect(pluginRequirementReason(pluginRequirements(['official.weather', 'official.community-governor'], states)))
      .toBe('Weather and Community Governor are turned off in this Bot Profile.');
    expect(pluginRequirementReason(pluginRequirements(['official.calendar'], states))).toBeUndefined();
  });

  it('keeps requires on console-view fields, actions and blocks, and refuses a bad one', () => {
    const view = (blocks: unknown[]) => parseConsoleView({ kind: 'console-view.v1', blocks }, ['state', 'save', 'go']);
    const parsed = view([
      { type: 'form', id: 'f', requires: ['official.community-governor'], submit: { label: 'Save', endpoint: 'save' },
        fields: [{ key: 'group', label: 'Event group', kind: 'switch', requires: ['official.admin-assistant'] }] },
      { type: 'actions', requires: ['official.calendar'], items: [{ label: 'Go', endpoint: 'go', requires: ['official.weather'] }] }
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.view.blocks[0]).toMatchObject({ requires: ['official.community-governor'], fields: [{ requires: ['official.admin-assistant'] }] });
    expect(parsed.view.blocks[1]).toMatchObject({ requires: ['official.calendar'], items: [{ requires: ['official.weather'] }] });
    expect(view([{ type: 'actions', items: [{ label: 'Go', endpoint: 'go', requires: 'official.weather' }] }]))
      .toEqual({ ok: false, reason: 'view.blocks[0].items[0].requires must list 1 to 4 plugin ids' });
  });

  it('keeps requires on structured-list fields, sections and stages', () => {
    const v2 = parseStructuredListLayout({
      kind: 'structured-list.v2',
      item: { idPath: 'id', labelPath: 'name', noun: 'Profile', newItem: { id: '', name: '' }, fields: [] },
      view: { kind: 'timeline', settings: [{ title: 'Forecast', requires: ['official.weather'],
        fields: [{ path: 'reminder', label: 'Reminder', kind: 'number', requires: ['official.weather'] }] }],
      stages: [{ id: 'group', title: 'Event group', requires: ['official.community-governor', 'official.admin-assistant'],
        fields: [{ path: 'group', label: 'Event group', kind: 'select', options: [{ value: 'always', label: 'Always' }] }] }] }
    }, []);
    expect(v2.ok).toBe(true);
    if (!v2.ok || v2.layout.view.kind !== 'timeline') throw new Error(v2.ok ? 'not a timeline' : v2.reason);
    expect(v2.layout.view.settings?.[0]).toMatchObject({ requires: ['official.weather'], fields: [{ requires: ['official.weather'] }] });
    expect(v2.layout.view.stages[0]!.requires).toEqual(['official.community-governor', 'official.admin-assistant']);
  });

  it('lets a manifest setting require only declared dependencies or integrations', () => {
    const manifest = (requires: string[]) => ({
      schemaVersion: 1 as const, pluginId: 'vendor.plugin', name: 'Vendor Plugin', description: 'Safe description text',
      kind: 'managed_group' as const, version: '1.2.3', coreApiRange: '>=0.3.103', entrypoint: 'dist/index.js',
      messageNamespace: 'vendor.plugin', descriptionKey: 'vendor.plugin.description', commands: ['/vendor run'],
      eventSubscriptions: [], requiredPermissions: [], requiredBotCapabilities: [], dangerousActions: [], backgroundJobs: [],
      cancellation: { workflows: [] }, dataVersion: '1',
      dependencies: [{ pluginId: 'vendor.other', versionRange: '^1.0.0', optional: false }],
      integrations: [{ pluginId: 'official.weather', versionRange: '*', description: 'Forecasts.' }],
      operatorConsole: { configPaths: ['forecast'], internalConfigPaths: [], controls: [{
        path: 'forecast', label: 'Forecast', description: 'Post a forecast.', order: 10, schema: { type: 'boolean' },
        ui: { widget: 'toggle', helpText: 'Post a forecast.', requires }
      }] }
    });
    expect(pluginPackageManifestSchema.parse(manifest(['official.weather', 'vendor.other'])).operatorConsole.controls[0]!.ui.requires)
      .toEqual(['official.weather', 'vendor.other']);
    expect(() => pluginPackageManifestSchema.parse(manifest(['official.calendar'])))
      .toThrow('A setting may only require declared dependencies or integrations: official.calendar');
  });
});
