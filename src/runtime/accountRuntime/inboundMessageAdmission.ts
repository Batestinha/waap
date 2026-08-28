import type { NormalizedMessage, TransportMessageObservation } from '../../platform/transport/transportTypes';
import type {
  AccountMessageClassification,
  AccountProcessingClaimDecision
} from '../../platform/whatsapp/accountRouting';

export type InboundMessageAdmissionOutcome = 'ignored' | 'archive-only' | 'duplicate' | 'processed';

export const MAX_OPERATIONAL_MESSAGE_AGE_MS = 15 * 60 * 1_000;

export interface InboundMessageAdmissionResult {
  outcome: InboundMessageAdmissionOutcome;
  accountId?: string | undefined;
  reason?: string | undefined;
  archived?: boolean | undefined;
}

export interface InboundMessageAdmissionCallbacks {
  observation: TransportMessageObservation;
  receivedAt: Date;
  classify: (observation: TransportMessageObservation) => Promise<AccountMessageClassification>;
  archive: (message: NormalizedMessage) => Promise<{ archived: boolean } | undefined>;
  remember: (message: NormalizedMessage) => Promise<void>;
  claim: (message: NormalizedMessage, accountId: string) => Promise<AccountProcessingClaimDecision>;
  release: (message: NormalizedMessage, accountId: string) => Promise<unknown>;
  operate: (message: NormalizedMessage) => Promise<void>;
}

export async function admitInboundMessage(
  callbacks: InboundMessageAdmissionCallbacks
): Promise<InboundMessageAdmissionResult> {
  const classification = await callbacks.classify(callbacks.observation);
  if (classification.disposition === 'ignore') {
    return {
      outcome: 'ignored',
      accountId: classification.accountId,
      reason: classification.reason
    };
  }

  const message = callbacks.observation.message;
  const archiveResult = await callbacks.archive(message);
  const archived = archiveResult?.archived ?? false;
  if (!archived) {
    await callbacks.remember(message);
  }

  if (classification.disposition === 'archive-only') {
    return {
      outcome: 'archive-only',
      accountId: classification.accountId,
      reason: classification.reason,
      archived
    };
  }

  if (!classification.accountId) {
    return {
      outcome: 'ignored',
      reason: 'missing-classified-account',
      archived
    };
  }

  const claim = await callbacks.claim(message, classification.accountId);
  if (!claim.claimed) {
    return {
      outcome: 'duplicate',
      accountId: claim.accountId,
      reason: claim.reason,
      archived
    };
  }


  const suppressionReason = operationalSuppressionReason(message, callbacks.receivedAt);
  if (suppressionReason) {
    return {
      outcome: 'archive-only',
      accountId: claim.accountId,
      reason: suppressionReason,
      archived
    };
  }

  try {
    await callbacks.operate(message);
  } catch (operationError) {
    try {
      await callbacks.release(message, claim.accountId);
    } catch (releaseError) {
      throw new AggregateError(
        [operationError, releaseError],
        'Inbound message handling failed and its processing claim could not be released.'
      );
    }
    throw operationError;
  }
  return {
    outcome: 'processed',
    accountId: claim.accountId,
    archived
  };
}

function operationalSuppressionReason(message: NormalizedMessage, receivedAt: Date): string | undefined {
  if (message.isHistoryMessage) {
    return 'history-message';
  }
  return receivedAt.getTime() - message.timestamp.getTime() > MAX_OPERATIONAL_MESSAGE_AGE_MS
    ? 'stale-account-message'
    : undefined;
}
