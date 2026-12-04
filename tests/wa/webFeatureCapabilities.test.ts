import { describe, expect, it, vi } from 'vitest';
import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET,
  BAILEYS_OWNED_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET,
  WHATSMEOW_OWNED_TRANSPORT_METHOD_NAMES,
  WEB_FEATURE_TRANSPORT_METHOD_NAME_SET,
  transportMethodOwnerProviderId,
  transportCapabilitySet
} from '../../src/platform/transport/capabilities';
import { createBaileysFeatureTransportProvider, createWebFeatureTransportProvider } from '../../src/platform/transport/factory';
import { createTransportRouter } from '../../src/platform/transport/router';
import { TransportProviderUnavailableError } from '../../src/platform/transport/transportErrors';
import { MockTransportAdapter, type PollVoteEvent } from '../support/transportTypes';
import { createTestGroupControlGovernorRuntime } from '../support/groupControlGovernor';

describe('Feature transport capabilities', () => {
  it('exposes Baileys-owned community mutations only through Baileys', () => {
    for (const methodName of BAILEYS_OWNED_TRANSPORT_METHOD_NAMES) {
      expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(true);
      expect(WEB_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(false);
    }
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
      expect(WEB_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(false);
    }
  });

  it('routes owner-only parent deactivation through the native Go daemon', () => {
    expect(WEB_FEATURE_TRANSPORT_METHOD_NAME_SET.has('deactivateCommunity')).toBe(false);
    expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has('deactivateCommunity')).toBe(false);
    expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has('deactivateCommunity')).toBe(true);
    expect(transportMethodOwnerProviderId('deactivateCommunity')).toBeUndefined();
  });

  it('sends owner-only deactivation once through the native provider', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const web = new MockTransportAdapter('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeow,
        capabilities: transportCapabilitySet(['start', 'stop', 'deactivateCommunity']),
        eventMode: 'full'
      },
      createWebFeatureTransportProvider(web)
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
    expect(web.sentMessages).toEqual([]);
  });

  it('uses Web for poll readback while preferring Baileys for socket feature operations', async () => {
    const primary = new MockTransportAdapter('primary@mock');
    const baileysFeatures = new MockTransportAdapter('baileys@mock');
    const webFeatures = new MockTransportAdapter('web@mock');
    const baileysVote: PollVoteEvent = {
      sourceWaMsgId: 'false_group@g.us_baileys-vote_baileys-voter@c.us',
      pollWaMsgId: 'poll-1',
      pollChatId: 'group@g.us',
      voterWid: 'baileys-voter@c.us',
      selectedOptions: [{ id: 'opt-1', name: 'Option 1', number: 1 }],
      selectedOptionIds: ['opt-1'],
      selectedOptionNames: ['Option 1'],
      selectedOptionNumbers: [1]
    };
    const webVote: PollVoteEvent = {
      ...baileysVote,
      sourceWaMsgId: 'false_group@g.us_web-vote_web-voter@c.us',
      voterWid: 'web-voter@c.us',
      selectedOptions: [{ id: 'opt-2', name: 'Option 2', number: 2 }],
      selectedOptionIds: ['opt-2'],
      selectedOptionNames: ['Option 2'],
      selectedOptionNumbers: [2]
    };
    await baileysFeatures.injectPollVote(baileysVote);
    await webFeatures.injectPollVote(webVote);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      createBaileysFeatureTransportProvider(baileysFeatures),
      createWebFeatureTransportProvider(webFeatures)
    ], {
      mode: 'hybrid',
      groupControlGovernor: createTestGroupControlGovernorRuntime()
    });

    await expect(transport.getPollVotes('poll-1')).resolves.toEqual({
      pollWaMsgId: 'poll-1',
      coverage: 'complete',
      source: 'mock',
      votes: [webVote]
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
    expect(webFeatures.sentMessages).toEqual([]);
  });

  it('routes community suggestion reads and rejections only to Baileys with no provider fallback', async () => {
    const whatsmeow = new MockTransportAdapter('whatsmeow@mock');
    const baileys = new MockTransportAdapter('baileys@mock');
    const web = new MockTransportAdapter('web@mock');
    const whatsmeowList = vi.spyOn(whatsmeow, 'listCommunityGroupSuggestions');
    const whatsmeowReject = vi.spyOn(whatsmeow, 'rejectCommunityGroupSuggestion');
    const baileysList = vi.spyOn(baileys, 'listCommunityGroupSuggestions')
      .mockRejectedValue(new TransportProviderUnavailableError('baileys', 'baileys list unavailable'));
    const baileysReject = vi.spyOn(baileys, 'rejectCommunityGroupSuggestion')
      .mockRejectedValue(new TransportProviderUnavailableError('baileys', 'baileys reject unavailable'));
    const webList = vi.spyOn(web, 'listCommunityGroupSuggestions');
    const webReject = vi.spyOn(web, 'rejectCommunityGroupSuggestion');
    const advertised = transportCapabilitySet([
      'start',
      'stop',
      'listCommunityGroupSuggestions',
      'rejectCommunityGroupSuggestion'
    ]);
    const transport = createTransportRouter([
      { id: 'whatsmeow', adapter: whatsmeow, capabilities: advertised, eventMode: 'full' },
      { id: 'baileys', adapter: baileys, capabilities: advertised, eventMode: 'silent' },
      { id: 'web', adapter: web, capabilities: advertised, eventMode: 'silent' }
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
      .rejects.toThrow('baileys list unavailable');
    await expect(transport.rejectCommunityGroupSuggestion(suggestion, 'joined@g.us'))
      .rejects.toThrow('baileys reject unavailable');

    expect(baileysList).toHaveBeenCalledOnce();
    expect(baileysReject).toHaveBeenCalledOnce();
    expect(whatsmeowList).not.toHaveBeenCalled();
    expect(whatsmeowReject).not.toHaveBeenCalled();
    expect(webList).not.toHaveBeenCalled();
    expect(webReject).not.toHaveBeenCalled();
  });
});
