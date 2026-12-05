export type FlowPromptPresentationMode = 'poll' | 'text' | 'text_then_poll' | 'buttons' | 'list' | 'inline-form' | 'carousel';

export type FlowPromptPresentationReason =
  | 'qualified_native'
  | 'native_unqualified'
  | 'native_content_limits'
  | 'carousel_unavailable'
  | 'private_preferred'
  | 'group_chat'
  | 'requested_text'
  | 'multiple_requires_submission'
  | 'not_enough_poll_options'
  | 'title_too_long'
  | 'options_too_long';

export interface FlowPromptPresentationDecision {
  recipientWid: string;
  mode: FlowPromptPresentationMode;
  reason: FlowPromptPresentationReason;
}

export function resolveFlowPromptPresentation(input: {
  recipientWid: string;
  optionCount: number;
  titleFits: boolean;
  optionsFit: boolean;
  requiresSubmission: boolean;
}): FlowPromptPresentationDecision {
  if (input.requiresSubmission) {
    return {
      recipientWid: input.recipientWid,
      mode: 'text',
      reason: 'multiple_requires_submission'
    };
  }
  if (input.recipientWid.endsWith('@g.us')) {
    return {
      recipientWid: input.recipientWid,
      mode: 'text',
      reason: 'group_chat'
    };
  }
  if (input.optionCount < 2) {
    return {
      recipientWid: input.recipientWid,
      mode: 'text',
      reason: 'not_enough_poll_options'
    };
  }
  if (!input.optionsFit) {
    return {
      recipientWid: input.recipientWid,
      mode: 'text',
      reason: 'options_too_long'
    };
  }
  if (!input.titleFits) {
    return {
      recipientWid: input.recipientWid,
      mode: 'text_then_poll',
      reason: 'title_too_long'
    };
  }
  return {
    recipientWid: input.recipientWid,
    mode: 'poll',
    reason: 'private_preferred'
  };
}
