import type { Logger } from 'pino';
import type { NormalizedMessage, TransportAdapter } from '../../platform/transport/transportTypes';
import type { InboundMessageAdmissionResult } from './inboundMessageAdmission';

export interface ReadReceiptCandidate {
  message: NormalizedMessage;
  sendReceipt: boolean;
}

export type ReadReceiptOutcome = 'marked' | 'ineligible' | 'unsupported' | 'failed';

interface AccountReadReceiptServiceOptions {
  transport: Pick<TransportAdapter, 'markMessageRead'>;
  logger: Pick<Logger, 'warn'>;
  now?: (() => Date) | undefined;
}

export class AccountReadReceiptService {
  private missingCapabilityWarned = false;

  constructor(private readonly options: AccountReadReceiptServiceOptions) {}

  async markProcessedMessageRead(candidate: ReadReceiptCandidate): Promise<ReadReceiptOutcome> {
    if (candidate.message.fromMe) {
      return 'ineligible';
    }
    try {
      if (!candidate.sendReceipt) return 'ineligible';
      const markMessageRead = this.options.transport.markMessageRead;
      if (!markMessageRead) {
        if (!this.missingCapabilityWarned) {
          this.missingCapabilityWarned = true;
          this.options.logger.warn({
            messageId: candidate.message.id,
            chatId: candidate.message.chatId
          }, 'Read receipts are enabled but the transport capability is unavailable');
        }
        return 'unsupported';
      }
      await markMessageRead.call(
        this.options.transport,
        candidate.message.id,
        this.options.now?.() ?? new Date()
      );
      return 'marked';
    } catch (error) {
      this.options.logger.warn({
        error,
        messageId: candidate.message.id,
        chatId: candidate.message.chatId,
        context: candidate.message.context
      }, 'Unable to mark processed WhatsApp message as read');
      return 'failed';
    }
  }

}

export async function markReadAfterAdmission(input: {
  admission: InboundMessageAdmissionResult;
  candidate?: ReadReceiptCandidate | undefined;
  marker: Pick<AccountReadReceiptService, 'markProcessedMessageRead'>;
}): Promise<ReadReceiptOutcome | undefined> {
  if (input.admission.outcome !== 'processed' || !input.candidate) {
    return undefined;
  }
  return input.marker.markProcessedMessageRead(input.candidate);
}
