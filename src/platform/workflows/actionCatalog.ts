import { nativeOperationEnabled } from '../whatsappControls/nativeCapabilityCatalog';
import type { PluginManifest } from '../pluginRuntime/manifest';
import { assertWorkflowBindings } from './schemaValidation';
import { LEGACY_PROVIDERS, hostContractProvider, workflowCallerContract } from '../pluginRuntime/hostContracts';
import type { PluginServiceRegistryProvider } from '../pluginRuntime/pluginServices';
import {
  preparedActionSchema, workflowActionDeclarationSchema, workflowActionResultSchema,
  type PreparedAction, type WorkflowActionDeclaration, type WorkflowActionResult,
  type WorkflowNode, type WorkflowPrincipal, type WorkflowProgram, nodeDependencies
} from './contracts';

export interface WorkflowActionCatalogDeps {
  native?: import('./nativeActions').NativeWorkflowActions | undefined;
  manifests(): PluginManifest[];
  enabled(pluginId: string, scopeId: string): Promise<boolean>;
  assistantIntegrationEnabled?(pluginId: string, scopeId: string): Promise<boolean>;
  services: PluginServiceRegistryProvider;
  authorize(principal: WorkflowPrincipal, pluginId: string, permissions: string[], capabilities: string[]): Promise<void>;
}

export interface AvailableWorkflowAction extends WorkflowActionDeclaration { pluginId: string }
export class WorkflowActionUnavailableError extends Error {}

export class WorkflowActionCatalog {
  constructor(private readonly deps: WorkflowActionCatalogDeps) {}

  isOwnerEnabled(owner: string, scopeId: string) { return this.deps.enabled(owner, scopeId); }

  async list(principal: WorkflowPrincipal): Promise<AvailableWorkflowAction[]> {
    const available: AvailableWorkflowAction[] = [];
    for (const manifest of this.deps.manifests()) {
      if (principal.source === 'flow_completion' && principal.ownerPluginId !== manifest.pluginId) continue;
      if (!await this.deps.enabled(manifest.pluginId, principal.scopeId)) continue;
      if (principal.source === 'assistant' && this.deps.assistantIntegrationEnabled
          && !await this.deps.assistantIntegrationEnabled(manifest.pluginId, principal.scopeId)) continue;
      for (const declaration of manifest.workflowActions ?? []) {
        const action = workflowActionDeclarationSchema.parse(declaration);
        if (!action.sources.includes(principal.source)) continue;
        if (action.nativeOperation && (!action.requiredPermissions.length ||
          !nativeOperationEnabled(principal.runtimeBindingId, 'flow', action.nativeOperation))) continue;
        try {
          await this.deps.authorize(principal, manifest.pluginId, action.requiredPermissions, action.requiredBotCapabilities);
          available.push({ ...action, pluginId: manifest.pluginId });
        } catch { /* Unauthorized actions are absent from discovery. */ }
      }
    }
    return available;
  }

  async describe(principal: WorkflowPrincipal, actionId: string, version: number, input: Record<string, unknown>): Promise<unknown> {
    return this.call(principal, actionId, version, 'describe', { input });
  }

  async prepare(principal: WorkflowPrincipal, node: WorkflowNode): Promise<PreparedAction> {
    return preparedActionSchema.parse(await this.call(principal, node.actionId, node.version, 'prepare', {
      input: node.input, bindings: node.bindings
    }));
  }

  async prepareProgram(principal: WorkflowPrincipal, program: WorkflowProgram, resultSchema?: Record<string, unknown>): Promise<WorkflowProgram> {
    assertWorkflowBindings(program, new Map((await this.list(principal)).map((action) => [`${action.actionId}@${action.version}`, action])), resultSchema);
    const nodes: WorkflowNode[] = [];
    for (const node of program.nodes) nodes.push({ ...node, prepared: await this.prepare(principal, node) });
    const prepared = { ...program, nodes };
    assertEffectOrdering(prepared);
    return prepared;
  }

  async execute(principal: WorkflowPrincipal, node: WorkflowNode, input: Record<string, unknown>, operationId: string, predecessors: Record<string, unknown>): Promise<WorkflowActionResult> {
    if (!node.prepared) throw new Error('Workflow action has no approved preparation');
    return workflowActionResultSchema.parse(await this.call(principal, node.actionId, node.version, 'execute', {
      input, guard: node.prepared.guard, operationId, predecessors
    }));
  }

  async inspect(principal: WorkflowPrincipal, node: WorkflowNode, operationId: string): Promise<WorkflowActionResult> {
    return workflowActionResultSchema.parse(await this.call(principal, node.actionId, node.version, 'inspect', { operationId }));
  }

  private async call(principal: WorkflowPrincipal, actionId: string, version: number, method: keyof WorkflowActionDeclaration['methods'], input: unknown): Promise<unknown> {
    const action = (await this.list(principal)).find((candidate) => candidate.actionId === actionId && candidate.version === version);
    if (!action) throw new WorkflowActionUnavailableError(`Workflow action is unavailable or unauthorized: ${actionId}@${version}`);
    if (action.nativeOperation) {
      if (!this.deps.native || principal.source !== 'flow_completion') throw new WorkflowActionUnavailableError('Native workflow operations are unavailable.');
      let request = input;
      if (action.nativeEventSource && action.nativeOperation === 'event.create' && method !== 'inspect') {
        const source = action.nativeEventSource;
        const service = this.deps.manifests().find(m => m.pluginId === action.pluginId)?.services?.find(s => s.serviceId === source.serviceId);
        if (!service?.methods.some(m => m.name === source.method && m.access === 'read')) throw new WorkflowActionUnavailableError('Missing event source.');
        const args = input as { input: Record<string, unknown> };
        const current = await this.deps.services.forPlugin(action.pluginId).call<Record<string, unknown>>({
          ...source, scopeId: principal.scopeId, actorIdentityId: principal.actorIdentityId,
          groupId:principal.groupId, groupWid:principal.groupWid, input:{eventKey:args.input.eventKey}
        });
        if (typeof current.eventKey !== 'string' || current.eventKey !== args.input.eventKey) throw new WorkflowActionUnavailableError('Associated event changed.');
        request = {...args, input:current};
      }
      return this.deps.native.call(principal,action,method,request,this.deps.authorize);
    }
    // Neutral host: the run acts as the plugin declaring the workflow-caller contract for its source.
    // Until a plugin declares it, the caller is the plugin that always played the part (loaded or not, as before).
    let caller: string;
    if (principal.source === 'flow_completion') {
      if (action.pluginId !== principal.ownerPluginId) throw new WorkflowActionUnavailableError('Flow action owner changed.');
      caller = action.pluginId;
    } else {
      const legacy = LEGACY_PROVIDERS.workflowCaller[principal.source];
      caller = hostContractProvider(this.deps.manifests(), workflowCallerContract(principal.source), legacy)?.pluginId ?? legacy[0]!.pluginId;
    }
    const result = await this.deps.services.forPlugin(caller).call({
      serviceId: action.serviceId,
      method: action.methods[method],
      scopeId: principal.scopeId,
      actorIdentityId: principal.actorIdentityId,
      ...(principal.groupId ? { groupId: principal.groupId } : {}),
      ...(principal.groupWid ? { groupWid: principal.groupWid } : {}),
      input
    });
    if (action.nativeEventMirror && this.deps.native && (method === 'execute' || method === 'inspect')) {
      const id = (input as { operationId: string }).operationId;
      return this.deps.native.mirror(principal,action,workflowActionResultSchema.parse(result),id);
    }
    return result;
  }
}

export function assertEffectOrdering(program: WorkflowProgram): void {
  const nodes = new Map(program.nodes.map((node) => [node.id, node]));
  const depends = (node: WorkflowNode, target: string, seen = new Set<string>()): boolean => {
    if (seen.has(node.id)) return false;
    seen.add(node.id);
    return nodeDependencies(node).some((dependency) => dependency === target || (nodes.has(dependency) && depends(nodes.get(dependency)!, target, seen)));
  };
  for (const [index, left] of program.nodes.entries()) {
    for (const right of program.nodes.slice(index + 1)) {
      // Disjoint equality branches cannot both execute.
      const exclusive = left.conditions.some((a) => right.conditions.some((b) => a.operator === 'eq' && b.operator === 'eq'
        && JSON.stringify(a.path) === JSON.stringify(b.path) && JSON.stringify(a.value) !== JSON.stringify(b.value)));
      if (exclusive) continue;
      const overlap = left.prepared?.effects.some((a) => right.prepared?.effects.some((b) => a.resource === b.resource
        && a.fields.some((field) => field === '*' || b.fields.includes('*') || b.fields.includes(field))));
      if (overlap && !depends(left, right.id) && !depends(right, left.id)) {
        throw new Error(`Actions ${left.id} and ${right.id} affect the same resource and require an explicit dependency`);
      }
    }
  }
}
