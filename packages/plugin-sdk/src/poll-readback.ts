import { markPortableError, hasPortableErrorKind, isPortableError } from './error-identity';
import type { PollVoteReadback, PollVoteUpdate } from './transport';
import { equivalentWhatsAppMessageIds } from './message-ids';

export class IncompletePollVoteReadbackError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'IncompletePollVoteReadbackError'); }

  constructor(readonly readback: PollVoteReadback) {
    super(
      `Poll vote readback for ${readback.pollWaMsgId} is incomplete` +
      (readback.reason ? `: ${readback.reason}` : '.')
    );
    markPortableError(this, 'IncompletePollVoteReadbackError');
    this.name = 'IncompletePollVoteReadbackError';
  }
}

export function requireCompletePollVotes(readback: PollVoteReadback): PollVoteUpdate[] {
  if (readback.coverage !== 'complete') {
    throw new IncompletePollVoteReadbackError(readback);
  }
  return readback.votes;
}

/**
 * Validate an immutable historical poll snapshot before a consumer persists
 * results or performs side effects from it.
 */
export function requirePollVotesThroughCutoff(input: {
  readback: PollVoteReadback;
  expectedPollWaMsgId: string;
  cutoff: Date;
}): PollVoteUpdate[] {
  const { readback, expectedPollWaMsgId, cutoff } = input;
  const cutoffTime = cutoff.getTime();
  if (!Number.isFinite(cutoffTime)) {
    throw invalidReadback(readback, 'requested cutoff is invalid');
  }
  if (!equivalentWhatsAppMessageIds(readback.pollWaMsgId, expectedPollWaMsgId)) {
    throw invalidReadback(readback, 'readback returned a different poll id');
  }
  const votes = requireCompletePollVotes(readback);
  const watermark = readback.completeThrough?.getTime();
  if (watermark === undefined || !Number.isFinite(watermark)) {
    throw invalidReadback(readback, 'readback has no valid receipt watermark');
  }
  if (watermark < cutoffTime) {
    throw invalidReadback(readback, 'readback receipt watermark has not reached the cutoff');
  }
  for (const vote of votes) {
    if (!equivalentWhatsAppMessageIds(vote.pollWaMsgId, expectedPollWaMsgId)) {
      throw invalidReadback(readback, 'readback contains a revision for a different poll');
    }
    const interactedAt = vote.interactedAt?.getTime();
    if (interactedAt === undefined || !Number.isFinite(interactedAt)) {
      throw invalidReadback(readback, 'readback contains a revision without a valid interaction timestamp');
    }
    if (interactedAt > cutoffTime) {
      throw invalidReadback(readback, 'readback contains a revision after the cutoff');
    }
    const receivedAt = vote.receivedAt?.getTime();
    if (receivedAt !== undefined && !Number.isFinite(receivedAt)) {
      throw invalidReadback(readback, 'readback contains a revision without a valid receipt timestamp');
    }
    if (receivedAt !== undefined && receivedAt > cutoffTime) {
      throw invalidReadback(readback, 'readback contains a revision first received after the cutoff');
    }
  }
  return votes;
}

function invalidReadback(readback: PollVoteReadback, reason: string): IncompletePollVoteReadbackError {
  return new IncompletePollVoteReadbackError({
    ...readback,
    coverage: 'incomplete',
    reason
  });
}
