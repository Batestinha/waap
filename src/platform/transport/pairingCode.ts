import { TransportPairingCodeNotAcknowledgedError } from './transportErrors';
import type { TransportPairingCode } from './transportTypes';

export function acceptedPairingCode(
  code: string,
  acceptanceSource: string,
  acceptanceReference?: string | undefined
): TransportPairingCode {
  const normalizedCode = code.trim();
  if (!normalizedCode) {
    throw new Error('Transport provider returned an empty WhatsApp pairing code.');
  }
  return {
    code: normalizedCode,
    upstreamAccepted: true,
    acceptedAt: new Date().toISOString(),
    acceptanceSource,
    ...(acceptanceReference ? { acceptanceReference } : {})
  };
}

export function acknowledgedPairingCodeValue(
  providerId: string,
  result: unknown
): string | undefined {
  if (!result) {
    return undefined;
  }
  if (!isAcknowledgedPairingCode(result)) {
    throw new TransportPairingCodeNotAcknowledgedError(providerId);
  }
  return result.code;
}

function isAcknowledgedPairingCode(value: unknown): value is TransportPairingCode {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as TransportPairingCode).upstreamAccepted === true &&
    typeof (value as TransportPairingCode).code === 'string' &&
    (value as TransportPairingCode).code.trim() &&
    typeof (value as TransportPairingCode).acceptedAt === 'string' &&
    typeof (value as TransportPairingCode).acceptanceSource === 'string'
  );
}
