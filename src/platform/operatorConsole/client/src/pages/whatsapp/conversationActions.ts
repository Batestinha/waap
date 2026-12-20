import type { useFeedback } from '#ui';
import { api } from '../../api/client';

type Dialogs = ReturnType<typeof useFeedback>['dialogs'];
export interface ActionTarget { runtimeBindingId: string; chatId: string }
export type ChatOperation = Record<string, unknown> & { kind: string };
export const MUTE_OPTIONS = [
  { value: 'eight-hours', label: '8 hours', hours: 8 },
  { value: 'one-week', label: '1 week', hours: 168 },
  { value: 'always', label: 'Always', hours: 0 }
];

export function muteOperation(choice: string): ChatOperation {
  const hours = MUTE_OPTIONS.find(option => option.value === choice)?.hours;
  return { kind: 'mute', ...(hours ? { until: Date.now() + hours * 3600000 } : {}) };
}

export const TIMER_OPTIONS = [
  { value: 0, label: 'Off' },
  { value: 86400, label: '24 hours' },
  { value: 604800, label: '7 days' },
  { value: 7776000, label: '90 days' }
];

export interface ConversationState {
  archived?: boolean | undefined;
  pinned?: boolean | undefined;
  markedUnread?: boolean | undefined;
  unreadCount?: number | null | undefined;
  muted?: boolean | undefined;
  mutedUntil?: number | string | null | undefined;
}

export function organizeChatActions(state?: ConversationState) {
  const read = { kind: 'read', label: 'Mark read' };
  const unread = { kind: 'unread', label: 'Mark unread' };
  const reading = state?.markedUnread || (state?.unreadCount ?? 0) > 0 ? [read]
    : [unread];
  return {
    archive: { kind: state?.archived ? 'unarchive' : 'archive', label: state?.archived ? 'Unarchive' : 'Archive' },
    pin: { kind: state?.pinned ? 'unpin' : 'pin', label: state?.pinned ? 'Unpin chat' : 'Pin chat' },
    reading
  } as const;
}

export function isChatMuted(state?: ConversationState): boolean {
  if (state?.muted === false) return false;
  const until = state?.mutedUntil;
  if (typeof until === 'string') return Date.parse(until) > Date.now();
  if (typeof until === 'number') return until < 0 || until > Date.now();
  return state?.muted === true;
}

export function favouriteAction(favourite: boolean) {
  return {
    label: favourite ? 'Remove from Favorites' : 'Add to Favorites',
    operation: { kind: 'set-chat-favorite', enabled: !favourite }
  };
}

export function postChatAction<T>(target: ActionTarget, operation: ChatOperation, confirm = false) {
  return api<T>('/api/v1/whatsapp/chat-actions', { method: 'POST', bodyJson: { ...target, operation, confirm } });
}

export function postContactAction<T>(target: ActionTarget, operation: ChatOperation, confirm = false) {
  return api<T>('/api/v1/whatsapp/contact-actions', { method: 'POST', bodyJson: { ...target, operation, confirm } });
}

export function requireCompleted(result: { completed?: boolean }) {
  if (result.completed === false) throw new Error('WhatsApp declined the change.');
}

export function chatActionSuccess(result: { status?: string }) {
  return result.status === 'requested' ? 'Change requested. Refresh to check the native value.' : 'WhatsApp accepted the change.';
}

export const chatRemovalActions = [
  { kind: 'clear', label: 'Clear chat', title: 'Clear WhatsApp messages?' },
  { kind: 'delete', label: 'Delete chat', title: 'Delete WhatsApp chat?' }
] as const;

export function confirmChatRemoval(dialogs: Dialogs, action: typeof chatRemovalActions[number], apply: () => Promise<unknown>) {
  dialogs.confirm({
    title: action.title,
    content: 'This changes the chat on this WhatsApp account. WAAP keeps its saved history.',
    confirm: { destructive: true, onPress: apply }
  });
}

export const blockContactLabel = (blocked: boolean) => blocked ? 'Unblock contact' : 'Block contact';

export function confirmContactBlock(dialogs: Dialogs, name: string, blocked: boolean, apply: (operation: ChatOperation) => Promise<unknown>) {
  dialogs.confirm({
    title: `${blocked ? 'Unblock' : 'Block'} ${name}?`,
    confirm: { onPress: () => apply({ kind: blocked ? 'unblock' : 'block' }) }
  });
}

export const exitGroupLabel = 'Exit group';
export const exitGroupSuccess = 'Group left.';

export function postExitGroup(chatId: string, runtimeBindingId?: string) {
  return api(`/api/v1/groups/${encodeURIComponent(chatId)}/leave`, { method: 'POST', bodyJson: { runtimeBindingId } });
}

export function confirmExitGroup(dialogs: Dialogs, apply: () => Promise<unknown>) {
  dialogs.confirm({
    title: exitGroupLabel,
    content: "The bot's WhatsApp account leaves this group. You can add it back from WhatsApp.",
    confirm: { label: exitGroupLabel, destructive: true, onPress: apply }
  });
}
