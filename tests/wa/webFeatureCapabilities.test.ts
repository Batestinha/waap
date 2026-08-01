import { describe, expect, it } from 'vitest';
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
import { MockTransportAdapter, type PollVoteEvent } from '../support/transportTypes';

describe('Feature transport capabilities', () => {
  it('exposes Baileys-owned community mutations only through Baileys', () => {
    for (const methodName of BAILEYS_OWNED_TRANSPORT_METHOD_NAMES) {
      expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(true);
      expect(WEB_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(false);
    }
  });

  it('exposes fixed whatsmeow-owned stable reads and message pinning only through whatsmeow', () => {
    for (const methodName of WHATSMEOW_OWNED_TRANSPORT_METHOD_NAMES) {
      expect(transportMethodOwnerProviderId(methodName)).toBe('whatsmeow');
      expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(true);
      expect(BAILEYS_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(false);
      expect(WEB_FEATURE_TRANSPORT_METHOD_NAME_SET.has(methodName)).toBe(false);
    }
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
    ], { mode: 'hybrid' });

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
});
