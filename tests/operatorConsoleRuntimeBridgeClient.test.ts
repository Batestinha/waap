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
      whatsAppAccountId: 'account-a',
      transport: {
        groupControlGovernor: {
          queued: { total: 0 },
          cooldownPersistence: { state: 'healthy' }
        }
      },
      pluginRuntime: {
        consumerKey: 'account-runtime:runtime-a',
        desiredRevision: 4,
        loadedRevision: 4,
        activationPending: false
      }
    });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('http://runtime-a:3200/internal/runtime/status'),
      expect.objectContaining({
        headers: { 'x-wa-bot-admin-token': 'bridge-token' },
        signal: expect.any(AbortSignal)
      })
    );
  });

  it('classifies a five-second status timeout distinctly as HTTP 504', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }));

    try {
      const status = fetchRuntimeBridgeStatus(target);
      const rejection = expect(status).rejects.toMatchObject({
        name: 'RuntimeBridgeTimeoutError',
        kind: 'runtime_bridge_timeout',
        statusCode: 504,
        message: expect.stringContaining('timed out after 5000ms')
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(requestSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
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

  it('rejects a malformed plugin runtime activation snapshot', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(runtimeStatus({
      pluginRuntime: {
        ...pluginRuntimeStatus(),
        desiredRevision: '4'
      }
    }))));

    await expect(fetchRuntimeBridgeStatus(target)).rejects.toMatchObject({
      kind: 'runtime_status_invalid',
      statusCode: 502
    });
  });

  it('passes app state repair entries through and rejects malformed ones', async () => {
    const recovery = { collection: 'regular_low', requestedAt: '2026-11-03T17:00:00.000Z', completedAt: null, error: null, pending: true };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(runtimeStatus({ appStateRecovery: [recovery] }))));
    await expect(fetchRuntimeBridgeStatus(target)).resolves.toMatchObject({ appStateRecovery: [recovery] });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(runtimeStatus({ appStateRecovery: [{ collection: 'regular_low' }] }))));
    await expect(fetchRuntimeBridgeStatus(target)).rejects.toMatchObject({ kind: 'runtime_status_invalid' });
  });

  it('accepts legacy diagnostic extras while validating the supported transport fields', async () => {
    const status = runtimeStatus();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(status)));
    await expect(fetchRuntimeBridgeStatus(target)).resolves.toMatchObject({ whatsappReady: true });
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
      }],
      groupControlGovernor: {
        accountId: 'account-a',
        closed: false,
        queued: { total: 0, mutations: 0, reads: 0 },
        cooldownPersistence: { state: 'healthy', lastSuccessAtMs: 1_786_752_000_000 },
        counters: {
          bypassed: 10,
          queued: 2,
          dispatched: 2,
          completed: 2,
          failed: 0,
          providerRateLimits: 0,
          localDeferrals: 0,
          cooldownStoreFailures: 0
        }
      }
    },
    whatsAppSessionId: 'session-a',
    runtimeBindingId: 'runtime-a',
    whatsAppAccountId: 'account-a',
    whatsappEnabled: true,
    whatsappReady: true,
    state: 'ready',
    pluginRuntime: pluginRuntimeStatus(),
    ...overrides
  };
}

function pluginRuntimeStatus(): Record<string, unknown> {
  return {
    consumerKey: 'account-runtime:runtime-a',
    processInstanceId: 'process-a',
    state: 'ACTIVE',
    targetRevision: 4,
    loadedRevision: 4,
    desiredRevision: 4,
    activationPending: false,
    requestedAt: '2026-08-06T12:00:00.000Z',
    activateAfter: '2026-08-06T12:00:05.000Z',
    reason: 'plugin.install',
    effectiveFingerprint: 'effective-fingerprint',
    loadedPlugins: [{ pluginId: 'vendor.weather', version: '2.0.0' }],
    skippedPlugins: [{ pluginId: 'vendor.blocked', reason: 'Trust policy blocked loading.' }],
    lastError: null
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}
