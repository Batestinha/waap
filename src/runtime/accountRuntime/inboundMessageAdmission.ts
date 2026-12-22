import { PluginHandlerInterrupted, TransportIngressClosedError } from '../../platform/transport/transportErrors';
import type { LiveInputWindow } from '../../platform/whatsapp/editedInput';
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
  inputs?: LiveInputWindow;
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
    if (classification.reason === 'update-event' && classification.accountId && callbacks.observation.kind === 'update'
      && callbacks.inputs && !operationalSuppressionReason(message, callbacks.receivedAt)) {
      const accountId = classification.accountId;
      const handled = await callbacks.inputs.edit(message, callbacks.receivedAt, async edited => {
        // Keep the actual message id for replies. Each edit has its own durable account receipt.
        const receipt = { ...edited, id: 'edit:' + message.archive!.sourceEventId };
        const claim = await callbacks.claim(receipt, accountId);
        if (!claim.claimed) return false;
        try { await callbacks.operate(edited); }
        catch (error) {
          if (error instanceof TransportIngressClosedError) await callbacks.release(receipt, accountId);
          throw error;
        }
        return true;
      });
      if (handled) return { outcome: 'processed', accountId, archived };
    }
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
    if (callbacks.inputs) await callbacks.inputs.original(message, () => callbacks.operate(message));
    else await callbacks.operate(message);
  } catch (operationError) {
    // A disconnected worker may already have sent its reply. Keep the claim for review.
    if (operationError instanceof PluginHandlerInterrupted) throw operationError;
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
