import { describe, expect, it } from 'vitest';
import { transportCapabilitySet } from '../../src/platform/transport/capabilities';
import { createWebFeatureTransportProvider } from '../../src/platform/transport/factory';
import { createTransportRouter } from '../../src/platform/transport/router';
import { MockTransportAdapter, type PollVoteUpdate } from '../../src/platform/transport/transportTypes';

describe('Web feature transport capabilities', () => {
  it('exposes poll vote readback and group picture updates through the Web feature provider', async () => {
    const primary = new MockTransportAdapter('primary@mock');
    const webFeatures = new MockTransportAdapter('web@mock');
    const vote: PollVoteUpdate = {
      pollWaMsgId: 'poll-1',
      pollChatId: 'group@g.us',
      voterWid: 'member@c.us',
      selectedOptions: [{ id: 'opt-1', name: 'Option 1', number: 1 }],
      selectedOptionIds: ['opt-1'],
      selectedOptionNames: ['Option 1'],
      selectedOptionNumbers: [1]
    };
    await webFeatures.injectPollVote(vote);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      createWebFeatureTransportProvider(webFeatures)
    ], { mode: 'hybrid' });

    await expect(transport.getPollVotes('poll-1')).resolves.toEqual([vote]);
    await expect(transport.setGroupPicture('group@g.us', {
      filename: 'icon.png',
      mimeType: 'image/png',
      buffer: Buffer.from('icon')
    })).resolves.toBeUndefined();

    expect(primary.sentMessages).toEqual([]);
    expect(webFeatures.sentMessages).toContainEqual({
      chatId: 'group@g.us',
      kind: 'setGroupPicture',
      payload: {
        filename: 'icon.png',
        mimeType: 'image/png'
      }
    });
  });
});
