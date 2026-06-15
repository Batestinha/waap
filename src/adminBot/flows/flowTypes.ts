import type { NormalizedMessage } from '../../platform/transport/transportTypes';

export type FlowContextRequirement = 'private' | 'group' | 'either';

export type FlowStepKind =
  | 'menu'
  | 'poll_menu'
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
  options?: FlowOption[] | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  nextStepId?: string | undefined;
  privateOnly?: boolean | undefined;
  groupOnly?: boolean | undefined;
}

export interface FlowDefinition {
  flowType: string;
  initialStepId: string;
  context: FlowContextRequirement;
  timeoutMinutes: number;
  steps: Record<string, FlowStep>;
}

export interface FlowState {
  currentStepId: string;
  history: string[];
  data: Record<string, unknown>;
}

export type FlowInputResolution =
  | { status: 'continue'; state: FlowState; reply: string; nextStep: FlowStep }
  | { status: 'complete'; state: FlowState; reply: string }
  | { status: 'cancelled'; state: FlowState; reply: string }
  | { status: 'error'; state: FlowState; reply: string };

export interface FlowRuntimeInput {
  message: NormalizedMessage;
  input: string;
}
