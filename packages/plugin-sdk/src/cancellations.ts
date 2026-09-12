import type { NormalizedMessage } from './transport';
import type { MessageActor } from './message-actor';
import type { FlowSessionSnapshot } from './flow-engine';

export interface PluginCancellationRequest {
  message: NormalizedMessage;
  actor: MessageActor;
  actorIdentityId: string;
  actorWid: string;
  scopeIds: string[];
  cancelledFlows: FlowSessionSnapshot[];
}

export interface PluginCancellationResult {
  workflowId: string;
  cancelled: boolean;
  text?: string | undefined;
  reason?: string | undefined;
}

export interface PluginCancellationRegistration {
  workflowId: string;
  cancel(input: PluginCancellationRequest): Promise<PluginCancellationResult | undefined> | PluginCancellationResult | undefined;
}

