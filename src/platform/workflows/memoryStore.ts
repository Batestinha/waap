import { randomUUID } from 'node:crypto';
import { hasFrozenPolicyAuthorization, proposalDigest, type WorkflowRunRecord, type WorkflowRunState, type WorkflowRunStatus, type WorkflowRunStore } from './store';
import { workflowDigest, type WorkflowPrincipal } from './contracts';

/** Test/local harness implementation with the same revision and approval fences. */
export class MemoryWorkflowRunStore implements WorkflowRunStore {
  private readonly runs = new Map<string, WorkflowRunRecord>();
  async create(state: WorkflowRunState, status: WorkflowRunStatus): Promise<WorkflowRunRecord> {
    const id = `workflow-${workflowDigest([state.principal.runtimeBindingId, state.principal.source, state.sourceKey])}`;
    if (!this.runs.has(id)) this.runs.set(id, structuredClone({ id, revision: 0, status, state }));
    return (await this.get(id))!;
  }
  async get(id: string): Promise<WorkflowRunRecord | undefined> { return structuredClone(this.runs.get(id)); }
  async save(record: WorkflowRunRecord): Promise<boolean> {
    const current = this.runs.get(record.id);
    if (!current || current.revision !== record.revision || current.status === 'cancelled' || current.leaseToken !== record.leaseToken) return false;
    record.revision += 1;
    this.runs.set(record.id, structuredClone(record));
    return true;
  }
  async claim(id: string): Promise<WorkflowRunRecord | undefined> {
    const record = this.runs.get(id);
    if (!record || record.leaseToken || !['preparing', 'awaiting_approval', 'awaiting_input', 'ready', 'running', 'pending'].includes(record.status)) return undefined;
    record.leaseToken = randomUUID();
    record.revision += 1;
    return this.get(id);
  }
  async release(record: WorkflowRunRecord): Promise<void> {
    const current = this.runs.get(record.id);
    if (current && current.leaseToken === record.leaseToken) delete current.leaseToken;
    delete record.leaseToken;
  }
  async propose(record: WorkflowRunRecord, expiresAt: Date): Promise<WorkflowRunRecord> {
    const next = structuredClone(record);
    next.state.proposalVersion = (next.state.proposalVersion ?? 0) + 1;
    next.state.proposalDigest = proposalDigest(next.state);
    next.state.approvalExpiresAt = expiresAt.toISOString();
    delete next.state.approvedDigest;
    next.status = 'awaiting_approval';
    if (!await this.save(next)) throw new Error('Workflow changed while preparing its proposal');
    return next;
  }
  async approve(id: string, actorIdentityId: string, digest: string, decision: 'confirm' | 'cancel' | 'policy', sourceMessageId?: string): Promise<boolean> {
    const record = this.runs.get(id);
    if (record && decision === 'policy' && !hasFrozenPolicyAuthorization(record.state, sourceMessageId)) return false;
    if (!record || record.status !== 'awaiting_approval' || record.state.principal.actorIdentityId !== actorIdentityId
      || record.state.proposalDigest !== digest || proposalDigest(record.state) !== digest
      || !record.state.approvalExpiresAt || Date.parse(record.state.approvalExpiresAt) <= Date.now()) return false;
    record.status = decision !== 'cancel' ? 'ready' : 'cancelled';
    if (decision !== 'cancel') record.state.approvedDigest = digest;
    record.revision += 1;
    return true;
  }
  async cancel(id: string, actorIdentityId: string): Promise<boolean> {
    const record = this.runs.get(id);
    if (!record || record.state.principal.actorIdentityId !== actorIdentityId || ['completed', 'cancelled'].includes(record.status)) return false;
    record.status = 'cancelled';
    record.revision += 1;
    return true;
  }
  async list(principal?: Pick<WorkflowPrincipal, 'actorIdentityId' | 'chatId'>): Promise<WorkflowRunRecord[]> {
    return structuredClone([...this.runs.values()].filter((record) => !['completed', 'cancelled'].includes(record.status)
      && (!principal || (principal.actorIdentityId === record.state.principal.actorIdentityId && principal.chatId === record.state.principal.chatId))));
  }
}
