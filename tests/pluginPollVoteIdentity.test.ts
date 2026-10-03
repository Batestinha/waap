import { describe, expect, it, vi } from 'vitest';
import { resolvePluginPollVotes } from '../src/platform/pluginRuntime/runtime/pluginPollVoteIdentity';
import type { PollVoteUpdate } from '../src/platform/transport/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

describe('plugin poll voter identity projection', () => {
  it('collapses PN and LID observations by authoritative identity and keeps the platform delivery address', async () => {
    const resolve = vi.fn(async (wid: string) => identityAddressResolution(
      wid,
      ['351912345678@c.us', '118000720031768@lid'],
      '118000720031768@lid',
      'Voter',
      'identity-voter'
    ));

    const votes = await resolvePluginPollVotes([
      vote('351912345678@c.us', ['going'], 1),
      vote('118000720031768@lid', ['ride'], 2)
    ], resolve);

    expect(votes).toEqual([expect.objectContaining({
      voterIdentityId: 'identity-voter',
      voterWid: '118000720031768@lid',
      selectedOptionIds: ['ride']
    })]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

function vote(voterWid: string, selectedOptionIds: string[], revision: number): PollVoteUpdate {
  return {
    sourceWaMsgId: `vote-${revision}`,
    pollWaMsgId: 'poll-1',
    pollChatId: 'announce@g.us',
    voterWid,
    selectedOptions: selectedOptionIds.map((id) => ({ id })),
    selectedOptionIds,
    selectedOptionNames: [],
    selectedOptionNumbers: [],
    interactedAt: new Date(`2026-08-30T10:00:0${revision}.000Z`),
    receivedAt: new Date(`2026-08-30T10:00:0${revision}.100Z`)
  };
}
