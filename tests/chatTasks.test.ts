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
