import { describe, expect, it, vi } from 'vitest';
import {
  sessionLinkerProviderId,
  waitForSessionLinkerProviderCommand
} from '../src/runtime/sessionLinker/targetProvider.js';
import type { TransportAdapter } from '../src/platform/transport/transportTypes.js';

describe('session linker provider', () => {
  it('links the WhatsApp connection, named or not', () => {
    expect(sessionLinkerProviderId('whatsmeow')).toBe('whatsmeow');
    expect(sessionLinkerProviderId(' whatsmeow ')).toBe('whatsmeow');
    expect(sessionLinkerProviderId(undefined)).toBe('whatsmeow');
    expect(sessionLinkerProviderId('')).toBe('whatsmeow');
  });

  it('refuses any other provider: there is no second one to link', () => {
    expect(() => sessionLinkerProviderId('baileys')).toThrow(
      'SESSION_LINKER_PROVIDER_ID=baileys is not a WhatsApp connection: the linker links whatsmeow only.'
    );
    expect(() => sessionLinkerProviderId('web', 'providerId')).toThrow('providerId=web is not a WhatsApp connection');
  });

  it('allows pairing commands once the connection is starting without waiting for authentication', async () => {
    const transportStart = new Promise<void>(() => undefined);
    const transport = {
      getTransportStatus: vi.fn(async () => ({
        mode: 'hybrid' as const,
        fallbackActive: false,
        components: [{
          providerId: 'whatsmeow',
          role: 'primary' as const,
          ready: false,
          connected: true,
          state: 'starting' as const
        }]
      }))
    } as unknown as TransportAdapter;

    await expect(waitForSessionLinkerProviderCommand({
      transport,
      transportStart,
      providerId: 'whatsmeow',
      timeoutMs: 100
    })).resolves.toBeUndefined();
  });

  it('propagates provider startup failures while waiting to request a pairing code', async () => {
    const transport = {
      getTransportStatus: vi.fn(async () => ({
        mode: 'hybrid' as const,
        fallbackActive: false,
        components: []
      }))
    } as unknown as TransportAdapter;

    await expect(waitForSessionLinkerProviderCommand({
      transport,
      transportStart: Promise.reject(new Error('provider startup failed')),
      providerId: 'whatsmeow',
      timeoutMs: 100,
      pollIntervalMs: 1
    })).rejects.toThrow('provider startup failed');
  });
});
