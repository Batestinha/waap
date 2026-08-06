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

export async function fetchRuntimeBridgeStatus(
  target: RuntimeBridgeTargetIdentity
): Promise<BotRuntimeConnectionStatus> {
  const url = new URL('/internal/runtime/status', target.appBaseUrl);
  const headers: Record<string, string> = {};
  const token = target.token.trim();
  if (token) {
    headers['x-wa-bot-admin-token'] = token;
  }

  let response: Response;
  try {
    response = await fetch(url, { headers });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RuntimeBridgeClientError(
      'runtime_bridge_unreachable',
      `Bot runtime bridge is not reachable at ${target.appBaseUrl}: ${detail}. Start or restart the selected account and try again.`,
      502
    );
  }

  const payload = await response.json().catch(() => null) as unknown;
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
    (value.qrCode === undefined || isRuntimeQrCodeStatus(value.qrCode));
}

function isTransportStatusSnapshot(value: unknown): boolean {
  return isRecord(value) &&
    value.mode === 'hybrid' &&
    (value.activeProviderId === undefined || isRuntimeProviderId(value.activeProviderId)) &&
    typeof value.fallbackActive === 'boolean' &&
    (value.fallbackReason === undefined || typeof value.fallbackReason === 'string') &&
    Array.isArray(value.components) &&
    value.components.length > 0 &&
    value.components.every(isTransportProviderStatus);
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
