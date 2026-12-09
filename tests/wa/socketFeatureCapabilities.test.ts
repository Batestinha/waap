import { describe, expect, it, vi } from 'vitest';
import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET,
  BAILEYS_OWNED_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET,
  WHATSMEOW_OWNED_TRANSPORT_METHOD_NAMES,
  transportMethodOwnerProviderId,
  transportCapabilitySet
} from '../../src/platform/transport/capabilities';
import { createBaileysFeatureTransportProvider } from '../../src/platform/transport/factory';
import { transportProviderMetadata } from '../../src/platform/transport/providerRegistry';
import { createTransportRouter } from '../../src/platform/transport/router';
import { TransportProviderUnavailableError } from '../../src/platform/transport/transportErrors';
import { MockTransportAdapter } from '../support/transportTypes';
import { createTestGroupControlGovernorRuntime } from '../support/groupControlGovernor';

describe('Feature transport capabilities', () => {
  it('fixes no operation to Baileys: every former Baileys-only operation is owned by whatsmeow', () => {
    expect(BAILEYS_OWNED_TRANSPORT_METHOD_NAMES).toEqual([]);
    for (const methodName of [
      'getBusinessCatalog', 'operateCommunitySuggestions', 'listCommunityGroupSuggestions',
      'rejectCommunityGroupSuggestion', 'createCommunitySubgroupCandidate', 'probeCommunitySubgroupLink',
      'rearmNeverAttemptedCommunitySubgroupLink', 'clearCommunityPendingInviteV4Participants',
      'linkCommunityGroup', 'unlinkCommunityGroup'
    ] as const) {
      expect(transportMethodOwnerProviderId(methodName), methodName).toBe('whatsmeow');
      expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName), methodName).toBe(false);
    }
  });

  it('serves every former WhatsApp Web operation from a socket provider', () => {
    for (const methodName of ['operateChat', 'operateContact', 'operateNativeAccount', 'canRenderNativeCarousel', 'sendNativeWebMessage', 'sendScheduledEvent'] as const) {
      expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has(methodName), methodName).toBe(true);
    }
    for (const methodName of ['canSendGroupHistoryBundle', 'addParticipantsWithHistory', 'sendGroupHistoryBundle'] as const) {
      expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has(methodName), methodName).toBe(true);
      expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName), methodName).toBe(false);
    }
    // The console viewer keeps its own linked device; it routes nothing and the bot never links it.
    expect(transportProviderMetadata('web')).toMatchObject({ primaryEligible: false, linkable: false, capabilities: [] });
  });

  it('starts the Baileys feature provider eagerly without enabling its runtime events', () => {
    const provider = createBaileysFeatureTransportProvider(new MockTransportAdapter('baileys@mock'));

    expect(provider.eagerStart).toBe(true);
    expect(provider.eventMode).toBeUndefined();
  });

  it('exposes fixed whatsmeow-owned stable reads and message pinning only through whatsmeow', () => {
    for (const methodName of WHATSMEOW_OWNED_TRANSPORT_METHOD_NAMES) {
      expect(transportMethodOwnerProviderId(methodName)).toBe('whatsmeow');
      expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(true);
      expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(false);
    }
  });

  it('routes owner-only parent deactivation through the native Go daemon', () => {
    expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has('deactivateCommunity')).toBe(false);
    expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has('deactivateCommunity')).toBe(true);
    expect(transportMethodOwnerProviderId('deactivateCommunity')).toBeUndefined();
  });

  it('sends owner-only deactivation once through the native provider', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const baileys = new MockTransportAdapter('baileys@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeow,
        capabilities: transportCapabilitySet(['start', 'stop', 'deactivateCommunity']),
        eventMode: 'full'
      },
      createBaileysFeatureTransportProvider(baileys)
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
    expect(baileys.sentMessages).toEqual([]);
  });

  it('prefers Baileys for socket feature operations the primary does not advertise', async () => {
    const primary = new MockTransportAdapter('primary@mock');
    const baileysFeatures = new MockTransportAdapter('baileys@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      createBaileysFeatureTransportProvider(baileysFeatures)
    ], {
      mode: 'hybrid',
      groupControlGovernor: createTestGroupControlGovernorRuntime()
    });

    await expect(transport.setGroupPicture('group@g.us', {
      filename: 'icon.png',
      mimeType: 'image/png',
      buffer: Buffer.from('icon')
    })).resolves.toBeUndefined();

    expect(primary.sentMessages).toEqual([]);
    expect(baileysFeatures.sentMessages).toContainEqual({
      chatId: 'group@g.us',
      kind: 'setGroupPicture',
      payload: {
        filename: 'icon.png',
        mimeType: 'image/png'
      }
    });
  });

  it('routes community suggestion reads and rejections only to whatsmeow with no provider fallback', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const baileys = new MockTransportAdapter('baileys@mock');
    const baileysList = vi.spyOn(baileys, 'listCommunityGroupSuggestions');
    const baileysReject = vi.spyOn(baileys, 'rejectCommunityGroupSuggestion');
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
      { id: 'baileys', adapter: baileys, capabilities: advertised, eventMode: 'silent' }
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
    expect(baileysList).not.toHaveBeenCalled();
    expect(baileysReject).not.toHaveBeenCalled();
  });
});
