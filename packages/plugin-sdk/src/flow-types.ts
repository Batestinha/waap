import type { TemplateMessageMentions, ResolvedTemplateMessage } from './templates';
import type { NormalizedMessage, SendTextOptions } from './transport';
import type { TranslateFn } from './i18n';
import type { CommandInteractionPolicy } from './command-interaction';

import type { FlowFormDraft, FlowFormField } from './flow-form';
import type { FlowOutput, FlowCompletionAction } from './flow-output';
export type { FlowOutput, FlowCompletionAction } from './flow-output';
export type { FlowFormAnswers, FlowFormField } from './flow-form';

export type FlowContextRequirement = 'private' | 'group' | 'either';

export type FlowStepKind =
  | 'choice'
  | 'text'
  | 'media'
  | 'document'
  | 'image'
  | 'location'
  | 'confirmation'
  | 'form';

export interface FlowOption {
  /** Stable option ID for an authored carousel. */
  id?: string | undefined;
  label: string;
  description?: string | undefined;
  /**
   * Core API 0.3.68. A staged image the plugin owns that shows this option. When every option of a private choice
   * has one, waap may show the choice as an image carousel (two to ten options); otherwise as an ordinary choice.
   */
  imageId?: string | undefined;
  value: unknown;
  /** Exact text shortcuts accepted in addition to the displayed label and number. */
  replyAliases?: string[] | undefined;
  /** Mutually exclusive controls such as All must be submitted on their own. */
  exclusive?: true | undefined;
}

export interface FlowSavedAnswer {
  /** JSON-serializable original answer, including null or [] for a saved omission. */
  value: unknown;
  label: string;
}

export interface FlowStepNavigation {
  /** A routing-only choice may open its sole submenu without collecting an answer. */
  singleOption?: 'open-submenu' | undefined;
  /**
   * The step can be skipped. `/skip` always skips it, and where native controls can be shown the engine offers a Skip
   * control (a button, or a choice in the step's menu or form); it never adds text to the plugin's prompt for this.
   * Core API 0.3.104 `option`: nothing else skips, so the step's resolver receives every other reply, including a
   * symbol alone. `unreserved-symbols` (legacy) also skips on a symbol-only reply that no option claims.
   */
  skip?: 'option' | 'unreserved-symbols' | undefined;
  /** Reconstruct this from the original draft, never from the current edited answer. */
  keep?: FlowSavedAnswer | undefined;
}

/** Core API 0.3.89. A selectable reply on a text step. The input is processed by the step's text resolver. */
export interface FlowTextReplyChoice {
  label: string;
  input: string;
}

type FlowStepPromptMessage = import('./template-mentions').ResolvedTemplateMessage & {
  replyChoices?: FlowTextReplyChoice[] | undefined;
};

export interface FlowStep {
  id: string;
  kind: FlowStepKind;
  /**
   * @deprecated Core API 0.3.68: ignored. The engine sends every confirmation it can as a native tap, and typed
   * CONFIRM always works.
   */
  confirmationMode?: 'typed' | 'tap' | undefined;
  introduction?: FlowOutput | ((state: FlowState) => FlowOutput | undefined) | undefined;
  /** @deprecated Core API 0.3.68: give each option an `imageId` instead and waap decides whether to show a carousel. */
  carousel?: { cards: Array<{ imageId: string; description: string; optionIds: string[] }> } | undefined;
  fields?: FlowFormField[] | undefined;
  prompt: string;
  promptForState?: ((state: FlowState) => string) | undefined;
  /** Body prompts may resolve scoped mentions asynchronously. Text steps can also offer selectable replies. */
  promptMessageForState?: ((state: FlowState) => FlowStepPromptMessage | Promise<FlowStepPromptMessage>) | undefined;
  /** Resolve a forced answer before showing this step. Undefined leaves the question interactive. */
  automaticAnswer?: ((state: FlowState) => Promise<{ value: unknown; label: string } | undefined>) | undefined;
  optionsForState?: ((state: FlowState) => FlowOption[]) | undefined;
  mentionedWidsForState?: ((state: FlowState) => string[]) | undefined;
  promptSendOptionsForState?: ((state: FlowState) => SendTextOptions | undefined) | undefined;
  resolveInput?: ((input: FlowStepInputResolutionInput) => FlowStepInputHandlerResult | undefined) | undefined;
  /**
   * Performs service-backed input resolution without making every existing
   * flow reducer asynchronous. FlowEngine awaits this only after handling its
   * built-in cancel/back/context controls.
   */
  resolveInputAsync?: ((
    input: FlowStepInputResolutionInput
  ) => Promise<FlowStepInputHandlerResult | undefined>) | undefined;
  options?: FlowOption[] | undefined;
  /** Keep business option numbers stable when the first choice has a special meaning. */
  backOptionPosition?: 'first' | 'last' | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  maxSelectionsForState?: ((state: FlowState) => number | undefined) | undefined;
  nextStepId?: string | undefined;
  nextStepIdByValue?: Record<string, string> | undefined;
  /** Selects the next step using the state after this answer has been recorded. */
  nextStepIdForState?: ((state: FlowState) => string | undefined) | undefined;
  privateOnly?: boolean | undefined;
  groupOnly?: boolean | undefined;
  navigation?: FlowStepNavigation | undefined;
  resolveKeptInput?: ((input: FlowStepInputResolutionInput & { savedAnswer: FlowSavedAnswer }) => FlowStepInputHandlerResult | undefined) | undefined;
  resolveKeptInputAsync?: ((input: FlowStepInputResolutionInput & { savedAnswer: FlowSavedAnswer }) => Promise<FlowStepInputHandlerResult | undefined>) | undefined;
  /** Legacy symbol skipping. New flows should declare navigation.skip instead. */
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
  /** Core API 0.3.89 renders the current step again when `reprompt` is set. */
  | { status: 'error'; state?: FlowState | undefined; reply: string; reprompt?: true | undefined };

export interface FlowScopeChoice {
  /** Stable opaque identifier used by the owning feature. */
  id: string;
  label: string;
  /** One logical choice may resolve to more than one effective scope. */
  scopeIds: string[];
  /** True for pseudo-scopes such as Chat Archive's Other conversations. */
  includesUnscoped?: boolean | undefined;
}

export interface FlowScopeSelection {
  choiceIds: string[];
  scopeIds: string[];
  includesUnscoped: boolean;
  selectedAll: boolean;
}

export interface FlowScopeDisambiguation {
  stepId: string;
  selection: 'single' | 'multiple';
  choicesForState(state: FlowState): FlowScopeChoice[];
  /** All is legal only for multiple selection and is always exclusive. */
  allOption?: { id: string; label: string } | undefined;
}

export interface FlowDefinition {
  /** Opt in only when all steps can resume on another eligible account after explicit consent.
   * Account linking, proof of possession and other sender-bound flows must stay on the original account. */
  crewContinuation?: { usefulResponseMinutes?: number | undefined } | undefined;
  flowType: string;
  /** Also required for plugin flows that can start outside a command handler. */
  interactionPolicy?: CommandInteractionPolicy | undefined;
  /** Enables core skip/keep commands, reserved shortcuts and shared navigation help. */
  navigationControls?: true | undefined;
  t: TranslateFn;
  initialStepId: string;
  context: FlowContextRequirement;
  timeoutMinutes: number;
  completionReply?: string | false | undefined;
  completionOutput?: FlowOutput | ((state: FlowState) => FlowOutput | undefined) | undefined;
  completionAction?: ((state: FlowState) => FlowCompletionAction | undefined) | undefined;
  steps: Record<string, FlowStep>;
  /** Metadata used by FlowEngine to own scope selection and session binding. */
  scopeDisambiguation?: FlowScopeDisambiguation | undefined;
}

export interface FlowNavigationCheckpoint {
  automatic?: true;
  /** Step whose successful answer created this checkpoint. */
  stepId: string;
  /** Distinguishes an absent value from a previously stored JSON value. */
  priorValuePresent: boolean;
  priorValue?: unknown;
}

export interface FlowState {
  formDraft?: FlowFormDraft | undefined;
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
  menuPage?: number;
  introduction?: FlowOutput | null | undefined;
  confirmationMode?: 'typed' | 'tap' | undefined;
  deliveryKey: string;
  stepId: string;
  status: FlowStepPromptDeliveryStatus;
  /** Immutable text delivered immediately before this step's first prompt. */
  prefaceText?: string | undefined;
  prefaceMentions?: TemplateMessageMentions | undefined;
  resolvedMessage?: ResolvedTemplateMessage | undefined;
  replyChoices?: FlowTextReplyChoice[] | undefined;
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
