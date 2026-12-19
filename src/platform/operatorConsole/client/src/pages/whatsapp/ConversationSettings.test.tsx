import * as React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationSettings } from './ConversationSettings';
import type { ConversationState } from './conversationActions';

const { stateHook, effectHook, request } = vi.hoisted(() => ({ stateHook: vi.fn(), effectHook: vi.fn(), request: vi.fn() }));
vi.mock('react', async original => ({
  ...await original<typeof React>(), useState: stateHook, useEffect: effectHook
}));
vi.mock('#ui', async original => ({
  ...await original<object>(), useFeedback: () => ({ dialogs: {}, toast: {} })
}));
vi.mock('../../api/client', async original => ({ ...await original<object>(), api: request }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  return React.Children.toArray(node).flatMap(child => React.isValidElement<Record<string, unknown>>(child)
    ? [child, ...elements(child.props.children as React.ReactNode)] : []);
}

it.each([
  { name: 'read', state: { unreadCount: 0, muted: false }, labels: ['Mark unread'], muted: false },
  { name: 'unread', state: { unreadCount: 0, markedUnread: true, mutedUntil: Date.now() + 60_000 }, labels: ['Mark read'], muted: true },
  { name: 'unknown', state: {}, labels: ['Mark read', 'Mark unread'], muted: false }
] satisfies Array<{ name: string; state: ConversationState; labels: string[]; muted: boolean }>)(
  'shows applicable settings when read and mute state is $name', async ({ state, labels, muted }) => {
    vi.stubGlobal('React', React);
    const slots: unknown[] = [];
    let index = 0;
    const effects: (() => void)[] = [];
    stateHook.mockImplementation(initial => {
      const current = index++;
      if (!(current in slots)) slots[current] = initial;
      return [slots[current], (value: unknown) => { slots[current] = value; }];
    });
    effectHook.mockImplementation(effect => { effects.push(effect); });
    request.mockImplementation(async (path: string) => path.includes('capabilities') ? { chatControls: [] } : state);
    const render = () => {
      index = 0;
      return ConversationSettings({ runtimeBindingId: 'sender', chatId: 'group@g.us', isDirect: false });
    };
    render();
    effects.splice(0).forEach(effect => effect());
    await new Promise<void>(resolve => setImmediate(resolve));
    const nodes = elements(render());
    const actions = nodes.map(node => node.props.children);
    expect(actions.filter(label => label === 'Mark read' || label === 'Mark unread')).toEqual(labels);
    expect(actions.includes('Unmute')).toBe(muted);
    expect(nodes.some(node => node.props['aria-label'] === 'Mute notifications for')).toBe(!muted);
  }
);
