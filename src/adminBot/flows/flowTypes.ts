import type { NormalizedMessage, SendTextOptions } from '../../platform/transport/transportTypes';
import type { TranslateFn } from '../../platform/i18n';

export type FlowContextRequirement = 'private' | 'group' | 'either';

export type FlowStepKind =
  | 'choice'
  | 'text'
  | 'media'
  | 'document'
  | 'image'
  | 'location'
  | 'confirmation';

export interface FlowOption {
  label: string;
  value: unknown;
}

export interface FlowStep {
  id: string;
  kind: FlowStepKind;
  prompt: string;
  promptForState?: ((state: FlowState) => string) | undefined;
  optionsForState?: ((state: FlowState) => FlowOption[]) | undefined;
  mentionedWidsForState?: ((state: FlowState) => string[]) | undefined;
  promptSendOptionsForState?: ((state: FlowState) => SendTextOptions | undefined) | undefined;
  resolveInput?: ((input: FlowStepInputResolutionInput) => FlowStepInputHandlerResult | undefined) | undefined;
  options?: FlowOption[] | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  maxSelectionsForState?: ((state: FlowState) => number | undefined) | undefined;
  nextStepId?: string | undefined;
  nextStepIdByValue?: Record<string, string> | undefined;
  privateOnly?: boolean | undefined;
  groupOnly?: boolean | undefined;
  skipOnSymbolInput?: boolean | undefined;
  resolveSkippedInput?: ((input: FlowStepInputResolutionInput) => FlowStepInputHandlerResult | undefined) | undefined;
}

export interface FlowStepInputResolutionInput {
  definition: FlowDefinition;
  state: FlowState;
  step: FlowStep;
  input: string;
  message?: NormalizedMessage | undefined;
}

export type FlowStepInputHandlerResult =
  | { status: 'use-value'; value: unknown }
  | { status: 'error'; state?: FlowState | undefined; reply: string };

export interface FlowDefinition {
  flowType: string;
  t: TranslateFn;
  initialStepId: string;
  context: FlowContextRequirement;
  timeoutMinutes: number;
  completionReply?: string | false | undefined;
  steps: Record<string, FlowStep>;
}

export interface FlowNavigationCheckpoint {
  /** Step whose successful answer created this checkpoint. */
  stepId: string;
  /** Distinguishes an absent value from a previously stored JSON value. */
  priorValuePresent: boolean;
  priorValue?: unknown;
}

export interface FlowState {
  currentStepId: string;
  history: string[];
  data: Record<string, unknown>;
  /**
   * Durable reversible path. Older sessions intentionally omit this field and
   * therefore treat their current step as a hard navigation boundary.
   */
  navigationStack?: FlowNavigationCheckpoint[] | undefined;
  /**
   * Durable evidence for the session's first prompt. Unlike
   * `promptDelivery`, this record is never replaced when the flow advances.
   */
  initialPromptDelivery?: FlowInitialPromptDelivery | undefined;
  /**
   * Durable delivery state for the prompt belonging to `currentStepId`.
   *
   * `deliveryKey` is stable across recovery attempts and is threaded into
   * FlowEngine-owned sends (with derived keys for multi-part prompts).
   */
  promptDelivery?: FlowStepPromptDelivery | undefined;
}

export type FlowStepPromptDeliveryStatus =
  | 'preparing'
  | 'preparation-failed'
  | 'pending'
  | 'dispatching'
  | 'delivered';

export interface FlowStepPromptDelivery {
  deliveryKey: string;
  stepId: string;
  status: FlowStepPromptDeliveryStatus;
  /** Immutable text delivered immediately before this step's first prompt. */
  prefaceText?: string | undefined;
  /** Durable receipt for a directly delivered, non-choice preface. */
  prefaceDeliveredAt?: string | undefined;
  prefaceMessageId?: string | undefined;
  attemptId?: string | undefined;
  updatedAt: string;
}

export type FlowInitialPromptDeliveryStatus = 'pending' | 'delivered';

export interface FlowInitialPromptDelivery {
  deliveryKey: string;
  stepId: string;
  status: FlowInitialPromptDeliveryStatus;
  updatedAt: string;
}

export type FlowInputResolution =
  | { status: 'continue'; state: FlowState; nextStep: FlowStep }
  | { status: 'complete'; state: FlowState; reply: string }
  | { status: 'cancelled'; state: FlowState; reply: string }
  | { status: 'back'; state: FlowState }
  | { status: 'error'; state: FlowState; reply: string };

export interface FlowRuntimeInput {
  message: NormalizedMessage;
  input: string;
}
