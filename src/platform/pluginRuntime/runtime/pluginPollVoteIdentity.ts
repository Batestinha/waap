import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { PollVoteUpdate } from '../../transport/transportTypes';
import type { PluginPollVote } from '../types';

export type StablePollVoterIdentityResolver = (
  wid: string
) => Promise<StableIdentityAddressResolution>;

export function projectPluginPollVote(
  vote: PollVoteUpdate,
  voter: StableIdentityAddressResolution
): PluginPollVote {
  return {
    ...vote,
    voterIdentityId: voter.identityId,
    voterWid: voter.deliveryChatId
  };
}

export async function resolvePluginPollVotes(
  votes: readonly PollVoteUpdate[],
  resolve: StablePollVoterIdentityResolver
): Promise<PluginPollVote[]> {
  const byIdentityId = new Map<string, PluginPollVote>();
  for (const vote of votes) {
    const voter = await resolve(vote.voterWid);
    const projected = projectPluginPollVote(vote, voter);
    byIdentityId.set(projected.voterIdentityId, projected);
  }
  return [...byIdentityId.values()];
}
