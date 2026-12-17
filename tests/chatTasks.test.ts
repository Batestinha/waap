import { panelTask } from '../src/platform/operatorConsole/chatSurfacesContract';
import { expect, it } from 'vitest';
import { chatPanelSchema, chatSettingsSectionSchema, taskDestination } from '../packages/plugin-sdk/src/console-extensions';

it('keeps legacy placement metadata and resolves native and extension tasks consistently', () => {
  const panel = { id: 'list', title: 'List', placement: 'profile', targets: ['group'] };
  expect(chatPanelSchema.parse(panel).task).toBeUndefined();
  expect(chatPanelSchema.parse({ ...panel, task: 'custom-hikes' }).task).toBe('custom-hikes');
  expect(chatPanelSchema.safeParse({ ...panel, task: 'contact' }).success).toBe(false);
  expect(chatPanelSchema.safeParse({ ...panel, task: 'not-valid' }).success).toBe(false);
  const section = chatSettingsSectionSchema.parse({ ...panel, stateOperation: 'listState', task: 'weather' });
  expect(taskDestination(section.task, section.placement, false)).toBe('weather');
  expect(taskDestination(undefined, 'requests', false)).toBe('members');
  expect(taskDestination('media', 'own', false)).toBe('chat-settings');
  expect(taskDestination('media', 'own', true)).toBe('media');
});

it('routes legacy workspace connections consistently without moving unrelated diagnostics', () => {
  const panel = chatPanelSchema.parse({ id: 'workspace', title: 'Connection', placement: 'technical', targets: ['community', 'group'] });
  for (const community of [true, false]) {
    expect(taskDestination(panelTask(panel).task, panel.placement, community)).toEqual('workspace');
  }
  expect(panelTask({ ...panel, id: 'diagnostics' })).toEqual({});
  expect(panelTask({ ...panel, placement: 'permissions' })).toEqual({});
  expect(panelTask({ ...panel, task: 'custom-service' })).toEqual({ task: 'custom-service' });
});
