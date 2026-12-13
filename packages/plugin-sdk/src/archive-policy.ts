import type { ChatHistoryPreparationResult, ChatHistorySyncResult } from './transport';
export type ChatArchiveSkipReason = 'redacted-message';

export interface ChatArchiveReplayResult {
  chatId: string;
  notRunReason?: 'group_not_found' | undefined;
  historyPreparation?: ChatHistoryPreparationResult | undefined;
  historySync?: ChatHistorySyncResult | undefined;
  error?: string | undefined;
  fetched: number;
  considered: number;
  archived: number;
  skipped: number;
  skippedReasons: Partial<Record<ChatArchiveSkipReason, number>>;
  since?: Date | undefined;
  until?: Date | undefined;
}
