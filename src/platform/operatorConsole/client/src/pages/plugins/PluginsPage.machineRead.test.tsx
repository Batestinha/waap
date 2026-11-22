import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PluginsPage } from './PluginsPage';

const { usePageData } = vi.hoisted(() => ({ usePageData: vi.fn() }));
vi.mock('../../app/hooks', () => ({ usePageData }));

describe('machine reader plugin catalog', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  const store = {
    plugins: [{ pluginId: 'official.community-admin', name: 'Community Administration Assistant', description: 'Manage community groups', installed: true, installedVersion: '1.0.0' }],
    registrySources: [], entries: [], installations: []
  };
  const props = {
    mode: 'catalog' as const,
    refreshKey: 0,
    onAuthLost: vi.fn(),
    runtimeContext: { selectedRuntimeBindingId: 'runtime-1' },
    manifest: { modules: [] },
    page: { renderer: 'plugins', apiPath: '/api/v1/plugin-store', rendererOptions: { machineRead: true } }
  };

  it('renders a readable plugin and no mutation or detail controls even with a selected plugin query', () => {
    usePageData.mockReturnValue({ data: store, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs?plugin=official.community-admin&view=sources']}><PluginsPage {...props as never} /></MemoryRouter>);
    expect(html).toContain('Community Administration Assistant');
    expect(html).toContain('Manage community groups');
    expect(html).not.toContain('Sideload');
    expect(html).not.toContain('View plugin');
    expect(html).not.toContain('Plugin runtime status');
    expect(html).not.toContain('Sources');
    expect(html).not.toContain('Back to plugins');
  });

  it('keeps normal human catalog controls', () => {
    usePageData.mockReturnValue({ data: store, loading: false, error: '', reload: vi.fn() });
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={['/plugins/wabs?view=store']}><PluginsPage {...{ ...props, page: { ...props.page, rendererOptions: {} } } as never} /></MemoryRouter>);
    expect(html).toContain('Community Administration Assistant');
    expect(html).toContain('View plugin');
    expect(html).toContain('Plugin runtime status');
  });
});
