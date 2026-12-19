import { whatsAppPlainText } from './conversationDirectory';
import type { InboxChat } from '../../../../crewInboxContract';

export const MESSAGE_SELECTION_LIMIT = 100;
export const FORWARD_CHAT_LIMIT = 5;
export const MESSAGE_JOB_LIMIT = MESSAGE_SELECTION_LIMIT * FORWARD_CHAT_LIMIT;

export interface MessageActionItem {
  id: string;
  label: string;
  expectedState?: string | null;
}

export interface SelectionMessage {
  id: string;
  text: string;
  senderName: string;
  time: string;
  media: readonly { id: string; filename?: string | null }[];
  menu?: readonly MessageActionItem[] | undefined;
}

export function selectionActions(rows: readonly SelectionMessage[]) {
  const has = (row: SelectionMessage, action: string) => row.menu?.some(item => item.id === action);
  const all = (test: (row: SelectionMessage) => unknown) => rows.length > 0 && rows.every(test);
  const unstar = all(row => has(row, 'unstar'));
  return {
    starAction: unstar ? 'unstar' : 'star',
    canStar: all(row => has(row, 'star') || has(row, 'unstar')),
    canForward: all(row => has(row, 'forward')),
    canDownload: all(row => row.media.length),
    canCopy: all(row => row.text.trim()),
    canDeleteLocal: all(row => has(row, 'delete-local')),
    canDeleteEveryone: all(row => has(row, 'delete-everyone'))
  } as const;
}

export function formatSelectionCopy(rows: readonly SelectionMessage[], language: string) {
  const time = new Intl.DateTimeFormat(language, { hour: 'numeric', minute: '2-digit' });
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'short' });
  return [...rows].sort((a, b) => Date.parse(a.time) - Date.parse(b.time)).map(row => {
    const sentAt = new Date(row.time);
    return `[${time.format(sentAt)}, ${date.format(sentAt)}] ${row.senderName}: ${whatsAppPlainText(row.text)}`;
  }).join('\n');
}

export function isForwardDestination(chat: InboxChat, binding: string) {
  return chat.kind !== 'community' && chat.openable !== false && !chat.former && !chat.dismantled && !chat.ignored &&
    (chat.kind === 'personal' ? !(chat.actionBindingId === binding && chat.blocked) :
      chat.bots.some(bot => bot.bindingId === binding && bot.present && !bot.departure && bot.canSend !== false));
}

export function forwardChoice<T extends { id: string }>(chosen: readonly T[], chat: T): readonly T[] {
  return chosen.length >= FORWARD_CHAT_LIMIT || chosen.some(item => item.id === chat.id) ? chosen : [...chosen, chat];
}

export interface MessageJob {
  requestId: string;
  label: string;
  run: (requestId: string) => Promise<void>;
}

export interface MessageJobResult {
  job: MessageJob;
  status: 'pending' | 'succeeded' | 'failed' | 'stopped';
  reason?: string;
}

export function createMessageQueue(jobs: readonly MessageJob[], publish: (results: readonly MessageJobResult[], running: boolean) => void) {
  if (jobs.length > MESSAGE_JOB_LIMIT) throw new RangeError('Too many message actions.');
  const results: MessageJobResult[] = [...new Map(jobs.map(job => [job.requestId, job])).values()]
    .map(job => ({ job, status: 'pending' }));
  let running = false;
  let stopped = false;
  const report = () => publish([...results], running);

  return {
    async run(retry = false) {
      if (running) return;
      running = true;
      stopped = false;
      const eligible = retry ? 'failed' : 'pending';
      for (const result of results) if (result.status === eligible) {
        result.status = 'pending';
        delete result.reason;
      }
      report();
      try {
        for (const result of results) {
          if (result.status !== 'pending') continue;
          if (stopped) {
            result.status = 'stopped';
            continue;
          }
          try {
            await result.job.run(result.job.requestId);
            result.status = 'succeeded';
          } catch (error) {
            result.status = 'failed';
            result.reason = error instanceof Error ? error.message : String(error);
          }
          report();
        }
      } finally {
        running = false;
        report();
      }
    },
    stop() {
      stopped = true;
    }
  };
}
