/** Shared declarative form projection; safe to import in the operator-console client. */
export interface WorkflowFormField {
  path: string[];
  label: string;
  type: 'string' | 'number' | 'integer' | 'boolean';
  required: boolean;
  values?: unknown[] | undefined;
  target?: boolean | undefined;
}
export function workflowFormFields(schema: Record<string, unknown>, prefix: string[] = []): WorkflowFormField[] {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  return Object.entries(properties ?? {}).flatMap(([key, property]) => {
    const path = [...prefix, key];
    if (property.type === 'object') return workflowFormFields(property, path);
    if (!['string', 'number', 'integer', 'boolean'].includes(String(property.type))) return [];
    return [{ path, label: typeof property.title === 'string' ? property.title : path.join('.'),
      type: property.type as WorkflowFormField['type'], required: Array.isArray(schema.required) && schema.required.includes(key),
      ...(Array.isArray(property.enum) ? { values: property.enum } : {}),
      ...(property['x-workflow-target'] === true ? { target: true } : {}) }];
  });
}
export function setWorkflowFormValue(input: Record<string, unknown>, path: string[], value: unknown): void {
  if (!path.length || path.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key))) throw new Error('Invalid field path');
  let parent = input;
  for (const key of path.slice(0, -1)) {
    if (parent[key] === undefined) parent[key] = {};
    const next = parent[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('Invalid object path');
    parent = next as Record<string, unknown>;
  }
  parent[path.at(-1)!] = value;
}
export function parseWorkflowFormValue(field: WorkflowFormField, text: string): unknown {
  let value: unknown = text.trim();
  if (field.type === 'number' || field.type === 'integer') {
    value = Number(text);
    if (!text.trim() || !Number.isFinite(value) || (field.type === 'integer' && !Number.isInteger(value))) throw new Error('Expected a number');
  } else if (field.type === 'boolean') {
    if (!['true', 'false'].includes(text.trim())) throw new Error('Expected true or false');
    value = text.trim() === 'true';
  }
  if (field.values && !field.values.includes(value)) throw new Error('Choose one of the listed values');
  return value;
}
