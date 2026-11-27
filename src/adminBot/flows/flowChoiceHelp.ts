import type { NormalizedMessage } from '../../platform/transport/transportTypes';
import type { TranslateFn } from '../../platform/i18n/types';
import type { ChoiceReplyError } from './choiceParser';

export interface FlowChoiceHelpInput {
  promptId: string;
  sessionId?: string | undefined;
  stepId?: string | undefined;
  chatId: string;
  actorIdentityId: string;
  message: NormalizedMessage;
  question: string;
  options: { number: number; label: string; description?: string | undefined }[];
  minSelections: number;
  maxSelections: number;
  t: TranslateFn;
  isCurrent(): Promise<boolean>;
}

export interface FlowChoiceHelp {
  accept(input: FlowChoiceHelpInput): Promise<boolean>;
  explicit(input: FlowChoiceHelpInput): Promise<boolean>;
  invalid(input: FlowChoiceHelpInput, error: ChoiceReplyError): Promise<'answered' | 'offer' | undefined>;
  offered(input: FlowChoiceHelpInput, messageId: string): Promise<void>;
}

export function choiceReplyRequestsHelp(body: string): boolean {
  const text = body.trim().replace(/^@\S+\s+/u, '');
  return /^(?:help|ajuda|preciso de ajuda)(?:[.!?])?$/iu.test(text)
    || (/\p{L}/u.test(text) && /[?？]\s*$/u.test(text))
    || /^(?:what|which|why|how|where|when|who|can i|could i|should i|do i|what's|qual|quais|como|onde|quando|quem|porqu[eê]|por que|o que|posso|devo)(?:\s|$)/iu.test(text);
}

export function isFlowHelpAcceptance(body: string): boolean {
  return /^(?:yes|sim|help|ajuda)[.!]?$/iu.test(body.trim());
}
