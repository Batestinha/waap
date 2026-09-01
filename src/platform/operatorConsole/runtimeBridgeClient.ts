import type { BotRuntimeConnectionStatus } from './types';

export interface RuntimeBridgeTargetIdentity {
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  appBaseUrl: string;
  token: string;
}

export type RuntimeBridgeClientErrorKind =
  | 'runtime_bridge_unreachable'
  | 'runtime_bridge_timeout'
  | 'runtime_bridge_auth_failed'
  | 'runtime_status_http_error'
  | 'runtime_status_invalid'
  | 'runtime_identity_mismatch';

export class RuntimeBridgeClientError extends Error {
  constructor(
    readonly kind: RuntimeBridgeClientErrorKind,
    message: string,
    readonly statusCode: number
  ) {
    super(message);
    this.name = 'RuntimeBridgeClientError';
  }
}

export class RuntimeBridgeTimeoutError extends RuntimeBridgeClientError {
  constructor(
    appBaseUrl: string,
    timeoutMs: number,
    operation = 'status check'
  ) {
    super(
      'runtime_bridge_timeout',
      `Bot runtime bridge ${operation} at ${appBaseUrl} timed out after ${timeoutMs}ms. Start or restart the selected account and try again.`,
      504
    );
    this.name = 'RuntimeBridgeTimeoutError';
  }
}

export const RUNTIME_BRIDGE_STATUS_TIMEOUT_MS = 5_000;

export async function fetchRuntimeBridgeStatus(
  target: RuntimeBridgeTargetIdentity
): Promise<BotRuntimeConnectionStatus> {
  const url = new URL('/internal/runtime/status', target.appBaseUrl);
  const headers: Record<string, string> = {};
  const token = target.token.trim();
  if (token) {
    headers['x-wa-bot-admin-token'] = token;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, RUNTIME_BRIDGE_STATUS_TIMEOUT_MS);
  if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
    timeout.unref();
  }
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    const payload = await response.json().catch((error) => {
      if (timedOut) {
        throw error;
      }
      return null;
    }) as unknown;
    if (!response.ok) {
      throw new RuntimeBridgeClientError(
        response.status === 401 || response.status === 403
          ? 'runtime_bridge_auth_failed'
          : 'runtime_status_http_error',
        runtimeBridgeErrorMessage(payload) ?? `Bot runtime bridge status returned HTTP ${response.status}.`,
        response.status
      );
    }
    if (!isBotRuntimeConnectionStatus(payload)) {
      throw new RuntimeBridgeClientError(
        'runtime_status_invalid',
        'Bot runtime status returned an invalid response.',
        502
      );
    }

    assertRuntimeIdentity(target, payload);
    return payload;
  } catch (error) {
    if (error instanceof RuntimeBridgeClientError) {
      throw error;
    }
    if (timedOut) {
      throw new RuntimeBridgeTimeoutError(
        target.appBaseUrl,
        RUNTIME_BRIDGE_STATUS_TIMEOUT_MS
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RuntimeBridgeClientError(
      'runtime_bridge_unreachable',
      `Bot runtime bridge is not reachable at ${target.appBaseUrl}: ${detail}. Start or restart the selected account and try again.`,
      502
    );
  } finally {
    clearTimeout(timeout);
  }
}

export function runtimeBridgeErrorMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  if (message) {
    return message;
  }
  const error = typeof payload.error === 'string' ? payload.error.trim() : '';
  return error || undefined;
}

function assertRuntimeIdentity(
  target: RuntimeBridgeTargetIdentity,
  status: BotRuntimeConnectionStatus
): void {
  if (status.whatsAppSessionId !== target.whatsAppSessionId) {
    throw new RuntimeBridgeClientError(
      'runtime_identity_mismatch',
      `Bot runtime bridge account mismatch: expected ${target.whatsAppSessionId}, got ${status.whatsAppSessionId}.`,
      409
    );
  }
  if (status.runtimeBindingId !== target.runtimeBindingId) {
    throw new RuntimeBridgeClientError(
      'runtime_identity_mismatch',
      `Bot runtime bridge binding mismatch: expected ${target.runtimeBindingId}, got ${status.runtimeBindingId}.`,
      409
    );
  }
  if (status.whatsAppAccountId !== target.whatsAppAccountId) {
    throw new RuntimeBridgeClientError(
      'runtime_identity_mismatch',
      `Bot runtime bridge target mismatch: expected ${target.whatsAppAccountId}, got ${status.whatsAppAccountId}.`,
      409
    );
  }
}

function isBotRuntimeConnectionStatus(value: unknown): value is BotRuntimeConnectionStatus {
  if (!isRecord(value)) {
    return false;
  }
  return value.ok === true &&
    value.runtime === 'hybrid' &&
    isTransportStatusSnapshot(value.transport) &&
    typeof value.whatsAppSessionId === 'string' &&
    typeof value.whatsAppAccountId === 'string' &&
    typeof value.runtimeBindingId === 'string' &&
    typeof value.whatsappEnabled === 'boolean' &&
    typeof value.whatsappReady === 'boolean' &&
    ['starting', 'ready', 'disconnected', 'failed'].includes(String(value.state)) &&
    (value.pluginRuntime === undefined || isPluginRuntimeActivationSnapshot(value.pluginRuntime)) &&
    (value.qrCode === undefined || isRuntimeQrCodeStatus(value.qrCode));
}

function isPluginRuntimeActivationSnapshot(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.consumerKey === 'string' &&
    typeof value.processInstanceId === 'string' &&
    ['LOADING', 'ACTIVE', 'DRAINING', 'FAILED', 'STOPPED'].includes(String(value.state)) &&
    isPositiveRevision(value.targetRevision) &&
    (value.loadedRevision === null || isPositiveRevision(value.loadedRevision)) &&
    isPositiveRevision(value.desiredRevision) &&
    typeof value.activationPending === 'boolean' &&
    typeof value.requestedAt === 'string' &&
    typeof value.activateAfter === 'string' &&
    typeof value.reason === 'string' &&
    (value.effectiveFingerprint === null || typeof value.effectiveFingerprint === 'string') &&
    Array.isArray(value.loadedPlugins) &&
    value.loadedPlugins.every((plugin) => isPluginRuntimeListEntry(plugin, 'version')) &&
    Array.isArray(value.skippedPlugins) &&
    value.skippedPlugins.every((plugin) => isPluginRuntimeListEntry(plugin, 'reason')) &&
    (value.lastError === null || typeof value.lastError === 'string');
}

function isPluginRuntimeListEntry(value: unknown, detailKey: 'version' | 'reason'): boolean {
  return isRecord(value) &&
    typeof value.pluginId === 'string' &&
    typeof value[detailKey] === 'string';
}

function isPositiveRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isTransportStatusSnapshot(value: unknown): boolean {
  return isRecord(value) &&
    value.mode === 'hybrid' &&
    (value.activeProviderId === undefined || isRuntimeProviderId(value.activeProviderId)) &&
    typeof value.fallbackActive === 'boolean' &&
    (value.fallbackReason === undefined || typeof value.fallbackReason === 'string') &&
    Array.isArray(value.components) &&
    value.components.length > 0 &&
    value.components.every(isTransportProviderStatus) &&
    (value.groupControlGovernor === undefined || isGroupControlGovernorStatus(value.groupControlGovernor));
}

function isGroupControlGovernorStatus(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.accountId === 'string' &&
    typeof value.closed === 'boolean' &&
    isRecord(value.queued) &&
    isNonNegativeInteger(value.queued.total) &&
    isNonNegativeInteger(value.queued.mutations) &&
    isNonNegativeInteger(value.queued.reads) &&
    (value.inFlight === undefined || (
      isRecord(value.inFlight) &&
      typeof value.inFlight.method === 'string' &&
      isGroupControlPriority(value.inFlight.priority) &&
      isNonNegativeInteger(value.inFlight.startedAtMs)
    )) &&
    (value.waiting === undefined || (
      isRecord(value.waiting) &&
      typeof value.waiting.method === 'string' &&
      isGroupControlPriority(value.waiting.priority)
    )) &&
    (value.nextDispatchAtMs === undefined || isNonNegativeInteger(value.nextDispatchAtMs)) &&
    (value.cooldown === undefined || (
      isRecord(value.cooldown) &&
      isNonNegativeInteger(value.cooldown.untilMs) &&
      isNonNegativeInteger(value.cooldown.strikeCount) &&
      isNonNegativeInteger(value.cooldown.lastRateLimitAtMs)
    )) &&
    isRecord(value.cooldownPersistence) &&
    ['healthy', 'degraded'].includes(String(value.cooldownPersistence.state)) &&
    (value.cooldownPersistence.lastSuccessAtMs === undefined ||
      isNonNegativeInteger(value.cooldownPersistence.lastSuccessAtMs)) &&
    (value.cooldownPersistence.lastFailureAtMs === undefined ||
      isNonNegativeInteger(value.cooldownPersistence.lastFailureAtMs)) &&
    isRecord(value.counters) &&
    [
      value.counters.bypassed,
      value.counters.queued,
      value.counters.dispatched,
      value.counters.completed,
      value.counters.failed,
      value.counters.providerRateLimits,
      value.counters.localDeferrals,
      value.counters.cooldownStoreFailures
    ].every(isNonNegativeInteger);
}

function isGroupControlPriority(value: unknown): boolean {
  return value === 'mutation' || value === 'read';
}

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTransportProviderStatus(value: unknown): boolean {
  return isRecord(value) &&
    isRuntimeProviderId(value.providerId) &&
    ['primary', 'fallback', 'feature'].includes(String(value.role)) &&
    typeof value.ready === 'boolean' &&
    typeof value.connected === 'boolean' &&
    ['ready', 'starting', 'idle', 'unavailable', 'disconnected'].includes(String(value.state)) &&
    (value.userWid === undefined || typeof value.userWid === 'string') &&
    (value.message === undefined || typeof value.message === 'string');
}

function isRuntimeProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRuntimeQrCodeStatus(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.value === 'string' &&
    typeof value.receivedAt === 'string' &&
    Array.isArray(value.matrix) &&
    value.matrix.every((row) => typeof row === 'string' && /^[01]+$/.test(row));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
