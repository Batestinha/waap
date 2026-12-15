import * as React from 'react';
import { createElement as element } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatPanelList, type PanelHost } from './ChatPanels';
import { GroupMembershipActivity } from '../groups/GroupMembershipActivity';

const host: PanelHost = {
  chatId: 'group', runtimeBindingId: 'fixture', refreshKey: 0, onAuthLost: () => {},
  panels: ['first', 'second'].map(pluginId => ({
    id: 'list', pluginId, pluginName: pluginId, title: 'Schedule', placement: 'events',
    order: 0, controlIds: [], toolId: 'manage', panelIds: [], contexts: []
  }))
};

function panels(query: string) {
  return renderToStaticMarkup(element(MemoryRouter, { initialEntries: ['/chats?' + query] },
    element(ChatPanelList, { host, slots: host.panels })));
}

describe('chat tool links', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());
  it('opens only the requested child of a shared heading, even when the heading was renamed', () => {
    const html = panels('pluginSection=Old&linkedPlacement=events&linkedPlugin=second&linkedTool=manage');
    expect(html).toContain('id="collapse-second_list"');
    expect(html).not.toContain('id="collapse-first_list"');
  });

  it('keeps old title-only links usable and never substitutes another plugin for a missing tool', () => {
    expect(panels('pluginSection=Schedule')).toContain('id="collapse-Schedule"');
    expect(panels('pluginSection=Schedule&linkedPlacement=events&linkedPlugin=missing&linkedTool=manage'))
      .not.toContain('id="collapse-Schedule"');
  });

  it('exposes an explicit load action only when join requests are available', () => {
    const requests = (canApprove: boolean) => renderToStaticMarkup(element(GroupMembershipActivity, {
      requestsLinked: true, runtimeBindingId: 'fixture', chatId: 'group', canApprove, contacts: []
    }));
    expect(requests(true)).toContain('Load requests');
    expect(requests(false)).toContain('Join requests are unavailable');
    expect(requests(false)).not.toContain('Load requests');
  });
});
