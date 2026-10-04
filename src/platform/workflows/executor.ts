import { WorkflowActionCatalog, WorkflowActionUnavailableError } from './actionCatalog';
import { isPluginServiceNotInvokedError } from '../pluginRuntime/pluginServices';
import {
  bindWorkflowInput, nodeDependencies, workflowConditionMatches, workflowProgramSchema,
  type WorkflowActionResult, type WorkflowPrincipal, type WorkflowProgram
} from './contracts';
import { proposalDigest, type WorkflowRunRecord, type WorkflowRunStore } from './store';

export class WorkflowExecutor {
  constructor(readonly store: WorkflowRunStore, readonly catalog: WorkflowActionCatalog) {}

  async prepare(input: { principal: WorkflowPrincipal; sourceKey: string; request: string; program: WorkflowProgram; sourceResult?: unknown }): Promise<WorkflowRunRecord> {
    const record = await this.store.create({
      kind: 'actions', principal: input.principal, sourceKey: input.sourceKey, request: input.request,
      summary: '', nodes: {}, program: workflowProgramSchema.parse(input.program),
      ...(input.sourceResult === undefined ? {} : { sourceResult: input.sourceResult })
    }, 'preparing');
    if (record.status !== 'preparing') return record;
    record.state.program = await this.catalog.prepareProgram(input.principal, record.state.program!);
    record.state.summary = record.state.program.nodes.map((node) => node.prepared!.summary).join('\n\n');
    return this.store.propose(record, new Date(Date.now() + 10 * 60_000));
  }

  async run(id: string): Promise<WorkflowRunRecord | undefined> {
    const record = await this.store.claim(id);
    if (!record) return this.store.get(id);
    try {
      // Duplicate/early queue deliveries must not turn a pending human
      // confirmation into a blocked workflow that can no longer be approved.
      if (record.state.kind === 'actions' && record.status === 'awaiting_approval' && !record.state.approvedDigest) return record;
      if (record.state.kind !== 'actions' || !record.state.program || record.state.approvedDigest !== proposalDigest(record.state)) {
        record.status = 'blocked';
        await this.store.save(record);
        return record;
      }
      const program = workflowProgramSchema.parse(record.state.program);
      let progressed = true;
      const attempted = new Set<string>();
      while (progressed) {
        progressed = false;
        for (const node of program.nodes) {
          const current = await this.store.get(id);
          if (!current || current.status === 'cancelled') return current;
          const state = record.state.nodes[node.id] ?? { status: 'ready' as const, attempts: 0 };
          record.state.nodes[node.id] = state;
          if (['completed', 'skipped', 'blocked', 'failed'].includes(state.status) || attempted.has(node.id)) continue;
          if (!node.conditions.every((condition) => workflowConditionMatches(condition, record.state.sourceResult))) {
            state.status = 'skipped';
            if (!await this.store.save(record)) return this.store.get(id);
            progressed = true;
            continue;
          }
          const dependencies = nodeDependencies(node).map((dependency) => record.state.nodes[dependency]);
          if (dependencies.some((dependency) => dependency?.status === 'skipped')) {
            state.status = 'skipped';
            if (!await this.store.save(record)) return this.store.get(id);
            progressed = true;
            continue;
          }
          if (dependencies.some((dependency) => dependency?.status !== 'completed')) continue;
          attempted.add(node.id);
          const operationId = `${record.id}:${node.id}${state.generation ? `:review:${state.generation}` : ''}`;
          const outputs = Object.fromEntries(Object.entries(record.state.nodes).flatMap(([nodeId, snapshot]) =>
            snapshot.result?.status === 'completed' ? [[nodeId, snapshot.result.output]] : []));
          let result: WorkflowActionResult;
          try {
            if (state.status === 'running' || state.status === 'pending') {
              result = await this.catalog.inspect(record.state.principal, node, operationId);
            } else {
              const input = bindWorkflowInput(node, record.state.sourceResult, outputs);
              state.status = 'running';
              state.attempts += 1;
              record.status = 'running';
              if (!await this.store.save(record)) return this.store.get(id);
              result = await this.catalog.execute(record.state.principal, node, input, operationId,
                Object.fromEntries(nodeDependencies(node).map((dependency) => [dependency, outputs[dependency]])));
            }
          } catch (error) {
            // Invocation may have reached the provider. Persist uncertainty and inspect
            // its durable operation receipt on the next pass instead of repeating it.
            const reason = error instanceof Error ? error.message : String(error);
            result = error instanceof WorkflowActionUnavailableError || isPluginServiceNotInvokedError(error)
              ? { status: 'blocked', reason, retryable: false }
              : { status: 'pending', operationId, summary: reason };
          }
          state.result = result;
          state.status = result.status;
          if (!await this.store.save(record)) return this.store.get(id);
          progressed = result.status === 'completed' || progressed;
        }
      }
      const states = program.nodes.map((node) => record.state.nodes[node.id]);
      for (const state of states) {
        if (state?.result?.status === 'failed' && state.result.retryable && state.attempts < 3) state.status = 'ready';
      }
      record.status = states.every((state) => state?.status === 'completed' || state?.status === 'skipped') ? 'completed'
        : states.some((state) => state?.status === 'pending' || state?.status === 'running'
          || (state?.status === 'ready' && state.result?.status === 'failed' && state.result.retryable)) ? 'pending'
        : states.some((state) => state?.status === 'blocked') ? 'blocked' : 'failed';
      await this.store.save(record);
      return record;
    } finally {
      await this.store.release(record);
    }
  }

  async retry(id: string, actorIdentityId: string): Promise<WorkflowRunRecord | undefined> {
    const record = await this.store.get(id);
    if (!record || record.state.principal.actorIdentityId !== actorIdentityId || record.status === 'cancelled' || record.leaseToken) return undefined;
    let changed = false;
    for (const state of Object.values(record.state.nodes)) {
      if ((state.result?.status === 'failed' || state.result?.status === 'blocked') && state.result.retryable) {
        state.status = 'ready';
        changed = true;
      }
    }
    if (!changed) return record;
    record.status = 'ready';
    if (!await this.store.save(record)) return undefined;
    return this.run(id);
  }
}
