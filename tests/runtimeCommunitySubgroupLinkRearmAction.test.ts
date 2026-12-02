import { describe, expect, it, vi } from 'vitest';
import { executeCommunitySubgroupLinkRearmAction } from '../src/runtime/accountRuntime/communitySubgroupLinkRearmAction';
import { MockTransportAdapter } from './support/mockTransport';

describe('community subgroup link rearm runtime action', () => {
  it('validates exact group targets and delegates the explicit never-attempted rearm', async () => {
    const transport = new MockTransportAdapter();
    const rearm = vi.spyOn(transport, 'rearmNeverAttemptedCommunitySubgroupLink');

    await expect(executeCommunitySubgroupLinkRearmAction(transport, {
      childGroupJid: '120363000000000015@g.us',
      parentCommunityJid: '120363000000000007@g.us'
    })).resolves.toMatchObject({
      recoveryDisposition: 'mutation_allowed',
      mutationDisposition: 'not_attempted'
    });

    expect(rearm).toHaveBeenCalledOnce();
    expect(rearm).toHaveBeenCalledWith(
      '120363000000000015@g.us',
      '120363000000000007@g.us'
    );
  });

  it('rejects unknown fields and non-group targets before transport access', async () => {
    const transport = new MockTransportAdapter();
    const rearm = vi.spyOn(transport, 'rearmNeverAttemptedCommunitySubgroupLink');

    await expect(executeCommunitySubgroupLinkRearmAction(transport, {
      childGroupJid: 'user@lid',
      parentCommunityJid: '120363000000000007@g.us',
      force: true
    })).rejects.toThrow();

    expect(rearm).not.toHaveBeenCalled();
  });
});
