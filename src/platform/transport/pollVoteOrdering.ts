import type { PollVoteSnapshot } from './transportTypes';

export type PollVoteOrderingFields = Pick<
  PollVoteSnapshot,
  'interactedAt' | 'receivedAt' | 'sourceWaMsgId'
>;

/**
 * Canonical revision order used everywhere a per-voter WhatsApp poll state is
 * projected. Missing legacy timestamps sort before trustworthy timestamps;
 * callers can use pollVoteOrderingNeedsReview to surface an ambiguous legacy
 * tie rather than treating that fallback as authoritative evidence.
 */
export function comparePollVoteRevisions(
  left: PollVoteOrderingFields,
  right: PollVoteOrderingFields
): number {
  return compareOptionalDate(left.interactedAt, right.interactedAt)
    || compareOptionalDate(left.receivedAt, right.receivedAt)
    || compareSourceMessageId(left.sourceWaMsgId, right.sourceWaMsgId);
}

export function pollVoteRevisionIsLater(
  candidate: PollVoteOrderingFields,
  existing: PollVoteOrderingFields
): boolean {
  return comparePollVoteRevisions(candidate, existing) > 0;
}

/**
 * Same-source observations are replays of one logical revision. They may fill
 * in missing decoded fields, but must never acquire a new ordering position.
 */
export function mergePollVoteRevision<TVote extends PollVoteSnapshot>(
  existing: TVote | undefined,
  candidate: TVote
): TVote {
  if (!existing) return candidate;
  const candidateSource = candidate.sourceWaMsgId?.trim();
  const existingSource = existing.sourceWaMsgId?.trim();
  if (candidateSource && candidateSource === existingSource) {
    if (pollVotePayloadCompleteness(candidate) <= pollVotePayloadCompleteness(existing)) {
      return existing;
    }
    return {
      ...candidate,
      interactedAt: existing.interactedAt ?? candidate.interactedAt,
      receivedAt: existing.receivedAt ?? candidate.receivedAt
    };
  }
  return pollVoteRevisionIsLater(candidate, existing) ? candidate : existing;
}

export function pollVotePayloadCompleteness(vote: PollVoteSnapshot): number {
  let score = vote.pollChatId?.trim() ? 1 : 0;
  score += vote.fromMe === undefined ? 0 : 1;
  score += vote.selectedOptionIds.filter((value) => value.trim()).length * 2;
  score += vote.selectedOptionNames.filter((value) => value.trim()).length * 2;
  score += vote.selectedOptionNumbers.filter((value) => Number.isInteger(value) && value > 0).length;
  for (const option of vote.selectedOptions) {
    score += option.id?.trim() ? 2 : 0;
    score += option.name?.trim() ? 2 : 0;
    score += Number.isInteger(option.number) && Number(option.number) > 0 ? 1 : 0;
  }
  return score;
}

export function pollVoteOrderingNeedsReview(
  left: PollVoteOrderingFields,
  right: PollVoteOrderingFields
): boolean {
  const leftInteraction = validTimestamp(left.interactedAt);
  const rightInteraction = validTimestamp(right.interactedAt);
  return Boolean(
    left.sourceWaMsgId
    && right.sourceWaMsgId
    && left.sourceWaMsgId !== right.sourceWaMsgId
    && leftInteraction !== undefined
    && leftInteraction === rightInteraction
    && (validTimestamp(left.receivedAt) === undefined || validTimestamp(right.receivedAt) === undefined)
  );
}

function compareOptionalDate(left: Date | undefined, right: Date | undefined): number {
  const leftTimestamp = validTimestamp(left);
  const rightTimestamp = validTimestamp(right);
  if (leftTimestamp === rightTimestamp) return 0;
  if (leftTimestamp === undefined) return -1;
  if (rightTimestamp === undefined) return 1;
  return leftTimestamp < rightTimestamp ? -1 : 1;
}

function compareSourceMessageId(left: string | undefined, right: string | undefined): number {
  const leftId = left ?? '';
  const rightId = right ?? '';
  return leftId === rightId ? 0 : leftId < rightId ? -1 : 1;
}

function validTimestamp(value: Date | undefined): number | undefined {
  const timestamp = value?.getTime();
  return timestamp !== undefined && Number.isFinite(timestamp) ? timestamp : undefined;
}
