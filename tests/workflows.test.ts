import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { WorkflowActionCatalog } from '../src/platform/workflows/actionCatalog';
import { WorkflowExecutor } from '../src/platform/workflows/executor';
import { MemoryWorkflowRunStore } from '../src/platform/workflows/memoryStore';
import { workflowActionDeclarationSchema, workflowProgramSchema, type WorkflowActionResult, type WorkflowPrincipal } from '../src/platform/workflows/contracts';
import { validatePluginManifest, type PluginManifest } from '../src/platform/pluginRuntime/manifest';
import type { PluginServiceCallInput } from '../src/platform/pluginRuntime/pluginServices';

const principal: WorkflowPrincipal = {
  runtimeBindingId: 'runtime-1', scopeId: 'scope-1', actorIdentityId: 'requester', chatId: 'chat', source: 'poll_outcome'
};
const action = workflowActionDeclarationSchema.parse({
  actionId: 'fixture.equipment.record', version: 1,
  titleKey: 'fixture.equipment.action', descriptionKey: 'fixture.equipment.description',
  sources: ['assistant', 'poll_outcome'], serviceId: 'fixture.equipment.v1',
  methods: { describe: 'describe', prepare: 'prepare', execute: 'execute', inspect: 'inspect' },
  inputSchema: { type: 'object', properties: { target: { type: 'string' }, quantity: { type: 'number' } } },
  outputSchema: { type: 'object', properties: { quantity: { type: 'number' } } }
});
const manifest: PluginManifest = {
  pluginId: 'fixture.equipment', kind: 'managed_group', version: '1.0.0', coreApiRange: '>=0.2.0',
  messageNamespace: 'fixture.equipment', descriptionKey: 'fixture.equipment.description',
  defaultMessages: { 'fixture.equipment.action': 'Record equipment', 'fixture.equipment.description': 'Equipment fixture' },
  commands: [], requiredPermissions: [], requiredBotCapabilities: [], dangerousActions: [], backgroundJobs: [],
  configSchema: z.object({}), cancellation: { workflows: [] }, workflowActions: [action],
  services: [{ serviceId: action.serviceId, methods: Object.values(action.methods).map((name) => ({ name, access: name === 'execute' ? 'mutation' : 'read' })) }]
};

function harness(outcomes: Record<string, WorkflowActionResult> = {}) {
  const store = new MemoryWorkflowRunStore();
  const executed: string[] = [];
  const receipts = new Map<string, WorkflowActionResult>();
  const enabled = vi.fn(async () => true);
  const authorize = vi.fn(async () => undefined);
  const calls: PluginServiceCallInput[] = [];
  const catalog = new WorkflowActionCatalog({
    manifests: () => [manifest, {
      ...manifest, pluginId: 'fixture.caller', workflowActions: [], services: [],
      hostContracts: [{ contract: 'host.workflow-caller.poll-outcome.v1' }]
    }], enabled, authorize,
    services: { forPlugin: () => ({ async call<Output>(call: PluginServiceCallInput): Promise<Output> {
      calls.push(call);
      const envelope = call.input as { input: Record<string, unknown>; operationId: string; predecessors: Record<string, unknown> };
      if (call.method === 'prepare') return {
        input: envelope.input, guard: { revision: 'v1' }, summary: `Record ${envelope.input.target}`,
        effects: [{ resource: String(envelope.input.target), fields: ['quantity'], description: 'Record equipment quantity' }]
      } as Output;
      if (call.method === 'inspect') return (receipts.get(envelope.operationId) ?? { status: 'failed', reason: 'not started', retryable: true }) as Output;
      const target = String(envelope.input.target);
      executed.push(target);
      const result = outcomes[target] ?? { status: 'completed', output: { quantity: envelope.input.quantity ?? 1 }, summary: 'Recorded' };
      receipts.set(envelope.operationId, result);
      return result as Output;
    } }) }
  });
  const executor = new WorkflowExecutor(store, catalog);
  async function prepare(nodes: unknown[]) {
    return executor.prepare({ principal, sourceKey: 'poll-result-1', request: 'Record equipment after voting',
      program: workflowProgramSchema.parse({ version: 1, nodes }), sourceResult: { purpose: 'count', outcome: { total: 7 } } });
  }
  return { store, catalog, executor, prepare, executed, enabled, authorize, calls };
}
const node = (id: string, target: string, extra = {}) => ({ id, actionId: action.actionId, version: 1, input: { target }, ...extra });

describe('confirmed plugin workflows', () => {
  it('accepts an independent declared provider without event or poll implementation knowledge', () => {
    expect(() => validatePluginManifest(manifest)).not.toThrow();
    expect(() => validatePluginManifest({ ...manifest, workflowActions: [{ ...action, actionId: 'other.plugin.action' }] })).toThrow();
    expect(() => validatePluginManifest({ ...manifest, services: [] })).toThrow();
  });

  it('does not execute before requester approval and rejects another actor and stale digest', async () => {
    const h = harness();
    const run = await h.prepare([node('a', 'pads')]);
    await h.executor.run(run.id);
    expect(h.executed).toEqual([]);
    expect(await h.store.approve(run.id, 'someone-else', run.state.proposalDigest!, 'confirm')).toBe(false);
    expect(await h.store.approve(run.id, principal.actorIdentityId, 'old', 'confirm')).toBe(false);
    expect(await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm')).toBe(true);
    expect((await h.executor.run(run.id))?.status).toBe('completed');
    await h.executor.run(run.id);
    expect(h.executed).toEqual(['pads']);
    expect(h.calls.find((call) => call.method === 'execute')).toMatchObject({ actorIdentityId: 'requester', scopeId: 'scope-1' });
  });

  it('pauses failed dependants while completing independent branches', async () => {
    const h = harness({ broken: { status: 'failed', reason: 'permanent', retryable: false } });
    const run = await h.prepare([node('first', 'broken'), node('dependent', 'later', { dependsOn: ['first'] }), node('independent', 'free')]);
    await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm');
    const result = await h.executor.run(run.id);
    expect(h.executed).toEqual(['broken', 'free']);
    expect(result?.state.nodes.independent?.status).toBe('completed');
    expect(result?.state.nodes.dependent?.status).toBe('ready');
  });

  it('binds finalized totals and predecessor outputs with automatic dependencies', async () => {
    const h = harness();
    const run = await h.prepare([
      node('second', 'ropes', { bindings: [{ inputPath: ['quantity'], source: { kind: 'node', nodeId: 'first', path: ['quantity'] } }] }),
      node('first', 'pads', { bindings: [{ inputPath: ['quantity'], source: { kind: 'result', path: ['outcome', 'total'] } }] })
    ]);
    await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm');
    const result = await h.executor.run(run.id);
    expect(h.executed).toEqual(['pads', 'ropes']);
    expect(result?.state.nodes.second?.result).toMatchObject({ output: { quantity: 7 } });
  });

  it('skips a nonmatching branch and its dependants', async () => {
    const h = harness();
    const run = await h.prepare([node('a', 'pads', { conditions: [{ path: ['outcome', 'total'], operator: 'lt', value: 5 }] }), node('b', 'ropes', { dependsOn: ['a'] })]);
    await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm');
    expect((await h.executor.run(run.id))?.status).toBe('completed');
    expect(h.executed).toEqual([]);
  });

  it('rechecks plugin availability after approval', async () => {
    const h = harness();
    const run = await h.prepare([node('a', 'pads')]);
    await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm');
    h.enabled.mockResolvedValue(false);
    expect((await h.executor.run(run.id))?.status).toBe('blocked');
    expect(h.executed).toEqual([]);
  });

  it('retains completed work when retrying a transient failure', async () => {
    const outcomes: Record<string, WorkflowActionResult> = { ropes: { status: 'failed', reason: 'busy', retryable: true } };
    const h = harness(outcomes);
    const run = await h.prepare([node('a', 'pads'), node('b', 'ropes')]);
    await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm');
    expect((await h.executor.run(run.id))?.status).toBe('pending');
    delete outcomes.ropes;
    expect((await h.executor.run(run.id))?.status).toBe('completed');
    expect(h.executed).toEqual(['pads', 'ropes', 'ropes']);
  });

  it('inspects pending actions instead of applying them twice', async () => {
    const h = harness({ pads: { status: 'pending', operationId: 'provider-job', summary: 'Queued' } });
    const run = await h.prepare([node('a', 'pads')]);
    await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm');
    await h.executor.run(run.id);
    await h.executor.run(run.id);
    expect(h.executed).toEqual(['pads']);
    expect(h.calls.some((call) => call.method === 'inspect')).toBe(true);
  });

  it('requires ordering for overlapping effects', async () => {
    await expect(harness().prepare([node('a', 'pads'), node('b', 'pads')])).rejects.toThrow('explicit dependency');
  });

  it('rejects cycles, unknown prerequisites, and unsafe binding paths', () => {
    for (const nodes of [
      [node('a', 'pads', { dependsOn: ['b'] }), node('b', 'ropes', { dependsOn: ['a'] })],
      [node('a', 'pads', { dependsOn: ['missing'] })],
      [node('a', 'pads', { bindings: [{ inputPath: ['__proto__', 'polluted'], source: { kind: 'result', path: [] } }] })]
    ]) expect(workflowProgramSchema.safeParse({ version: 1, nodes }).success).toBe(false);
  });

  it('invalidates modified and expired proposals and respects cancellation', async () => {
    const h = harness();
    const run = await h.prepare([node('a', 'pads')]);
    run.state.summary = 'A different action';
    await h.store.save(run);
    expect(await h.store.approve(run.id, principal.actorIdentityId, run.state.proposalDigest!, 'confirm')).toBe(false);
    const revised = await h.store.propose(run, new Date(Date.now() - 1));
    expect(await h.store.approve(run.id, principal.actorIdentityId, revised.state.proposalDigest!, 'confirm')).toBe(false);
    expect(await h.store.cancel(run.id, principal.actorIdentityId)).toBe(true);
    await h.executor.run(run.id);
    expect(h.executed).toEqual([]);
  });
});
