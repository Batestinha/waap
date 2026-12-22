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

function panels(query: string, slots = host.panels) {
  const html = renderToStaticMarkup(element(MemoryRouter, { initialEntries: ['/chats?' + query] },
    element(ChatPanelList, { host, slots })));
  return Array.from(html.matchAll(/<button [^>]*aria-expanded="(true|false)"[^>]*>(.*?)<\/button>/gs),
    ([, expanded, content = '']) => [content.replace(/<[^>]+>/g, ''), expanded === 'true']);
}

describe('chat tool links', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());
  it('opens only the requested child of a shared heading, even when the heading was renamed', () => {
    const states = panels('pluginSection=Old&linkedPlacement=events&linkedPlugin=second&linkedTool=manage');
    expect(states).toEqual([['Schedule', true], ['first', false], ['second', true]]);
  });

  it('keeps old title-only links usable and never substitutes another plugin for a missing tool', () => {
    expect(panels('pluginSection=Schedule')[0]?.[1]).toBe(true);
    expect(panels('pluginSection=Schedule&linkedPlacement=events&linkedPlugin=missing&linkedTool=manage')[0]?.[1]).toBe(false);
  });

  it('opens the requested panel when one extension has two sections in the same placement', () => {
    const slots = ['early', 'late'].map(id => ({ ...host.panels[0]!, id, extensionId: 'manage', title: id }));
    const query = 'linkedPlacement=events&linkedPlugin=first&linkedTool=manage&pluginSection=late';
    expect(panels(query, slots)).toEqual([['early', false], ['late', true]]);
    expect(panels(query + '&linkedPanel=early', slots)).toEqual([['early', true], ['late', false]]);
    expect(panels(query + '&linkedPanel=gone', slots)).toEqual([['early', false], ['late', false]]);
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
