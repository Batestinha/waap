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

/** Where the records offered to a native history share came from (read counts, before selection). */
export interface GroupHistoryMessageSources {
  /** Messages this session received live since it started. */
  cached: number;
  /** Plain text from the same account's other live session. */
  linked: number;
  /** Text and retained media from the chat archive, which survives restarts. */
  archived: number;
  /** Archived media files uploaded again for this share. */
  archivedMediaUploaded: number;
  /** Messages the paired phone returned on request. */
  phone: number;
}

/**
 * How much of the chat archive a native history share carried. The archive's own count also includes messages no
 * bundle carries (polls, edited messages, photos without a view-once record), so it cannot judge a bundle alone.
 */
export interface GroupHistoryArchiveCoverage {
  /** Archived messages a bundle can carry that this one does not: an upload failed or ran out of budget, or a
   * record could not be addressed. */
  leftOut: number;
  /** The most records this bundle could hold. */
  capacity: number;
}

/**
 * A group message the chat archive kept, as a native history share may carry it: plain text, or one retained
 * media file with its caption. The archive has already left out deleted, edited, hidden and expired messages.
 */
export interface ArchivedGroupHistoryMessage {
  /** Serialized WhatsApp message ID: `fromMe_chat_stanza_participant`. */
  id: string;
  authorWid?: string | undefined;
  fromMe: boolean;
  timestamp: Date;
  /** The message text, or the media caption. */
  text: string;
  media?: ArchivedGroupHistoryMedia | undefined;
}

export type ArchivedGroupHistoryMediaKind = 'image' | 'video' | 'audio' | 'ptt' | 'document' | 'sticker';

export interface ArchivedGroupHistoryMedia {
  kind: ArchivedGroupHistoryMediaKind;
  mimeType: string;
  filename?: string | undefined;
  sizeBytes?: number | undefined;
  /** The retained file, or null when the archive no longer holds it. */
  read(): Promise<Buffer | null>;
}

/** Newest first: the group's archived messages in `[since, until)`, at most `limit`. */
export type ReadArchivedGroupHistory = (
  group: string,
  window: { since: Date; until: Date; limit: number }
) => Promise<ArchivedGroupHistoryMessage[]>;

export interface SendGroupHistoryBundleResult {
  chatId: string;
  selectedMessageCount: GroupHistoryMessageCount;
  requestedParticipantWids: string[];
  historyReceiverCount: number;
  nonHistoryReceiverCount: number;
  /** Number of records actually included by a provider that selects from its own history. */
  sharedMessageCount?: number | undefined;
  /** How many records each source offered. Recorded in the audit, because process logs do not outlive a release. */
  messageSources?: GroupHistoryMessageSources | undefined;
  /** Set when the share read the chat archive. */
  archiveCoverage?: GroupHistoryArchiveCoverage | undefined;
  providerId?: 'whatsmeow' | 'baileys' | 'web' | undefined;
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
