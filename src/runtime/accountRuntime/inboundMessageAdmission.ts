import type { NormalizedMessage, TransportMessageObservation } from '../../platform/transport/transportTypes';
import type {
  AccountMessageClassification,
  AccountProcessingClaimDecision
} from '../../platform/whatsapp/accountRouting';

export type InboundMessageAdmissionOutcome = 'ignored' | 'archive-only' | 'duplicate' | 'processed';

export interface InboundMessageAdmissionResult {
  outcome: InboundMessageAdmissionOutcome;
  accountId?: string | undefined;
  reason?: string | undefined;
  archived?: boolean | undefined;
}

export interface InboundMessageAdmissionCallbacks {
  observation: TransportMessageObservation;
  classify: (observation: TransportMessageObservation) => Promise<AccountMessageClassification>;
  archive: (message: NormalizedMessage) => Promise<{ archived: boolean } | undefined>;
  remember: (message: NormalizedMessage) => Promise<void>;
  claim: (message: NormalizedMessage, accountId: string) => Promise<AccountProcessingClaimDecision>;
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

  await callbacks.operate(message);
  return {
    outcome: 'processed',
    accountId: claim.accountId,
    archived
  };
}
