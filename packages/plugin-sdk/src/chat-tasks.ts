import { z } from 'zod';

export const chatTasks = {
  profile: 'Profile', members: 'Members', permissions: 'Permissions', invite: 'Invite link',
  groups: 'Groups', announcements: 'Announcements', contact: 'Contact', media: 'Media',
  events: 'Events', polls: 'Polls', weather: 'Weather', news: 'News', workspace: 'Workspace'
} as const;
export type ChatTask = keyof typeof chatTasks | `custom-${string}`;
export const chatTaskSchema = z.custom<ChatTask>(value => typeof value === 'string' &&
  (Object.hasOwn(chatTasks, value) || /^custom-[a-z][a-z0-9-]{0,62}$/.test(value)), 'Unknown chat task');

export function taskDestination(task: string | undefined, placement: string, community: boolean) {
  const key = task ?? placement;
  if (key === 'media' && !community) return 'chat-settings';
  if (key === 'requests') return 'members';
  return key;
}

export function taskTitle(task: string, fallback: string) {
  return Object.hasOwn(chatTasks, task) ? chatTasks[task as keyof typeof chatTasks] : fallback;
}

export function compatibleTask(slot: { task?: ChatTask | undefined; placement: string; targets: string[] }) {
  if (!slot.task) return true;
  if (['member', 'poll', 'chat-menu', 'requests'].includes(slot.placement)) return false;
  if (slot.task === 'contact') return slot.targets.every(t => t === 'person');
  if (slot.task === 'groups') return slot.targets.every(t => t === 'community');
  if (['members','permissions','invite','announcements'].includes(slot.task)) return !slot.targets.includes('person');
  return true;
}
