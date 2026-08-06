import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchRuntimeBridgeStatus,
  RuntimeBridgeClientError
} from '../src/platform/operatorConsole/runtimeBridgeClient';

const target = {
  whatsAppSessionId: 'session-a',
  runtimeBindingId: 'runtime-a',
  whatsAppAccountId: 'account-a',
  appBaseUrl: 'http://runtime-a:3200',
  token: 'bridge-token'
};

describe('operator-console runtime bridge client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('authenticates and validates the selected runtime identity', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(runtimeStatus()));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchRuntimeBridgeStatus(target)).resolves.toMatchObject({
      whatsappReady: true,
      runtimeBindingId: 'runtime-a',
      whatsAppAccountId: 'account-a'
    });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('http://runtime-a:3200/internal/runtime/status'),
      { headers: { 'x-wa-bot-admin-token': 'bridge-token' } }
    );
  });

  it('classifies authentication failures and preserves the actionable server message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      statusCode: 403,
      error: 'Forbidden',
      message: 'Runtime admin actions require a configured token for non-loopback callers.'
    }, 403)));

    await expect(fetchRuntimeBridgeStatus(target)).rejects.toMatchObject({
      name: 'RuntimeBridgeClientError',
      kind: 'runtime_bridge_auth_failed',
      statusCode: 403,
      message: 'Runtime admin actions require a configured token for non-loopback callers.'
    });
  });

  it.each([
    ['WhatsApp session', { whatsAppSessionId: 'session-b' }, 'account mismatch'],
    ['runtime binding', { runtimeBindingId: 'runtime-b' }, 'binding mismatch'],
    ['WhatsApp account', { whatsAppAccountId: 'account-b' }, 'target mismatch']
  ])('rejects a mismatched %s', async (_label, override, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(runtimeStatus(override))));

    await expect(fetchRuntimeBridgeStatus(target)).rejects.toEqual(expect.objectContaining<Partial<RuntimeBridgeClientError>>({
      kind: 'runtime_identity_mismatch',
      statusCode: 409,
      message: expect.stringContaining(message)
    }));
  });
});

function runtimeStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    runtime: 'hybrid',
    transport: {
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [{
        providerId: 'whatsmeow',
        role: 'primary',
        ready: true,
        connected: true,
        state: 'ready'
      }]
    },
    whatsAppSessionId: 'session-a',
    runtimeBindingId: 'runtime-a',
    whatsAppAccountId: 'account-a',
    whatsappEnabled: true,
    whatsappReady: true,
    state: 'ready',
    ...overrides
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}
