import { createHash } from 'node:crypto';
import { z } from 'zod';

export const workflowSourceSchema = z.enum(['assistant', 'poll_outcome', 'flow_completion']);
export type WorkflowSource = z.infer<typeof workflowSourceSchema>;
const id = z.string().trim().min(1).max(200);
const path = z.array(z.string().min(1).max(200).refine(
  (part) => !['__proto__', 'prototype', 'constructor'].includes(part),
  'Unsafe property path'
)).max(20);
const jsonRecord = z.record(z.unknown());

export const nativeWorkflowOperations = ['event.create', 'event.edit', 'event.cancel', 'channel.post', 'subgroup.create', 'subgroup.link'] as const;
export type NativeWorkflowOperation = typeof nativeWorkflowOperations[number];
/** Declarative metadata only. Handlers remain in the provider's typed services. */
export const workflowActionDeclarationSchema = z.object({
  actionId: id.regex(/^[a-z][a-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/),
  version: z.number().int().positive(),
  titleKey: id,
  descriptionKey: id,
  sources: z.array(workflowSourceSchema).min(1),
  serviceId: id,
  nativeOperation: z.enum(nativeWorkflowOperations).optional(),
  /** Owning plugin's read method for the current authorized event schedule and destination. */
  nativeEventSource: z.object({ serviceId: id, method: id }).strict().optional(),
  nativeEventMirror: z.enum(['edit','cancel']).optional(),
  methods: z.object({ describe: id, prepare: id, execute: id, inspect: id }).strict(),
  inputSchema: jsonRecord,
  outputSchema: jsonRecord,
  requiredPermissions: z.array(id).default([]),
  requiredBotCapabilities: z.array(id).default([])
}).strict();
export type WorkflowActionDeclaration = z.infer<typeof workflowActionDeclarationSchema>;

/** Declares a host-provided action in the owning plugin's manifest. Inputs are revalidated at preparation and execution. */
export function nativeWorkflowAction(pluginId: string, operation: NativeWorkflowOperation, permission: string): WorkflowActionDeclaration {
  const shape: Record<string, unknown> = {}, required: string[] = [];
  const field = (name: string, type = 'string', mandatory = true) => { shape[name] = { type }; if (mandatory) required.push(name); };
  if (operation === 'channel.post') field('text');
  else if (operation.startsWith('event.')) {
    field('eventKey');
    if (operation !== 'event.cancel') {
      field('title'); field('startsAt'); field('endsAt', 'string', false); field('location','string',false);
      field('description','string',false);
    }
  } else { field(operation === 'subgroup.create' ? 'title' : 'childGroupId'); field('hidden', 'boolean'); }
  const actionId = pluginId + '.' + operation;
  return { actionId, version: 1, titleKey: actionId + '.title', descriptionKey: actionId + '.description',
    sources: ['flow_completion'], serviceId: 'host.flow-native.v1', nativeOperation: operation,
    methods: { describe: 'describe', prepare: 'prepare', execute: 'execute', inspect: 'inspect' },
    inputSchema: { type: 'object', additionalProperties: false, properties: shape, required },
    outputSchema: { type: 'object', properties: { messageId: {type:'string'}, chatId:{type:'string'},eventKey:{type:'string'} } },
    requiredPermissions: [permission], requiredBotCapabilities: operation === 'channel.post' ? [] : ['botIsAdmin'] };
}

export const workflowBindingSchema = z.object({
  inputPath: path.min(1),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('result'), path }).strict(),
    z.object({ kind: z.literal('node'), nodeId: id, path }).strict()
  ]),
  mapping: z.array(z.object({ from: z.unknown(), to: z.unknown() }).strict()).max(100).optional()
}).strict();
export type WorkflowBinding = z.infer<typeof workflowBindingSchema>;

export const workflowConditionSchema = z.object({
  path,
  operator: z.enum(['eq', 'includes', 'gt', 'gte', 'lt', 'lte']),
  value: z.unknown()
}).strict();

export const workflowEffectSchema = z.object({
  resource: id,
  fields: z.array(id).min(1),
  description: z.string().min(1).max(4000)
}).strict();

export const preparedActionSchema = z.object({
  summary: z.string().min(1).max(12000),
  proposalText: z.string().min(1).max(12000).optional(),
  entries: z.array(z.object({
    title: z.string().min(1).max(200),
    value: z.string().min(1).max(4000)
  }).strict()).max(100).optional(),
  input: jsonRecord,
  guard: jsonRecord,
  effects: z.array(workflowEffectSchema).max(100)
}).strict();
export type PreparedAction = z.infer<typeof preparedActionSchema>;

export const workflowNodeSchema = z.object({
  id,
  actionId: id,
  version: z.number().int().positive(),
  input: jsonRecord,
  bindings: z.array(workflowBindingSchema).max(100).default([]),
  conditions: z.array(workflowConditionSchema).max(32).default([]),
  dependsOn: z.array(id).max(64).default([]),
  prepared: preparedActionSchema.optional()
}).strict();
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;

export const workflowProgramSchema = z.object({
  version: z.literal(1),
  nodes: z.array(workflowNodeSchema).min(1).max(64)
}).strict().superRefine((program, ctx) => {
  const nodes = new Map(program.nodes.map((node) => [node.id, node]));
  if (nodes.size !== program.nodes.length) {
    ctx.addIssue({ code: 'custom', message: 'Workflow node IDs must be unique' });
  }
  for (const [index, node] of program.nodes.entries()) {
    const dependencies = nodeDependencies(node);
    for (const dependency of dependencies) {
      if (!nodes.has(dependency) || dependency === node.id) {
        ctx.addIssue({ code: 'custom', path: ['nodes', index, 'dependsOn'], message: `Invalid dependency ${dependency}` });
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (nodeId: string): boolean => {
    if (visiting.has(nodeId)) return false;
    if (visited.has(nodeId)) return true;
    visiting.add(nodeId);
    for (const dependency of nodeDependencies(nodes.get(nodeId)!)) {
      if (nodes.has(dependency) && !visit(dependency)) return false;
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return true;
  };
  if ([...nodes.keys()].some((nodeId) => !visit(nodeId))) {
    ctx.addIssue({ code: 'custom', message: 'Workflow dependencies must not contain cycles' });
  }
});
export type WorkflowProgram = z.infer<typeof workflowProgramSchema>;

export const workflowActionResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('completed'), output: jsonRecord, summary: z.string() }).strict(),
  z.object({ status: z.literal('pending'), operationId: z.string().min(1).max(512), summary: z.string() }).strict(),
  z.object({ status: z.literal('blocked'), reason: z.string(), retryable: z.boolean().default(false) }).strict(),
  z.object({ status: z.literal('failed'), reason: z.string(), retryable: z.boolean().default(false) }).strict()
]);
export type WorkflowActionResult = z.infer<typeof workflowActionResultSchema>;

export interface WorkflowPrincipal {
  runtimeBindingId: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  actorIdentityId: string;
  chatId: string;
  source: WorkflowSource;
  /** Original plugin recorded on the flow session by its host. */
  ownerPluginId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
}

export function nodeDependencies(node: Pick<WorkflowNode, 'dependsOn' | 'bindings'>): string[] {
  return [...new Set([...node.dependsOn, ...node.bindings.flatMap((binding) =>
    binding.source.kind === 'node' ? [binding.source.nodeId] : []
  )])];
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) throw new Error('Workflow values must be JSON');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  throw new Error('Workflow values must be JSON');
}

export function workflowDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function workflowPath(value: unknown, parts: string[]): unknown {
  let current = value;
  for (const part of path.parse(parts)) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function workflowConditionMatches(condition: z.infer<typeof workflowConditionSchema>, result: unknown): boolean {
  const actual = workflowPath(result, condition.path);
  if (actual === undefined) return false;
  switch (condition.operator) {
    case 'eq': return canonicalJson(actual) === canonicalJson(condition.value);
    case 'includes': return Array.isArray(actual) && actual.some((item) => canonicalJson(item) === canonicalJson(condition.value));
    default: {
      if (typeof actual !== 'number' || typeof condition.value !== 'number') return false;
      switch (condition.operator) {
        case 'gt': return actual > condition.value;
        case 'gte': return actual >= condition.value;
        case 'lt': return actual < condition.value;
        case 'lte': return actual <= condition.value;
      }
    }
  }
}

export function bindWorkflowInput(node: WorkflowNode, result: unknown, outputs: Record<string, unknown>): Record<string, unknown> {
  const input = JSON.parse(canonicalJson(node.prepared?.input ?? node.input)) as Record<string, unknown>;
  for (const binding of node.bindings) {
    let value = workflowPath(binding.source.kind === 'result' ? result : outputs[binding.source.nodeId], binding.source.path);
    if (value === undefined) throw new Error(`Missing input for ${node.id}:${binding.inputPath.join('.')}`);
    if (binding.mapping) {
      const matches = binding.mapping.filter((entry) => canonicalJson(entry.from) === canonicalJson(value));
      if (matches.length !== 1) throw new Error(`No unique result mapping for ${node.id}:${binding.inputPath.join('.')}`);
      value = matches[0]!.to;
    }
    let parent = input;
    for (const part of binding.inputPath.slice(0, -1)) {
      if (!Object.hasOwn(parent, part)) parent[part] = {};
      const next = parent[part];
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('Binding path is not an object');
      parent = next as Record<string, unknown>;
    }
    parent[binding.inputPath.at(-1)!] = JSON.parse(canonicalJson(value));
  }
  return input;
}
