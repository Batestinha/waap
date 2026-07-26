import type { PollVoteReadback, PollVoteUpdate } from './transportTypes';

export class IncompletePollVoteReadbackError extends Error {
  constructor(readonly readback: PollVoteReadback) {
    super(
      `Poll vote readback for ${readback.pollWaMsgId} is incomplete` +
      (readback.reason ? `: ${readback.reason}` : '.')
    );
    this.name = 'IncompletePollVoteReadbackError';
  }
}

export function requireCompletePollVotes(readback: PollVoteReadback): PollVoteUpdate[] {
  if (readback.coverage !== 'complete') {
    throw new IncompletePollVoteReadbackError(readback);
  }
  return readback.votes;
}
