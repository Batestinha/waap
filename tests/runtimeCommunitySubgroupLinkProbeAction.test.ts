import { describe, expect, it, vi } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../src/platform/identity/groupParticipantIdentityEvidence';
import { executeCommunitySubgroupLinkProbeAction } from '../src/runtime/accountRuntime/communitySubgroupLinkProbeAction';
import { MockTransportAdapter } from './support/mockTransport';

describe('community subgroup link probe runtime action', () => {
  it('validates exact group targets and delegates a read-only probe', async () => {
    const transport = new MockTransportAdapter();
    const probe = vi.spyOn(transport, 'probeCommunitySubgroupLink');
    const evidence = buildGroupParticipantIdentityEvidence({
      identityId: 'creator-id',
      canonicalWid: '351900000001@c.us',
      providerTargets: {
        baileys: '351900000001@s.whatsapp.net',
        whatsmeow: '10000000000029@lid'
      },
      correlationWids: ['351900000001@s.whatsapp.net', '10000000000029@lid']
    });
    const identityAddresses = {
      resolveGroupParticipantEvidenceByIdentityId: vi.fn(async () => evidence)
    };

    await executeCommunitySubgroupLinkProbeAction(transport, identityAddresses, {
      childGroupJid: '120363000000000015@g.us',
      parentCommunityJid: '120363000000000007@g.us',
      expectedParticipantIdentityIds: ['creator-id']
    });

    expect(probe).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledWith(
      '120363000000000015@g.us',
      '120363000000000007@g.us',
      [evidence]
    );
  });

  it('rejects unknown fields and non-group targets', async () => {
    const transport = new MockTransportAdapter();
    const identityAddresses = {
      resolveGroupParticipantEvidenceByIdentityId: vi.fn()
    };

    await expect(executeCommunitySubgroupLinkProbeAction(transport, identityAddresses, {
      childGroupJid: 'user@lid',
      parentCommunityJid: '120363000000000007@g.us',
      expectedParticipantIdentityIds: [],
      mutate: true
    })).rejects.toThrow();
  });
});
