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
      generatedAt: '2026-11-22T00:00:00Z', product: { name: 'WAAP', version: 'test' },
      frontend: { buildId: null, stale: false }, remote: { enabled: false, mode: 'local' }, modules: []
    },
    page: {
      id: 'plugin-catalog', title: 'WAAPS', navLabel: 'WAAPS', description: 'Plugin catalog',
      path: '/plugins/waaps', renderer: 'pluginCatalog', apiPath: '/api/v1/plugin-store',
      order: 20, rendererOptions: { machineRead: true }
    }
  };

  it('renders a readable plugin and no mutation or detail controls even with a selected plugin query', () => {
    usePageData.mockReturnValue({ data: store, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps?plugin=official.community-admin&view=sources']}><PluginsPage {...props} /></MemoryRouter>);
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
  ])('orders plugins by display name for %s', (query, expected) => {
    const plugins = catalog.map(plugin => ({ ...plugin, updateAvailable: plugin.installed }));
    usePageData.mockReturnValue({ data: { plugins }, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={[`${query === 'view=store' ? '/plugins/waaps' : '/plugins/installed'}?${query}`]}>
      <PluginsPage {...props} mode={query === 'view=store' ? 'catalog' : 'installed'} page={{ ...props.page, rendererOptions: {} }} />
    </MemoryRouter>);
    const names = query === 'view=store'
      ? Array.from(html.matchAll(/aria-label="(?:View|Manage) ([^"]+)"/g), match => match[1])
      : Array.from(html.matchAll(/<h4\b[^>]*>([^<]+)<\/h4>/g), match => match[1]);
    expect(html).toContain(query === 'view=store' ? 'waaps-grid' : 'plugin-inventory');
    expect(names).toEqual(expected);
  });

  it('shows package readiness, provenance and usage without storefront copy or per-plugin requests', () => {
    useOptionalPageData.mockClear();
    usePageData.mockReturnValue({ data: {
      plugins: [
        {...catalog[0], description: 'Browse albums', compatible:true, installedTrustLevel:'VERIFIED',
          installedSourceKind:'ARCHIVE', enabledScopeCount:1},
        {...catalog[1], installedTrustLevel:'UNSAFE', enabledScopeCount:0, compatible:true},
        catalog[2]
      ],
      skippedRuntimePlugins:[{pluginId:'example.manager', reason:'Disabled by trust policy.'}],
      runtimeActivation:{failed:true,pending:false,desiredRevision:3,consumers:[]}
    }, loading:false, error:'', reload:vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/installed?sort=desc']}>
      <PluginsPage {...props} mode="installed" page={{...props.page, rendererOptions:{}}} />
    </MemoryRouter>);
    for (const text of ['Archive','Verified','1 profile','Ready','Update to 2.0.0','Unsafe','0 profiles','Blocked',
      'Disabled by trust policy.', 'A plugin runtime failed to activate this revision.','Manage Photos',
      '/plugins/installed?sort=desc&amp;plugin=example.photos&amp;tab=health']) expect(html).toContain(text);
    for (const text of ['plugin-store-card','Browse albums','Calendar','Requires']) expect(html).not.toContain(text);
    expect(html).toMatch(/<a [^>]*aria-label="Manage Photos"[^>]*><h4>Photos<\/h4><\/a>/);
    expect(html).not.toContain('>Manage</span>');
    expect(useOptionalPageData).not.toHaveBeenCalled();
  });

  it('distinguishes removing, incompatible and unchecked packages', () => {
    usePageData.mockReturnValue({ data:{plugins:[
      {...catalog[0], removalPending:true}, {...catalog[1], compatible:false}, {...catalog[2], installed:true, compatible:true}
    ]}, loading:false, error:'', reload:vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/installed']}>
      <PluginsPage {...props} mode="installed" page={{...props.page, rendererOptions:{}}} />
    </MemoryRouter>);
    for (const text of ['Removing','Incompatible','Unknown']) expect(html).toContain('>' + text + '<');
    expect(html).not.toContain('>Ready<');
  });

  it('shows requirements and integrations by name on the read-only catalog cards', () => {
    usePageData.mockReturnValue({data:{plugins:catalog},loading:false,error:'',reload:vi.fn()});
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps']}><PluginsPage {...props} /></MemoryRouter>);
    expect(html).toMatch(/Requires<\/dt>[^]*?Integration Manager[^]*?\^1\.0\.0/);
    expect(html).toMatch(/Supports<\/dt>[^]*?Calendar/);
  });
  it('omits unavailable optional peers only after all enabled sources load', () => {
    const peer = {pluginId:'example.retired', versionRange:'*'};
    const plugins = [{...catalog[0], dependencies:[{pluginId:'example.required'}], integrations:[peer]}];
    for (const ok of [true, false]) {
      const registries = [{enabled:true, ok}, {enabled:false, ok:false}];
      usePageData.mockReturnValue({data:{plugins, registries},loading:false,error:'',reload:vi.fn()});
      const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps']}><PluginsPage {...props} /></MemoryRouter>);
      expect(html).toContain('example.required');
      expect(html.includes('example.retired')).toBe(!ok);
    }
  });
  it('names a plugin once under Supports when it backs several integrations', () => {
    const integration = catalog[0]!.integrations![0]!;
    usePageData.mockReturnValue({data:{plugins:[{...catalog[0],integrations:[integration,{...integration,description:'Second use'}]}]},loading:false,error:'',reload:vi.fn()});
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps']}><PluginsPage {...props} /></MemoryRouter>);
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
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/installed?plugin=example.photos&profileId=scope-a']}>
      <PluginsPage {...props} mode="installed" page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
    for (const label of ['Works With','Requires','Supports','Integration Manager','Installed 0.9.0','outside supported range',
      'Publishes album dates to the calendar.','Not installed','Update to','2.0.0','example.absent','Missing','plugin=example.manager&amp;profileId=scope-a']) expect(html).toContain(label);
  });

  it('shows update controls and saved exemptions even with no available updates', () => {
    usePageData.mockImplementation((path: string) => ({ data: path.endsWith('/update-policy')
      ? { enabled: true, exemptPluginIds: ['official.community-admin'], lastRun: null } : store,
      loading: false, error: '', reload: vi.fn() }));
    const html=renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/installed?view=updates']}>
      <PluginsPage {...props} mode="installed" page={{...props.page,rendererOptions:{updates:{policyPath:'/api/v1/plugins/update-policy',updateAllPath:'/api/v1/plugins/update-all'}}}} /></MemoryRouter>);
    for (const text of ['Automatic Updates','Exclude from automatic updates','Review updates','Group Administration Assistant']) expect(html).toContain(text);
  });

  it.each(['/plugins/waaps', '/plugins/waaps?sort=desc'])('keeps installed product links in the WAAPS directory %s', directory => {
    usePageData.mockReturnValue({ data: store, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={[directory]}><PluginsPage {...props} page={{ ...props.page, rendererOptions: {} }} /></MemoryRouter>);
    expect(html).toContain('Group Administration Assistant');
    expect(html).toMatch(/<a [^>]*class="waaps-tile"[^>]*aria-label="View Group Administration Assistant"/);
    expect(html).not.toMatch(/<a [^>]*class="waaps-tile"[^>]*>\s*<button/);
    expect(html).not.toContain('View plugin');
    const href = html.match(/<a [^>]*class="waaps-tile"[^>]*href="([^"]+)"/)?.[1];
    const target = new URL(href?.replaceAll('&amp;', '&') ?? '', 'https://console.example');
    expect(target.pathname).toBe('/plugins/waaps');
    expect(target.searchParams.get('plugin')).toBe('official.community-admin');
    target.searchParams.delete('plugin');
    expect(target.pathname + target.search).toBe(directory);
    expect(html).not.toContain('role="switch"');
    for (const label of ['Plugin runtime status', 'Sources', 'Updates (', 'Installed (', 'Sideload']) expect(html).not.toContain(label);
  });

  it('only offers installation for a new WAAPS package', () => {
    usePageData.mockReturnValue({ data: {plugins:catalog}, loading:false, error:'', reload:vi.fn() });
    useOptionalPageData.mockReturnValue({ data: {plugin:catalog[2]}, loading:false, error:'', reload:vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps?plugin=example.calendar']}>
      <PluginsPage {...props} page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
    expect(html).toContain('>Install<');
    for (const label of ['Set Trust', 'Purge Data', '>Verify<', '>Update<', 'Configure in Bots']) expect(html).not.toContain(label);
  });

  it('links enabled profiles to the editor with the owning runtime, even when another bot is selected', () => {
    usePageData.mockReturnValue({ data: {plugins:catalog}, loading:false, error:'', reload:vi.fn() });
    useOptionalPageData.mockReturnValue({ data: {plugin:catalog[0], enabledProfiles:[
      {id:'profile-b', name:'Bookings', botName:'Second bot', runtimeBindingId:'runtime-2'}
    ]}, loading:false, error:'', reload:vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/installed?plugin=example.photos']}>
      <PluginsPage {...props} mode="installed" manifest={{...props.manifest, modules:[{
        id:'plugin:example.photos', title:'Photos', description:'', navOrder:100, permissions:[],
        pages:[{...props.page, renderer:'pluginSettings', path:'/bot/plugins/example.photos/settings'}]
      }]}} page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
    expect(html).toContain('/bot/plugins/example.photos/settings?runtimeBindingId=runtime-2&amp;profileId=profile-b');
    expect(html).toContain('Bookings · Second bot');
    expect(html).toContain('aria-label="Manage Plugin…"');
    expect(html).not.toContain('<summary>Manage plugin</summary>');
    expect(html).not.toContain('>Install<');
  });
  it('disambiguates matching titles, preserves publisher art, and keeps blocked plugins out of Spotlight', () => {
    const plugins = [
      { pluginId: 'one', name: 'Albums', description: 'Unavailable release', installBlockedReason: 'Unsupported' },
      { pluginId: 'two', name: 'Albums', description: 'Browse photos', registryNames: ['Local'], iconUrl: 'https://example.invalid/icon.svg' },
      { pluginId: 'three', name: 'Calendar', description: 'Create events', removalPending: true },
    ];
    usePageData.mockReturnValue({ data: { plugins }, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps']}>
      <PluginsPage {...props} page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
    expect(html).toMatch(/class="waaps-spotlight"[^>]+href="[^"]*plugin=two"/);
    expect(html).toContain('View Albums one');
    expect(html).toContain('View Albums two');
    expect(html).toContain('https://example.invalid/icon.svg');
    expect(html).toContain('Removal pending');
    expect(html).toContain('Local');
    expect(html).not.toContain('role="switch"');
  });

  it.each([{compatible:false}, {installBlockedReason:'Unsupported'}, {removalPending:true}])(
    'keeps Install disabled for blocked packages %o', flags => {
      const plugin = { ...catalog[2], ...flags };
      usePageData.mockReturnValue({data:{plugins:[plugin]},loading:false,error:'',reload:vi.fn()});
      useOptionalPageData.mockReturnValue({data:{plugin},loading:false,error:'',reload:vi.fn()});
      const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps?plugin=example.calendar']}>
        <PluginsPage {...props} page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
      expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*Install/);
    });

  it('does not infer runtime liveness from an installed package or an empty skip list', () => {
    usePageData.mockReturnValue({data:{plugins:catalog},loading:false,error:'',reload:vi.fn()});
    useOptionalPageData.mockReturnValue({data:{plugin:catalog[0], skippedRuntimePlugins:[]},loading:false,error:'',reload:vi.fn()});
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/waaps?plugin=example.photos']}>
      <PluginsPage {...props} page={{...props.page,rendererOptions:{}}} /></MemoryRouter>);
    expect(html).toContain('Installed');
    expect(html).not.toContain('>Running<');
    expect(html).not.toContain('>Manage<');
  });
});
