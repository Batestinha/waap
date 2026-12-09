import { describe, expect, it, vi } from 'vitest';
import {
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET,
  transportMethodOwnerProviderId,
  transportMethodPolicyConfigurable,
  transportCapabilitySet
} from '../../src/platform/transport/capabilities';
import { transportProviderMetadata } from '../../src/platform/transport/providerRegistry';
import { createTransportRouter, TransportCapabilityError } from '../../src/platform/transport/router';
import { TransportProviderUnavailableError } from '../../src/platform/transport/transportErrors';
import { MockTransportAdapter } from '../support/transportTypes';
import { createTestGroupControlGovernorRuntime } from '../support/groupControlGovernor';

describe('Transport capabilities with whatsmeow as the only transport', () => {
  it('owns every former Baileys-only operation on whatsmeow', () => {
    for (const methodName of [
      'getBusinessCatalog', 'operateCommunitySuggestions', 'listCommunityGroupSuggestions',
      'rejectCommunityGroupSuggestion', 'createCommunitySubgroupCandidate', 'probeCommunitySubgroupLink',
      'rearmNeverAttemptedCommunitySubgroupLink', 'clearCommunityPendingInviteV4Participants',
      'linkCommunityGroup', 'unlinkCommunityGroup', 'canSendGroupHistoryBundle', 'addParticipantsWithHistory',
      'sendGroupHistoryBundle', 'setGroupPicture', 'deactivateCommunity'
    ] as const) {
      expect(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET.has(methodName), methodName).toBe(true);
      expect(transportMethodOwnerProviderId(methodName), methodName).toBe('whatsmeow');
      expect(transportMethodPolicyConfigurable(methodName), methodName).toBe(false);
    }
  });

  it('serves every former WhatsApp Web operation from whatsmeow', () => {
    for (const methodName of ['operateChat', 'operateContact', 'operateNativeAccount', 'canRenderNativeCarousel', 'sendNativeWebMessage', 'sendScheduledEvent'] as const) {
      expect(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET.has(methodName), methodName).toBe(true);
    }
    // The console viewer keeps its own linked device; it routes nothing and the bot never links it.
    expect(transportProviderMetadata('web')).toMatchObject({ primaryEligible: false, linkable: false, capabilities: [] });
  });

  it('sends owner-only deactivation once through whatsmeow', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const other = new MockTransportAdapter('other@mock');
    const advertised = transportCapabilitySet(['start', 'stop', 'deactivateCommunity']);
    const transport = createTransportRouter([
      { id: 'whatsmeow', adapter: whatsmeow, capabilities: advertised, eventMode: 'full' },
      { id: 'other', adapter: other, capabilities: advertised, eventMode: 'silent' }
    ], {
      mode: 'hybrid',
      primaryProviderId: 'whatsmeow',
      groupControlGovernor: createTestGroupControlGovernorRuntime()
    });

    await transport.start({});
    await expect(transport.deactivateCommunity('community@g.us')).resolves.toBeUndefined();
    await transport.stop();

    expect(whatsmeow.sentMessages).toContainEqual({
      chatId: 'community@g.us',
      kind: 'deactivateCommunity',
      payload: {}
    });
    expect(other.sentMessages).toEqual([]);
  });

  it('never hands an operation whatsmeow does not advertise to another provider', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const other = new MockTransportAdapter('other@mock');
    const transport = createTransportRouter([
      { id: 'whatsmeow', adapter: whatsmeow, capabilities: transportCapabilitySet(['start', 'stop', 'sendText']), eventMode: 'full' },
      { id: 'other', adapter: other, capabilities: transportCapabilitySet(['start', 'stop', 'setGroupPicture']), eventMode: 'silent' }
    ], {
      mode: 'hybrid',
      groupControlGovernor: createTestGroupControlGovernorRuntime()
    });

    await expect(transport.setGroupPicture('group@g.us', {
      filename: 'icon.png',
      mimeType: 'image/png',
      buffer: Buffer.from('icon')
    })).rejects.toBeInstanceOf(TransportCapabilityError);

    expect(whatsmeow.sentMessages).toEqual([]);
    expect(other.sentMessages).toEqual([]);
  });

  it('routes community suggestion reads and rejections only to whatsmeow with no provider fallback', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const other = new MockTransportAdapter('other@mock');
    const otherList = vi.spyOn(other, 'listCommunityGroupSuggestions');
    const otherReject = vi.spyOn(other, 'rejectCommunityGroupSuggestion');
    const whatsmeowList = vi.spyOn(whatsmeow, 'listCommunityGroupSuggestions')
      .mockRejectedValue(new TransportProviderUnavailableError('whatsmeow', 'whatsmeow list unavailable'));
    const whatsmeowReject = vi.spyOn(whatsmeow, 'rejectCommunityGroupSuggestion')
      .mockRejectedValue(new TransportProviderUnavailableError('whatsmeow', 'whatsmeow reject unavailable'));
    const advertised = transportCapabilitySet([
      'start',
      'stop',
      'listCommunityGroupSuggestions',
      'rejectCommunityGroupSuggestion'
    ]);
    const transport = createTransportRouter([
      { id: 'whatsmeow', adapter: whatsmeow, capabilities: advertised, eventMode: 'full' },
      { id: 'other', adapter: other, capabilities: advertised, eventMode: 'silent' }
    ], {
      mode: 'hybrid',
      primaryProviderId: 'whatsmeow',
      groupControlGovernor: createTestGroupControlGovernorRuntime()
    });
    const suggestion = {
      communityJid: '120363000000000005@g.us',
      childGroupJid: '120363000000000009@g.us',
      creatorJid: '120363952630421@lid'
    };

    await expect(transport.listCommunityGroupSuggestions(suggestion.communityJid, 'joined@g.us'))
      .rejects.toThrow('whatsmeow list unavailable');
    await expect(transport.rejectCommunityGroupSuggestion(suggestion, 'joined@g.us'))
      .rejects.toThrow('whatsmeow reject unavailable');

    expect(whatsmeowList).toHaveBeenCalledOnce();
    expect(whatsmeowReject).toHaveBeenCalledOnce();
    expect(otherList).not.toHaveBeenCalled();
    expect(otherReject).not.toHaveBeenCalled();
  });
});
