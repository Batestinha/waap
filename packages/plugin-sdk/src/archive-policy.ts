import type { ChatHistoryPreparationResult, ChatHistorySyncResult } from './transport';
export type ChatArchiveSkipReason =
  | 'private-chat'
  | 'bot-message'
  | 'command-message'
  | 'community-root-group'
  | 'unmanaged-group'
  | 'unbound-scope'
  | 'redacted-message';

export interface ChatArchiveScopePolicy {
  noticeTemplate?: string | undefined;
  includePrivateChats?: boolean | undefined;
  includeBotMessages?: boolean | undefined;
  includeCommands?: boolean | undefined;
  communityMemberAccess?: boolean | undefined;
}

export interface ChatArchivePolicy {
  noticeTemplate?: string | undefined;
  archiveAllManagedGroups?: boolean | undefined;
  archivePrivateChats?: boolean | undefined;
  communityMemberAccess?: boolean | undefined;
  scopeIds?: string[] | undefined;
  scopePolicies?: Record<string, ChatArchiveScopePolicy> | undefined;
  retentionDays?: number | undefined;
}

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
