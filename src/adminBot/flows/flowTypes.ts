import type { NormalizedMessage } from '../../platform/transport/transportTypes';
import type { FlowPromptPresentation } from './flowPromptManager';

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
  options?: FlowOption[] | undefined;
  minSelections?: number | undefined;
  maxSelections?: number | undefined;
  presentation?: FlowPromptPresentation | undefined;
  nextStepId?: string | undefined;
  nextStepIdByValue?: Record<string, string> | undefined;
  privateOnly?: boolean | undefined;
  groupOnly?: boolean | undefined;
}

export interface FlowDefinition {
  flowType: string;
  initialStepId: string;
  context: FlowContextRequirement;
  timeoutMinutes: number;
  completionReply?: string | undefined;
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
