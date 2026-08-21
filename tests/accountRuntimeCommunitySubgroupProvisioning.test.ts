import { describe, expect, it, vi } from 'vitest';
import { provisionRuntimeCommunitySubgroup } from '../src/runtime/accountRuntime/communitySubgroupProvisioning';
import { IdentityAddressTestDouble, identityAddressResolution } from './identityAddressTestDouble';
import { MockTransportAdapter } from './support/mockTransport';

describe('account runtime community subgroup provisioning', () => {
  it('verifies the atomic parent before authoritative attendee resolution and preserves unresolved outcomes', async () => {
    const transport = new MockTransportAdapter();
    const link = vi.spyOn(transport, 'linkCommunityGroup');
    const addParticipant = vi.spyOn(transport, 'addParticipant');
    const checkpointStandalone = vi.fn(async () => undefined);
    const resolveStableIdentity = vi.fn(async (reference: string) => {
      if (reference === 'unresolved@lid') {
        throw new Error('identity unavailable');
      }
      return identityAddressResolution(
        reference,
        [reference, '351900000001@c.us'],
        '351900000001@c.us',
        undefined,
        'identity-attendee'
      );
    });
    const identityAddresses = new IdentityAddressTestDouble([{
      wid: '351900000001@c.us',
      aliases: ['351900000001@c.us', '93467279667268@lid'],
      deliveryChatId: '93467279667268@lid',
      identityId: 'identity-creator'
    }]);
    identityAddresses.resolveStableIdentity = resolveStableIdentity;

    const created = await provisionRuntimeCommunitySubgroup({
      transport,
      identityAddresses,
      title: 'Candidate Crew',
      creatorIdentityId: 'identity-creator',
      participantReferences: ['unresolved@lid', 'attendee@lid'],
      parentCommunityWid: 'community@g.us',
      checkpointStandalone
    });

    expect(checkpointStandalone).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'mock-created-community-subgroup-1@g.us',
      title: 'Candidate Crew'
    }));
    expect(checkpointStandalone.mock.invocationCallOrder[0]).toBeLessThan(link.mock.invocationCallOrder[0]!);
    expect(link).toHaveBeenCalledWith(
      'mock-created-community-subgroup-1@g.us',
      'community@g.us',
      [expect.objectContaining({ identityId: 'identity-creator' })],
      [],
      { mutationPolicy: 'verify_only' }
    );
    const firstAttendeeResolutionIndex = resolveStableIdentity.mock.calls.findIndex(
      ([reference]) => reference === 'unresolved@lid' || reference === 'attendee@lid'
    );
    expect(firstAttendeeResolutionIndex).toBeGreaterThanOrEqual(0);
    expect(link.mock.invocationCallOrder[0]).toBeLessThan(
      resolveStableIdentity.mock.invocationCallOrder[firstAttendeeResolutionIndex]!
    );
    expect(addParticipant).toHaveBeenCalledOnce();
    expect(addParticipant).toHaveBeenCalledWith(
      'mock-created-community-subgroup-1@g.us',
      '351900000001@c.us'
    );
    expect(created).toMatchObject({
      chatId: 'mock-created-community-subgroup-1@g.us',
      participants: {
        'unresolved@lid': {
          message: 'Authoritative identity resolution failed: identity unavailable',
          isInviteV4Sent: false
        },
        'attendee@lid': {
          statusCode: 200,
          isInviteV4Sent: false
        }
      }
    });
  });
});
