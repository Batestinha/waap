import type { GroupHistoryMessageCount } from './transportTypes';

export type SendGroupHistoryBundleSkipReason =
  | 'history-disabled'
  | 'web-unavailable'
  | 'no-history-receivers'
  | 'no-history-messages'
  | 'no-participants';

export interface SendGroupHistoryBundleOptions {
  selectedMessageCount: GroupHistoryMessageCount;
}

export interface SendGroupHistoryBundleResult {
  chatId: string;
  selectedMessageCount: GroupHistoryMessageCount;
  requestedParticipantWids: string[];
  historyReceiverCount: number;
  nonHistoryReceiverCount: number;
  /** Number of records actually included by a provider that selects from its own history. */
  sharedMessageCount?: number | undefined;
  providerId?: 'baileys' | 'web' | undefined;
  bundleMessageId?: string | undefined;
  noticeMessageId?: string | undefined;
  skippedReason?: SendGroupHistoryBundleSkipReason | undefined;
}

export function groupHistoryMessageCount(value: unknown): GroupHistoryMessageCount {
  if (value === 25 || value === 50 || value === 100) {
    return value;
  }
  throw new RangeError('selectedMessageCount must be 25, 50, or 100.');
}

export function skippedGroupHistoryBundle(
  chatId: string,
  participantWids: readonly string[],
  selectedMessageCount: GroupHistoryMessageCount,
  skippedReason: SendGroupHistoryBundleSkipReason
): SendGroupHistoryBundleResult {
  return {
    chatId,
    selectedMessageCount,
    requestedParticipantWids: [...participantWids],
    historyReceiverCount: 0,
    nonHistoryReceiverCount: 0,
    skippedReason
  };
}

/** Capability bound to the native socket of the account that is adding members. */
export type PrepareAddedGroupHistory = (accountWid: string) => Promise<(
  chatId: string, addedParticipants: string[], count: GroupHistoryMessageCount, addStartedAt: number
) => Promise<SendGroupHistoryBundleResult>>;
