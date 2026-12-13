import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PluginsPage } from './PluginsPage';

const { usePageData, useOptionalPageData } = vi.hoisted(() => ({ usePageData: vi.fn(), useOptionalPageData: vi.fn() }));
vi.mock('../../app/hooks', () => ({ usePageData, useOptionalPageData }));

describe('machine reader plugin catalog', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  const store = {
    plugins: [{ pluginId: 'official.community-admin', name: 'Group Administration Assistant', description: 'Manage community groups', installed: true, installedVersion: '1.0.0' }],
    registrySources: [], entries: [], installations: []
  };
  const props: React.ComponentProps<typeof PluginsPage> = {
    mode: 'catalog',
    actions: [],
    refreshKey: 0,
    onAuthLost: vi.fn(),
    runtimeContext: {
      state: null, loading: false, selectedRuntimeBindingId: 'runtime-1',
      setSelectedRuntimeBindingId: vi.fn(), reload: async () => {}, replaceState: vi.fn()
    },
    manifest: {
      generatedAt: '2026-11-22T00:00:00Z', product: { name: 'WABP', version: 'test' },
      frontend: { buildId: null, stale: false }, remote: { enabled: false, mode: 'local' }, modules: []
    },
    page: {
      id: 'plugin-catalog', title: 'WABS', navLabel: 'WABS', description: 'Plugin catalog',
      path: '/plugins/wabs', renderer: 'pluginCatalog', apiPath: '/api/v1/plugin-store',
      order: 20, rendererOptions: { machineRead: true }
    }
  };

  it('renders a readable plugin and no mutation or detail controls even with a selected plugin query', () => {
    usePageData.mockReturnValue({ data: store, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs?plugin=official.community-admin&view=sources']}><PluginsPage {...props} /></MemoryRouter>);
    expect(html).toContain('Group Administration Assistant');
    expect(html).toContain('Manage community groups');
    expect(html).not.toContain('Sideload');
    expect(html).not.toContain('plugin-open-link');
    expect(html).not.toContain('Plugin runtime status');
    expect(html).not.toContain('Sources');
    expect(html).not.toContain('Back to plugins');
  });

  const catalog = [
    { pluginId:'example.photos', name:'Photos', installed:true, installedVersion:'1.0.0', updateAvailable:true,
      latestCompatibleVersion:'2.0.0', dependencies:[
        {pluginId:'example.manager',versionRange:'^1.0.0'}
      ], integrations:[{pluginId:'example.calendar',versionRange:'*',description:'Publishes album dates to the calendar.'}] },
    { pluginId:'example.manager', name:'Integration Manager', installed:true, installedVersion:'0.9.0' },
    { pluginId:'example.calendar', name:'Calendar', installed:false }
  ];

  it.each([
    ['view=store', ['Calendar', 'Integration Manager', 'Photos']],
    ['view=installed&sort=desc', ['Photos', 'Integration Manager']],
    ['view=updates', ['Integration Manager', 'Photos']]
  ])('orders plugin cards by display name for %s', (query, expected) => {
    const plugins = catalog.map(plugin => ({ ...plugin, updateAvailable: plugin.installed }));
    usePageData.mockReturnValue({ data: { plugins }, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={[`/plugins/wabs?${query}`]}>
      <PluginsPage {...props} page={{ ...props.page, rendererOptions: {} }} />
    </MemoryRouter>);
    expect(html).toContain(query === 'view=updates' ? 'plugin-version-list' : 'plugin-store-grid');
    expect(Array.from(html.matchAll(/<h4\b[^>]*>([^<]+)<\/h4>/g), match => match[1])).toEqual(expected);
  });

  it('shows requirements and integrations by name on the read-only catalog cards', () => {
    usePageData.mockReturnValue({data:{plugins:catalog},loading:false,error:'',reload:vi.fn()});
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs']}><PluginsPage {...props} /></MemoryRouter>);
    expect(html).toMatch(/Requires<\/dt>[^]*?Integration Manager[^]*?\^1\.0\.0/);
    expect(html).toMatch(/Supports<\/dt>[^]*?Calendar/);
  });
  it('names a plugin once under Supports when it backs several integrations', () => {
    const integration = catalog[0]!.integrations![0]!;
    usePageData.mockReturnValue({data:{plugins:[{...catalog[0],integrations:[integration,{...integration,description:'Second use'}]}]},loading:false,error:'',reload:vi.fn()});
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs']}><PluginsPage {...props} /></MemoryRouter>);
    const supports=html.match(/Supports<\/dt><dd><ul>([^]*?)<\/ul>/)![1]!;
    expect(supports.match(/<li/g)).toHaveLength(1);
  });
  it('shows installed and update requirements in the Package tab and preserves the scope in dependency links', () => {
    usePageData.mockReturnValue({data:{plugins:catalog},loading:false,error:'',reload:vi.fn()});
    useOptionalPageData.mockReturnValue({data:{plugin:catalog[0],dependencyStatus:[
      {...catalog[0]!.dependencies![0],installed:false,installedVersion:'0.9.0'}
    ],integrationStatus:[{...catalog[0]!.integrations![0],installed:false}],
      updateDependencyStatus:[{pluginId:'example.absent',versionRange:'^2.0.0',installed:false}]},
    loading:false,error:'',reload:vi.fn()});
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs?plugin=example.photos&scopeId=scope-a']}>
      <PluginsPage {...props} page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
    for (const label of ['Plugin relationships','Requires','Supports','Integration Manager','Installed 0.9.0','outside supported range',
      'Publishes album dates to the calendar.','Not installed','Update to','2.0.0','example.absent','Missing','plugin=example.manager&amp;scopeId=scope-a']) expect(html).toContain(label);
  });

  it('shows update controls and saved exemptions even with no available updates', () => {
    usePageData.mockImplementation((path: string) => ({ data: path.endsWith('/update-policy')
      ? { enabled: true, exemptPluginIds: ['official.community-admin'], lastRun: null } : store,
      loading: false, error: '', reload: vi.fn() }));
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs?view=updates']}>
      <PluginsPage {...props} page={{...props.page,rendererOptions:{updates:{policyPath:'/api/v1/plugins/update-policy',updateAllPath:'/api/v1/plugins/update-all'}}}} /></MemoryRouter>);
    for (const text of ['Automatic updates','Exclude from automatic updates','Review updates','Group Administration Assistant']) expect(html).toContain(text);
  });

  it('keeps normal human catalog controls', () => {
    usePageData.mockReturnValue({ data: store, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs?view=store']}><PluginsPage {...props} page={{ ...props.page, rendererOptions: {} }} /></MemoryRouter>);
    expect(html).toContain('Group Administration Assistant');
    expect(html).toMatch(/<a [^>]*class="plugin-open-link"[^>]*>Open<\/a>/);
    expect(html).not.toMatch(/<a [^>]*class="plugin-open-link"[^>]*>\s*<button/);
    expect(html).not.toContain('View plugin');
    expect(html).toContain('Plugin runtime status');
  });
});
