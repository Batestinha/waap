import { describe, expect, it, vi } from 'vitest';
import { executeCommunitySubgroupLinkProbeAction } from '../src/runtime/accountRuntime/communitySubgroupLinkProbeAction';
import { MockTransportAdapter } from './support/mockTransport';

describe('community subgroup link probe runtime action', () => {
  it('validates exact group targets and delegates a read-only probe', async () => {
    const transport = new MockTransportAdapter();
    const probe = vi.spyOn(transport, 'probeCommunitySubgroupLink');

    await executeCommunitySubgroupLinkProbeAction(transport, {
      childGroupJid: '120363428998815595@g.us',
      parentCommunityJid: '120363409858426692@g.us',
      expectedParticipantWids: ['93467279667268@lid']
    });

    expect(probe).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledWith(
      '120363428998815595@g.us',
      '120363409858426692@g.us',
      ['93467279667268@lid']
    );
  });

  it('rejects unknown fields and non-group targets', async () => {
    const transport = new MockTransportAdapter();

    await expect(executeCommunitySubgroupLinkProbeAction(transport, {
      childGroupJid: 'user@lid',
      parentCommunityJid: '120363409858426692@g.us',
      expectedParticipantWids: [],
      mutate: true
    })).rejects.toThrow();
  });
});
