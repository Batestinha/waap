export type FlowPromptPresentationMode = 'poll' | 'text' | 'text_then_poll';

export type FlowPromptPresentationReason =
  | 'private_preferred'
  | 'group_chat'
  | 'title_too_long'
  | 'options_too_long';

export interface FlowPromptPresentationDecision {
  recipientWid: string;
  mode: FlowPromptPresentationMode;
  reason: FlowPromptPresentationReason;
}

export function resolveFlowPromptPresentation(input: {
  recipientWid: string;
  titleFits: boolean;
  optionsFit: boolean;
}): FlowPromptPresentationDecision {
  if (input.recipientWid.endsWith('@g.us')) {
    return {
      recipientWid: input.recipientWid,
      mode: 'text',
      reason: 'group_chat'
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
