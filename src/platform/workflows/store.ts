import { randomUUID } from 'node:crypto';
import type { PrismaClient, Prisma } from '@prisma/client';
import type { WorkflowPrincipal, WorkflowProgram, WorkflowActionResult } from './contracts';
import { canonicalJson, workflowDigest } from './contracts';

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

const LEASE_MS = 5 * 60_000;
export class PrismaWorkflowRunStore implements WorkflowRunStore {
  constructor(private readonly db: PrismaClient, private readonly runtimeBindingId: string) {}

  async create(state: WorkflowRunState, status: WorkflowRunStatus): Promise<WorkflowRunRecord> {
    this.assertRuntime(state);
    const id = `workflow-${workflowDigest([this.runtimeBindingId, state.principal.source, state.sourceKey])}`;
    // Empty-update upserts may be emulated as SELECT + INSERT by Prisma. A
    // concurrent handoff must use PostgreSQL's atomic insert-if-absent instead.
    await this.db.workflowRun.createMany({
      skipDuplicates: true, data: {
        id, runtimeBindingId: this.runtimeBindingId, scopeId: state.principal.scopeId,
        actorIdentityId: state.principal.actorIdentityId, chatId: state.principal.chatId,
        source: state.principal.source, sourceKey: state.sourceKey, status, stateJson: json(state)
      }
    });
    const row = await this.db.workflowRun.findUniqueOrThrow({ where: { id } });
    const record = fromRow(row);
    if (canonicalJson(record.state.principal) !== canonicalJson(state.principal)) throw new Error('Workflow source key is bound to another principal');
    return record;
  }

  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    const row = await this.db.workflowRun.findFirst({ where: { id, runtimeBindingId: this.runtimeBindingId } });
    return row ? fromRow(row) : undefined;
  }

  async save(record: WorkflowRunRecord): Promise<boolean> {
    this.assertRuntime(record.state);
    return this.db.$transaction(async (tx) => {
      const saved = await tx.workflowRun.updateMany({
        where: {
          id: record.id, runtimeBindingId: this.runtimeBindingId, revision: record.revision,
          ...(record.leaseToken ? { leaseToken: record.leaseToken, leaseExpiresAt: { gt: new Date() } } : { leaseToken: null }),
          status: { not: 'cancelled' }
        },
        data: { status: record.status, stateJson: json(record.state), revision: { increment: 1 },
          ...(record.leaseToken ? { leaseExpiresAt: new Date(Date.now() + LEASE_MS) } : {}) }
      });
      if (saved.count !== 1) return false;
      for (const [nodeId, state] of Object.entries(record.state.nodes)) {
        await tx.workflowNodeExecution.upsert({
          where: { runId_nodeId: { runId: record.id, nodeId } },
          create: { id: `${record.id}:${nodeId}`, runId: record.id, nodeId, status: state.status, stateJson: json(state) },
          update: { status: state.status, stateJson: json(state) }
        });
      }
      record.revision += 1;
      return true;
    });
  }

  async claim(id: string): Promise<WorkflowRunRecord | undefined> {
    const token = randomUUID();
    const claimed = await this.db.workflowRun.updateMany({
      where: { id, runtimeBindingId: this.runtimeBindingId, status: { in: ['preparing', 'awaiting_input', 'ready', 'running', 'pending'] },
        OR: [{ leaseToken: null }, { leaseExpiresAt: { lt: new Date() } }] },
      data: { leaseToken: token, leaseExpiresAt: new Date(Date.now() + LEASE_MS), revision: { increment: 1 } }
    });
    return claimed.count === 1 ? this.get(id) : undefined;
  }

  async release(record: WorkflowRunRecord): Promise<void> {
    if (!record.leaseToken) return;
    await this.db.workflowRun.updateMany({
      where: { id: record.id, runtimeBindingId: this.runtimeBindingId, leaseToken: record.leaseToken },
      data: { leaseToken: null, leaseExpiresAt: null }
    });
    delete record.leaseToken;
  }

  async propose(record: WorkflowRunRecord, expiresAt: Date): Promise<WorkflowRunRecord> {
    const state: WorkflowRunState = { ...record.state, proposalVersion: (record.state.proposalVersion ?? 0) + 1, approvalExpiresAt: expiresAt.toISOString() };
    const digest = proposalDigest(state);
    state.proposalDigest = digest;
    delete state.approvedDigest;
    const next = { ...record, state, status: 'awaiting_approval' as const };
    await this.db.$transaction(async (tx) => {
      const saved = await tx.workflowRun.updateMany({
        where: { id: record.id, runtimeBindingId: this.runtimeBindingId, revision: record.revision, status: { not: 'cancelled' } },
        data: { stateJson: json(state), status: next.status, revision: { increment: 1 } }
      });
      if (saved.count !== 1) throw new Error('Workflow changed while preparing its proposal');
      await tx.workflowProposal.create({ data: {
        id: `${record.id}:${record.revision + 1}`, runId: record.id, revision: record.revision + 1,
        digest, proposalJson: json(state), expiresAt
      } });
    });
    next.revision += 1;
    return next;
  }

  async approve(id: string, actorIdentityId: string, digest: string, decision: 'confirm' | 'cancel' | 'policy', sourceMessageId?: string): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const row = await tx.workflowRun.findFirst({ where: { id, runtimeBindingId: this.runtimeBindingId, actorIdentityId, status: 'awaiting_approval' } });
      if (!row) return false;
      const state = row.stateJson as unknown as WorkflowRunState;
      if (decision === 'policy' && !hasFrozenPolicyAuthorization(state, sourceMessageId)) return false;
      if (state.proposalDigest !== digest || !state.approvalExpiresAt || Date.parse(state.approvalExpiresAt) <= Date.now()
        || proposalDigest(state) !== digest) return false;
      const saved = await tx.workflowRun.updateMany({
        where: { id, revision: row.revision, status: 'awaiting_approval' },
        data: { status: decision !== 'cancel' ? 'ready' : 'cancelled', revision: { increment: 1 },
          stateJson: json({ ...state, ...(decision !== 'cancel' ? { approvedDigest: digest } : {}) }) }
      });
      if (saved.count !== 1) return false;
      await tx.workflowApproval.create({ data: {
        id: `${id}:${digest}`, runId: id, proposalDigest: digest, actorIdentityId, decision,
        ...(sourceMessageId ? { sourceMessageId } : {})
      } });
      return true;
    });
  }

  async cancel(id: string, actorIdentityId: string): Promise<boolean> {
    const result = await this.db.workflowRun.updateMany({
      where: { id, runtimeBindingId: this.runtimeBindingId, actorIdentityId, status: { notIn: ['completed', 'cancelled'] } },
      data: { status: 'cancelled', revision: { increment: 1 } }
    });
    return result.count === 1;
  }

  async list(principal?: Pick<WorkflowPrincipal, 'actorIdentityId' | 'chatId'>): Promise<WorkflowRunRecord[]> {
    return (await this.db.workflowRun.findMany({ where: {
      runtimeBindingId: this.runtimeBindingId, ...(principal ?? {}), status: { notIn: ['completed', 'cancelled'] }
    }, orderBy: { createdAt: 'asc' }, take: 100 })).map(fromRow);
  }

  private assertRuntime(state: WorkflowRunState): void {
    if (state.principal.runtimeBindingId !== this.runtimeBindingId) throw new Error('Workflow belongs to another runtime');
  }
}

export function proposalDigest(state: WorkflowRunState): string {
  return workflowDigest({ principal: state.principal, request: state.request, summary: state.summary,
    proposalVersion: state.proposalVersion ?? 0,
    program: state.program ?? null, sourceResult: state.sourceResult ?? null,
    specification: state.continuation?.specification ?? null, preparedActions: state.continuation?.preparedActions ?? null,
    frozenPolicy: state.continuation?.frozenPolicy ?? null });
}
export function hasFrozenPolicyAuthorization(state: WorkflowRunState, sourceId?: string): boolean {
  const grant = state.continuation?.frozenPolicy as Record<string, unknown> | undefined;
  return state.kind === 'actions' && state.principal.source === 'poll_outcome' && Boolean(state.sourceResult)
    && grant?.policy === 'automatic' && grant.requesterIdentityId === state.principal.actorIdentityId
    && grant.approvalSourceId === sourceId && grant.programDigest === workflowDigest(state.program);
}
function json(value: unknown): Prisma.InputJsonValue { return JSON.parse(canonicalJson(value)) as Prisma.InputJsonValue; }
function fromRow(row: { id: string; revision: number; status: string; stateJson: unknown; leaseToken: string | null }): WorkflowRunRecord {
  return { id: row.id, revision: row.revision, status: row.status as WorkflowRunStatus,
    state: row.stateJson as WorkflowRunState, ...(row.leaseToken ? { leaseToken: row.leaseToken } : {}) };
}
