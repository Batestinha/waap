import { describe, expect, it, vi } from 'vitest';
import { transportCapabilitySet } from '../../src/platform/transport/capabilities';
import { createTransportRouter, TransportCapabilityError } from '../../src/platform/transport/router';
import { MockTransportAdapter, type SendTextOptions } from '../../src/platform/transport/transportTypes';

describe('createTransportRouter', () => {
  it('routes stable calls to the primary provider and Web-only features to the Web provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText', 'getCurrentBotWid']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ]);
    const onReady = vi.fn();

    await transport.start({ onReady });
    await transport.sendText('chat@g.us', 'hello');
    await transport.setGroupMemberTag('chat@g.us', 'speaker');

    expect(onReady).toHaveBeenCalledWith('primary@mock');
    expect(primary.calls).toEqual(['start', 'sendText:chat@g.us:hello']);
    expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
  });

  it('keeps unsupported optional methods absent', () => {
    const primary = new RecordingTransport('primary@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ]);

    expect(transport.requestPairingCode).toBeUndefined();
  });

  it('throws a capability error for unsupported required methods', async () => {
    const primary = new RecordingTransport('primary@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ]);

    await expect(transport.setGroupMemberTag('chat@g.us', 'speaker')).rejects.toBeInstanceOf(TransportCapabilityError);
  });
});

class RecordingTransport extends MockTransportAdapter {
  readonly calls: string[] = [];

  override async start(...args: Parameters<MockTransportAdapter['start']>): ReturnType<MockTransportAdapter['start']> {
    this.calls.push('start');
    return super.start(...args);
  }

  override async sendText(chatId: string, text: string, options?: SendTextOptions) {
    this.calls.push(`sendText:${chatId}:${text}`);
    return super.sendText(chatId, text, options);
  }

  override async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    this.calls.push(`setGroupMemberTag:${chatId}:${tag}`);
    return super.setGroupMemberTag(chatId, tag);
  }
}
