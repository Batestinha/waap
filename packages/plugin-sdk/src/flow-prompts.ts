import type { TemplateMessageMentions } from './templates';
import type { AssistantFlowOwner } from './assistant-flow';
import type { TranslateFn } from './i18n';
import type { SendTextOptions, PrivateDeliveryFallback, PrivateDeliveryFallbackResult } from './transport';
type PollSelectionRule = 'SINGLE' | 'MULTIPLE';

export type FlowPromptOptionInput = string | {
  id: string;
  label: string;
  /** Domain value offered when this step was rendered. */
  flowValue?: unknown;
  /** Detail shown below the title in numbered text and alongside it in polls. */
  description?: string | undefined;
  replyAliases?: string[] | undefined;
  control?: 'back' | 'skip' | 'keep' | undefined;
  exclusive?: true | undefined;
  suppressLockNotice?: true | undefined;
};

export interface FlowPromptOption {
  flowValue?: unknown;
  id: string;
  label: string;
  /** Detail shown below the title in numbered text and alongside it in polls. */
  description?: string | undefined;
  number: number;
  replyAliases?: string[] | undefined;
  isFreeText?: boolean | undefined;
  control?: 'back' | 'skip' | 'keep' | undefined;
  exclusive?: true | undefined;
  suppressLockNotice?: true | undefined;
}

export interface FlowPromptFreeTextOptionInput {
  id: string;
  label?: string | undefined;
  /** Typed answers lock silently; the prompt owner replies instead. */
  suppressLockNotice?: true | undefined;
}

export interface FlowPromptPromptInput {
  /** Propagated by the host across prompts and recovered handlers. */
  commandConversationId?: string | undefined;
  /** Shared participation in the published result, rather than requester clarification. */
  interactionRole?: 'conversation' | 'result' | undefined;
  purpose: string;
  flowSessionId?: string | undefined;
  stepId?: string | undefined;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  question: string;
  /** Immutable text delivered before the question for every active route. */
  prefaceText?: string | undefined;
  prefaceMentions?: TemplateMessageMentions | undefined;
  options: FlowPromptOptionInput[];
  freeTextOption?: FlowPromptFreeTextOptionInput | undefined;
  recipientWids: string[];
  mentionedWids?: string[] | undefined;
  questionSendOptions?: SendTextOptions | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
  eligibleVoterIdentityIds: string[];
  selectionRule?: PollSelectionRule | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  maxOptionsPerPoll?: number | undefined;
  presentation?: 'auto' | 'text' | undefined;
  combineTextEntries?: boolean | undefined;
  announceLock?: boolean | undefined;
  scheduleReconciliation?: boolean | undefined;
  expiresAt?: Date | undefined;
  /** Persisted localized notice for standalone prompt expiry. False disables it. */
  expirationNoticeText?: string | false | undefined;
  t?: TranslateFn | undefined;
}

export interface FlowPromptPromptResult {
  flowPromptId: string;
  messageIds: string[];
  hasPollMessages: boolean;
  deliveryCompletedNow: boolean;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
}

export type FlowPromptExpirationResult =
  | { status: 'expired'; flowPromptId: string; noticeSent: boolean }
  | { status: 'deferred'; flowPromptId: string; expiresAt: Date }
  | { status: 'inactive'; flowPromptId: string }
  | { status: 'session-owned'; flowPromptId: string }
  | { status: 'missing'; flowPromptId: string };

export interface FlowPromptLock {
  deliveryKey?: string | undefined;
  formAnswers?: import('./flow-form').FlowFormAnswers | undefined;
  commandConversationId?: string | undefined;
  assistantWorkflow?: AssistantFlowOwner | undefined;
  flowPromptId: string;
  purpose: string;
  flowSessionId?: string | undefined;
  stepId?: string | undefined;
  subjectType?: string | undefined;
  subjectId?: string | undefined;
  voterIdentityId: string;
  voterWid: string;
  selectedOptions: FlowPromptOption[];
  selectionRule: PollSelectionRule;
}

export type FlowPromptObservationResult =
  | { handled: false }
  | { handled: true; locked: false; reason: 'already_closed' | 'expired' | 'ineligible_voter' | 'invalid_selection' | 'help_handled' | 'lost_race' | 'unsupported_multiple_poll' }
  | { handled: true; locked: true; lock: FlowPromptLock };
