import type { WorkflowPrincipal, WorkflowProgram, WorkflowActionResult } from './workflows';
export type WorkflowRunStatus = 'preparing' | 'awaiting_approval' | 'awaiting_input' | 'ready' | 'running' | 'pending' | 'completed' | 'blocked' | 'failed' | 'cancelled';
export interface WorkflowNodeState {
  status: 'ready' | 'running' | 'pending' | 'completed' | 'blocked' | 'failed' | 'skipped';
  attempts: number;
  generation?: number | undefined;
  result?: WorkflowActionResult | undefined;
}
export interface WorkflowRunState {
  kind: 'assistant' | 'actions';
  principal: WorkflowPrincipal;
  sourceKey: string;
  request: string;
  summary: string;
  program?: WorkflowProgram | undefined;
  sourceResult?: unknown;
  proposalDigest?: string | undefined;
  proposalVersion?: number | undefined;
  approvalExpiresAt?: string | undefined;
  approvedDigest?: string | undefined;
  nodes: Record<string, WorkflowNodeState>;
  continuation?: Record<string, unknown> | undefined;
}
export interface WorkflowRunRecord {
  id: string;
  revision: number;
  status: WorkflowRunStatus;
  state: WorkflowRunState;
  leaseToken?: string | undefined;
}
export interface WorkflowRunStore {
  create(state: WorkflowRunState, status: WorkflowRunStatus): Promise<WorkflowRunRecord>;
  get(id: string): Promise<WorkflowRunRecord | undefined>;
  save(record: WorkflowRunRecord): Promise<boolean>;
  claim(id: string): Promise<WorkflowRunRecord | undefined>;
  release(record: WorkflowRunRecord): Promise<void>;
  propose(record: WorkflowRunRecord, expiresAt: Date): Promise<WorkflowRunRecord>;
  approve(id: string, actorIdentityId: string, digest: string, decision: 'confirm' | 'cancel' | 'policy', sourceMessageId?: string): Promise<boolean>;
  cancel(id: string, actorIdentityId: string): Promise<boolean>;
  list(principal?: Pick<WorkflowPrincipal, 'actorIdentityId' | 'chatId'>): Promise<WorkflowRunRecord[]>;
}
