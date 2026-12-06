import { describe, expect, it, vi } from 'vitest';
import {
  linkerTargetIsReady,
  startSessionLinkerTransport,
  waitForSessionLinkerProviderCommand
} from '../src/runtime/sessionLinker/targetProvider.js';
import type {
  TransportAdapter,
  TransportEventHandlers
} from '../src/platform/transport/transportTypes.js';

describe('session linker target readiness', () => {
  it('completes an untargeted primary link on the first ready provider', () => {
    expect(linkerTargetIsReady(undefined, 'whatsmeow')).toBe(true);
  });

  it('keeps linking when a non-target provider becomes ready first', () => {
    expect(linkerTargetIsReady('web', 'whatsmeow')).toBe(false);
  });

  it('completes linking when the targeted provider becomes ready', () => {
    expect(linkerTargetIsReady('web', 'web')).toBe(true);
  });

  it('does not treat an unidentified ready event as the targeted provider', () => {
    expect(linkerTargetIsReady('baileys', undefined)).toBe(false);
  });

  it('keeps pairing commands gated until feature-provider link preparation completes', async () => {
    let releasePreparation: (() => void) | undefined;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    const transport = {
      start: vi.fn(async () => undefined),
      requestProviderQrCode: vi.fn(async () => preparation)
    } as unknown as TransportAdapter;
    const handlers: TransportEventHandlers = {};
    let started = false;

    const startup = startSessionLinkerTransport({
      transport,
      handlers,
      mode: 'link',
      targetProviderId: 'web',
      primaryProviderId: 'whatsmeow'
    }).then(() => {
      started = true;
    });

    await vi.waitFor(() => {
      expect(transport.requestProviderQrCode).toHaveBeenCalledWith('web');
    });
    expect(started).toBe(false);

    releasePreparation?.();
    await startup;

    expect(transport.start).toHaveBeenCalledWith(handlers);
    expect(started).toBe(true);
  });

  it('does not restart the primary provider during linker startup', async () => {
    const transport = {
      start: vi.fn(async () => undefined),
      requestProviderQrCode: vi.fn(async () => undefined)
    } as unknown as TransportAdapter;

    await startSessionLinkerTransport({
      transport,
      handlers: {},
      mode: 'link',
      targetProviderId: 'whatsmeow',
      primaryProviderId: 'whatsmeow'
    });

    expect(transport.requestProviderQrCode).not.toHaveBeenCalled();
  });

  it('allows pairing commands once the target provider is starting without waiting for authentication', async () => {
    const transportStart = new Promise<void>(() => undefined);
    const transport = {
      getTransportStatus: vi.fn(async () => ({
        mode: 'hybrid' as const,
        fallbackActive: false,
        components: [{
          providerId: 'baileys',
          role: 'feature' as const,
          ready: false,
          connected: true,
          state: 'starting' as const
        }]
      }))
    } as unknown as TransportAdapter;

    await expect(waitForSessionLinkerProviderCommand({
      transport,
      transportStart,
      providerId: 'baileys',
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
      providerId: 'baileys',
      timeoutMs: 100,
      pollIntervalMs: 1
    })).rejects.toThrow('provider startup failed');
  });
});
