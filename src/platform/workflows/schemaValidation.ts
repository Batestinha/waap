import { canonicalJson, type WorkflowProgram } from './contracts';
type Schema = Record<string, unknown>;
export function schemaAtPath(schema: Schema, path: string[]): Schema | undefined {
  let current: Schema | undefined = schema;
  for (const part of path) {
    const properties = current?.properties as Record<string, Schema> | undefined;
    const additional: unknown = current?.additionalProperties;
    current = properties?.[part] ?? (additional && typeof additional === 'object' ? additional as Schema : undefined);
    if (!current) return undefined;
  }
  return current;
}
export function assertSchemaValue(schema: Schema, value: unknown): void {
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length && !types.some((type) => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
    : type === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value)
      : type === 'object' ? Boolean(value) && typeof value === 'object' && !Array.isArray(value)
        : typeof value === type)) throw new Error(`Value does not match declared ${types.join('/')} input`);
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => canonicalJson(candidate) === canonicalJson(value))) throw new Error('Value is outside the declared choices');
  if (typeof value === 'number' && (!Number.isFinite(value) || (typeof schema.minimum === 'number' && value < schema.minimum)
    || (typeof schema.maximum === 'number' && value > schema.maximum))) throw new Error('Value is outside the declared numeric range');
}
export function assertWorkflowBindings(program: WorkflowProgram, declarations: Map<string, { inputSchema: Schema; outputSchema: Schema }>, resultSchema?: Schema): void {
  for (const node of program.nodes) {
    const declaration = declarations.get(`${node.actionId}@${node.version}`);
    if (!declaration) throw new Error('Action declaration unavailable');
    const paths: string[] = [];
    for (const binding of node.bindings) {
      const path = binding.inputPath.join('.');
      if (paths.some((prior) => prior === path || prior.startsWith(path + '.') || path.startsWith(prior + '.'))) throw new Error('Overlapping action input bindings');
      paths.push(path);
      const target = schemaAtPath(declaration.inputSchema, binding.inputPath);
      if (!target) throw new Error(`Undeclared input binding ${path}`);
      let source: Schema | undefined;
      if (binding.source.kind === 'result') source = resultSchema ? schemaAtPath(resultSchema, binding.source.path) : undefined;
      else {
        const sourceId = binding.source.nodeId;
        const provider = program.nodes.find((candidate) => candidate.id === sourceId)!;
        source = schemaAtPath(declarations.get(`${provider.actionId}@${provider.version}`)!.outputSchema, binding.source.path);
        if (!source) throw new Error('Undeclared dependency output binding');
      }
      if (binding.mapping) {
        if (!binding.mapping.length || new Set(binding.mapping.map((entry) => canonicalJson(entry.from))).size !== binding.mapping.length) throw new Error('Result mappings must be unique and nonempty');
        for (const entry of binding.mapping) { assertSchemaValue(target, entry.to); if (source) assertSchemaValue(source, entry.from); }
      } else if (source?.type && target.type && source.type !== target.type && !(source.type === 'integer' && target.type === 'number')) {
        throw new Error('Source and target binding types differ; supply an explicit mapping');
      }
    }
  }
}
