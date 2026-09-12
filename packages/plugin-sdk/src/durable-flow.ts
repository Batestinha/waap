import type { PluginFlowEngine, FlowSessionSnapshot, FlowIdentityStartInspection, FlowIdentityStartInput, FlowStartResult, FlowPrivateContinuationStartInput } from './flow-engine';
import type { FlowDefinition } from './flow-types';
import type { FlowPromptLock, FlowPromptPromptInput, FlowPromptPromptResult } from './flow-prompts';
import type { TransportAdapter } from './transport';
import type { AssistantFlowOwner } from './assistant-flow';
import type { AssistantToolContext } from './assistant-tools';
import type { WorkflowPrincipal, WorkflowProgram, WorkflowActionDeclaration, PreparedAction, WorkflowNode, WorkflowActionResult } from './workflows';
import type { WorkflowRunStore, WorkflowRunRecord } from './workflow-store';

export interface WorkflowActionCapabilities {
  list(principal: WorkflowPrincipal): Promise<Array<WorkflowActionDeclaration & { pluginId: string }>>;
  describe(principal: WorkflowPrincipal, actionId: string, version: number, input: Record<string, unknown>): Promise<unknown>;
  prepare(principal: WorkflowPrincipal, node: WorkflowNode): Promise<PreparedAction>;
  prepareProgram(principal: WorkflowPrincipal, program: WorkflowProgram, resultSchema?: Record<string, unknown>): Promise<WorkflowProgram>;
}

export interface FlowStepPromptRecoveryResult {
  discovered: number;
  recovered: number;
  preparationCancelled: number;
  alreadyDelivered: number;
  skipped: number;
  failed: number;
}
export interface FlowStepPromptRecoveryInput {
  flowType?: string | undefined;
  limit?: number | undefined;
  transport?: TransportAdapter | undefined;
}

/** Durable operations are performed by the host and scoped to its runtime binding. */
export interface DurableFlowEngine extends PluginFlowEngine {
  register(definition: FlowDefinition): void;
  ensureInitialPromptDelivered(flowSessionId: string): Promise<boolean>;
  whenTransportReady(): Promise<void>;
  recoverActiveStepPrompts(input?: FlowStepPromptRecoveryInput): Promise<FlowStepPromptRecoveryResult>;
  registerAssistantCommandVerification?(route: string, verify: (owner: AssistantFlowOwner, sessions: { id: string; flowType: string; status: string }[]) => Promise<WorkflowActionResult | undefined>): void;
  registerAssistantCommandPreparation?(route: string, prepare: (input: { body: string; context: AssistantToolContext; answers?: Record<string, string> | undefined }) => Promise<unknown>): void;
  readonly workflowRuntimeBindingId: string;
  readonly workflowActions?: WorkflowActionCapabilities | undefined;
  readonly workflowRuns: WorkflowRunStore;
  readonly workflowExecutor?: { retry(id: string, actorIdentityId: string): Promise<WorkflowRunRecord | undefined> } | undefined;
  enqueueWorkflowRun(runId: string, delayMs?: number): Promise<void>;
  promptChoice(input: FlowPromptPromptInput, transport?: TransportAdapter): Promise<FlowPromptPromptResult>;
  cancelPromptBySubject(input: { purpose: string; subjectId: string; includeLocked?: boolean | undefined }): Promise<number>;
  getLockedPromptLock(flowPromptId: string): Promise<FlowPromptLock | undefined>;
  acknowledgePromptLock(flowPromptId: string): Promise<boolean>;
  getPromptLockDecision(flowPromptId: string): Promise<unknown | undefined>;
  recordPromptLockDecision(flowPromptId: string, decision: unknown): Promise<unknown>;
  inspectIdentityFlowStart(input: { actorIdentityId: string; externalIdempotencyKey?: string | undefined }): Promise<FlowIdentityStartInspection>;
  startFlowForIdentity(input: FlowIdentityStartInput): Promise<FlowStartResult>;
  startPrivateContinuation(input: FlowPrivateContinuationStartInput): Promise<FlowStartResult>;
  getSessionSnapshot(sessionId: string): Promise<FlowSessionSnapshot | undefined>;
}
