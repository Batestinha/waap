export const CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS = 30 * 60 * 1000;

export interface ChatArchiveGroupAccessEvidence {
  linkedParentChatId?: string | null | undefined;
  isHidden?: boolean | null | undefined;
  visibilityObservedAt?: Date | null | undefined;
  participantsSyncedAt?: Date | null | undefined;
  participantSyncStatus?: string | null | undefined;
}

function fresh(value: Date | null | undefined, now: Date): boolean {
  return Boolean(value && value.getTime() >= now.getTime() - CHAT_ARCHIVE_GROUP_EVIDENCE_MAX_AGE_MS);
}

export function canReadCommunityArchiveGroup(
  evidence: ChatArchiveGroupAccessEvidence,
  hasExactMembership: boolean,
  now: Date
): boolean {
  const knownCommunityChild = Boolean(evidence.linkedParentChatId) || evidence.isHidden === true;
  if (!knownCommunityChild) return true;
  if (evidence.isHidden === false && fresh(evidence.visibilityObservedAt, now)) return true;
  return hasExactMembership
    && evidence.participantSyncStatus === 'success'
    && fresh(evidence.participantsSyncedAt, now);
}
