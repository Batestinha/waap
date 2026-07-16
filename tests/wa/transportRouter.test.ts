import { describe, expect, it, vi } from 'vitest';
import { transportCapabilitySet } from '../../src/platform/transport/capabilities';
import { createTransportRouter, TransportCapabilityError } from '../../src/platform/transport/router';
import { TransportProviderUnavailableError } from '../../src/platform/transport/transportErrors';
import {
  MockTransportAdapter,
  type SendTextOptions,
  type TransportProviderRuntimeId,
  type TransportProviderState,
  type TransportStatusSnapshot
} from '../../src/platform/transport/transportTypes';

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
    expect(webFeatures.calls).toEqual([]);
    await transport.sendText('chat@g.us', 'hello');
    expect(webFeatures.calls).toEqual([]);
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

  it('routes provider-specific pairing code requests to the selected provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid' });

    const code = await transport.requestProviderPairingCode?.('whatsmeow', '+351 999 000 111');

    expect(code).toBe('PAIR1234');
    expect(primary.calls).toEqual(['requestPairingCode:+351 999 000 111']);
    expect(webFeatures.calls).toEqual([]);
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

  it('does not route stable methods to a Web feature provider when whatsmeow is unavailable', async () => {
    const primary = new RecordingTransport('primary@mock', { unavailableSendText: true });
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid' });

    await expect(transport.sendText('chat@g.us', 'hello')).rejects.toBeInstanceOf(TransportProviderUnavailableError);

    expect(primary.calls).toEqual(['sendText:chat@g.us:hello']);
    expect(webFeatures.calls).toEqual([]);
  });

  it('does not fall back from real provider operation errors', async () => {
    const primary = new RecordingTransport('primary@mock', { sendTextError: new Error('send failed') });
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ]);

    await expect(transport.sendText('chat@g.us', 'hello')).rejects.toThrow('send failed');
    expect(webFeatures.calls).toEqual([]);
  });

  it('does not report Web as a hybrid fallback when whatsmeow is unavailable', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: false,
      transportConnected: true,
      transportState: 'starting',
      transportMessage: 'not paired'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    const status = await transport.getTransportStatus?.();

    expect(status?.activeProviderId).toBeUndefined();
    expect(status?.fallbackReason).toBeUndefined();
    expect(status).toMatchObject({
      mode: 'hybrid',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: false, connected: true },
        { providerId: 'web', role: 'feature', ready: false, connected: false, state: 'disconnected' }
      ]
    });
  });

  it('reports Web as a feature provider when hybrid uses whatsmeow-owned events', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });
    const onReady = vi.fn();

    await transport.start({ onReady });
    const status = await transport.getTransportStatus?.();

    expect(onReady).toHaveBeenCalledWith('primary@mock');
    expect(webFeatures.calls).toEqual([]);
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: true, connected: true },
        { providerId: 'web', role: 'feature', ready: false, connected: false, state: 'disconnected' }
      ]
    });

    await transport.setGroupMemberTag('chat@g.us', 'speaker');
    const startedStatus = await transport.getTransportStatus?.();

    expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
    expect(startedStatus).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: true, connected: true },
        { providerId: 'web', role: 'feature', ready: true, connected: true }
      ]
    });
  });

  it('does not promote a Web feature provider when the whatsmeow event owner is not ready', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: false,
      transportConnected: true,
      transportState: 'starting',
      transportMessage: 'not paired'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    const status = await transport.getTransportStatus?.();

    expect(status?.activeProviderId).toBeUndefined();
    expect(status?.fallbackReason).toBeUndefined();
    expect(status).toMatchObject({
      mode: 'hybrid',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: false, connected: true },
        { providerId: 'web', role: 'feature', ready: false, connected: false, state: 'disconnected' }
      ]
    });
  });
});

interface RecordingTransportOptions {
  unavailableSendText?: boolean | undefined;
  sendTextError?: Error | undefined;
  statusProviderId?: TransportProviderRuntimeId | undefined;
  transportReady?: boolean | undefined;
  transportConnected?: boolean | undefined;
  transportState?: TransportProviderState | undefined;
  transportMessage?: string | undefined;
}

class RecordingTransport extends MockTransportAdapter {
  readonly calls: string[] = [];

  constructor(botWid: string, private readonly options: RecordingTransportOptions = {}) {
    super(botWid);
  }

  override async start(...args: Parameters<MockTransportAdapter['start']>): ReturnType<MockTransportAdapter['start']> {
    this.calls.push('start');
    return super.start(...args);
  }

  override async sendText(chatId: string, text: string, options?: SendTextOptions) {
    this.calls.push(`sendText:${chatId}:${text}`);
    if (this.options.unavailableSendText) {
      throw new TransportProviderUnavailableError('whatsmeow', 'not paired');
    }
    if (this.options.sendTextError) {
      throw this.options.sendTextError;
    }
    return super.sendText(chatId, text, options);
  }

  async requestPairingCode(phoneNumber?: string): Promise<string> {
    this.calls.push(`requestPairingCode:${phoneNumber ?? ''}`);
    return 'PAIR1234';
  }

  override async getTransportStatus(): Promise<TransportStatusSnapshot> {
    if (!this.options.statusProviderId) {
      return super.getTransportStatus();
    }
    const ready = this.options.transportReady ?? true;
    const isWebFeature = this.options.statusProviderId === 'web';
    return {
      mode: isWebFeature ? 'hybrid' : 'whatsmeow',
      ...(ready && !isWebFeature ? { activeProviderId: this.options.statusProviderId } : {}),
      fallbackActive: false,
      components: [
        {
          providerId: this.options.statusProviderId,
          role: isWebFeature ? 'feature' : 'primary',
          ready,
          connected: this.options.transportConnected ?? ready,
          state: this.options.transportState ?? (ready ? 'ready' : 'starting'),
          ...(this.options.transportMessage ? { message: this.options.transportMessage } : {})
        }
      ]
    };
  }

  override async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    this.calls.push(`setGroupMemberTag:${chatId}:${tag}`);
    return super.setGroupMemberTag(chatId, tag);
  }
}
