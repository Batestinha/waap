import {
  evaluateTemplatePredicate, parseTemplatePredicate, renameTemplatePredicate, serializeTemplatePredicate,
  simplifyTemplatePredicateForMissingToken, simplifyTemplatePredicateForRemovedValue, templatePredicateTokens, templatePredicateUsesValue,
  validateTemplatePredicateIssues,
  type TemplateConditionVariable, type TemplatePredicate, type TemplatePredicateIssue, type TemplateScalar
} from './template-predicates';

export * from './template-predicates';
export type TemplateMentionReference =
  | { kind: 'all' }
  | { kind: 'person' | 'group' | 'target'; id: string; label?: string | undefined };
export interface TemplateMentionCapabilities {
  people?: boolean | undefined;
  groups?: boolean | undefined;
  all?: boolean | undefined;
  targets?: Array<{ id: string; label: string; description?: string | undefined }> | undefined;
}
export type ValueTemplateNode =
  | { kind: 'text'; value: string }
  | { kind: 'variable'; token: string }
  | { kind: 'condition'; predicate: TemplatePredicate; truthy: ValueTemplateNode[]; falsy: ValueTemplateNode[]; hasElse: boolean }
  | { kind: 'mention'; reference: TemplateMentionReference }
  | { kind: 'default' };
export interface ValueTemplateDefinition {
  variables: readonly TemplateConditionVariable[];
  conditionVariables?: readonly TemplateConditionVariable[] | undefined;
  mentions?: TemplateMentionCapabilities | undefined;
  allowDefault?: boolean | undefined;
  activation?: 'always' | 'when-used' | 'when-condition-used' | undefined;
}
export interface TemplateFragment {
  kind: 'template-fragment';
  segments: Array<{ kind: 'text'; text: string } | { kind: 'mention'; reference: TemplateMentionReference }>;
}
export interface ValueTemplateContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  displayValues: Readonly<Record<string, string | TemplateFragment | undefined>>;
  conditionValues?: Readonly<Record<string, TemplateScalar | null | undefined>> | undefined;
  defaultSource?: string | undefined;
}
export interface TemplateValidationIssue {
  message: string;
  offset?: number | undefined;
  /** 12-09: for a condition problem, what it is and which field/value it names (see validateTemplatePredicateIssues). */
  code?: TemplatePredicateIssue['code'] | undefined;
  token?: string | undefined;
  value?: TemplateScalar | undefined;
}
export interface ValueTemplateConditionPathSegment { index: number; branch?: 'truthy' | 'falsy' | undefined }
export type ValueTemplateConditionPath = ValueTemplateConditionPathSegment[];
export interface ValueTemplateConditionSummary {
  path: ValueTemplateConditionPath;
  depth: number;
  predicate: TemplatePredicate;
  truthySource: string;
  falsySource: string;
  hasElse: boolean;
}
export class ValueTemplateError extends Error {
  constructor(message: string, readonly offset?: number | undefined) { super(message); this.name = 'ValueTemplateError'; }
}
const tokenPattern = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const MAX_SOURCE = 128_000;
const MAX_DEPTH = 32;

/** Locate directive ends outside JSON string literals, including escaped quotes. */
export function templateDirectiveEnd(source: string, start: number): number {
  let quoted = false;
  let escaped = false;
  for (let i = start + 2; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (source.startsWith('}}', i)) return i;
  }
  throw new ValueTemplateError('Unclosed template directive.', start);
}

export function parseValueTemplate(source: string): ValueTemplateNode[] {
  if (source.length > MAX_SOURCE) throw new ValueTemplateError('Template exceeds the source limit.');
  const root: ValueTemplateNode[] = [];
  const stack: Array<{ node: Extract<ValueTemplateNode, { kind: 'condition' }>; parent: ValueTemplateNode[] }> = [];
  let current = root;
  let offset = 0;
  while (offset < source.length) {
    if (source.startsWith('{{', offset)) {
      const end = templateDirectiveEnd(source, offset);
      const directive = source.slice(offset + 2, end).trim();
      if (/^#if\s/u.test(directive)) {
        if (stack.length >= MAX_DEPTH) throw new ValueTemplateError('Template conditions are nested too deeply.', offset);
        const node: Extract<ValueTemplateNode, { kind: 'condition' }> = {
          kind: 'condition', predicate: parseTemplatePredicate(directive.slice(4).trim()), truthy: [], falsy: [], hasElse: false
        };
        current.push(node); stack.push({ node, parent: current }); current = node.truthy;
      } else if (directive === 'else') {
        const frame = stack.at(-1);
        if (!frame || frame.node.hasElse) throw new ValueTemplateError('Unexpected or duplicate Otherwise branch.', offset);
        frame.node.hasElse = true; current = frame.node.falsy;
      } else if (directive === '/if') {
        const frame = stack.pop();
        if (!frame) throw new ValueTemplateError('Unexpected condition closing directive.', offset);
        current = frame.parent;
      } else if (directive === 'default') current.push({ kind: 'default' });
      else if (/^mention\s/u.test(directive)) current.push({ kind: 'mention', reference: parseMention(directive.slice(8).trim()) });
      else throw new ValueTemplateError('Unknown template directive.', offset);
      offset = end + 2;
    } else if (source[offset] === '{') {
      const end = source.indexOf('}', offset + 1);
      const token = source.slice(offset + 1, end);
      if (end < 0 || !tokenPattern.test(token)) throw new ValueTemplateError('Invalid template variable.', offset);
      current.push({ kind: 'variable', token }); offset = end + 1;
    } else if (source[offset] === '}') throw new ValueTemplateError('Unexpected closing brace.', offset);
    else {
      let end = offset + 1;
      while (end < source.length && source[end] !== '{' && source[end] !== '}') end++;
      current.push({ kind: 'text', value: source.slice(offset, end) }); offset = end;
    }
  }
  if (stack.length) throw new ValueTemplateError('Unclosed template condition.');
  return root;
}

export function serializeTemplateMention(reference: TemplateMentionReference): string {
  if (reference.kind === 'all') return '{{mention all}}';
  return `{{mention ${reference.kind} ${JSON.stringify(reference.id)}${reference.label ? ` ${JSON.stringify(reference.label)}` : ''}}}`;
}

function parseMention(source: string): TemplateMentionReference {
  if (source === 'all') return { kind: 'all' };
  const match = /^(person|group|target)\s+("(?:[^"\\]|\\.)*")(?:\s+("(?:[^"\\]|\\.)*"))?$/u.exec(source);
  if (!match) throw new ValueTemplateError('Invalid mention reference.');
  const id: unknown = JSON.parse(match[2]!);
  const label: unknown = match[3] ? JSON.parse(match[3]) : undefined;
  if (typeof id !== 'string' || !id.trim() || id.length > 512 || /[\u0000-\u001f]/u.test(id)) throw new ValueTemplateError('Invalid mention identity.');
  if (label !== undefined && (typeof label !== 'string' || label.length > 256 || /[\u0000-\u001f]/u.test(label))) throw new ValueTemplateError('Invalid mention label.');
  return { kind: match[1] as 'person' | 'group' | 'target', id, ...(typeof label === 'string' ? { label } : {}) };
}

export function serializeValueTemplate(nodes: readonly ValueTemplateNode[]): string {
  return nodes.map(node => {
    if (node.kind === 'text') return node.value;
    if (node.kind === 'variable') return `{${node.token}}`;
    if (node.kind === 'default') return '{{default}}';
    if (node.kind === 'mention') return serializeTemplateMention(node.reference);
    return `{{#if ${serializeTemplatePredicate(node.predicate)}}}${serializeValueTemplate(node.truthy)}${node.hasElse ? `{{else}}${serializeValueTemplate(node.falsy)}` : ''}{{/if}}`;
  }).join('');
}

export function valueTemplateIsActive(source: string, definition: ValueTemplateDefinition): boolean {
  const activation = definition.activation ?? 'always';
  if (activation === 'always' || /\{\{\s*(?:#if\s|mention\s|default\s*\}\})/u.test(source)) return true;
  return activation === 'when-used' && definition.variables.some(variable => source.includes(`{${variable.token}}`));
}

export function validateValueTemplate(source: string, definition: ValueTemplateDefinition): TemplateValidationIssue[] {
  if (!valueTemplateIsActive(source, definition)) {
    if (definition.activation !== 'when-condition-used') return [];
    const allowed = new Set(definition.variables.map(variable => variable.token));
    return [...new Set([...source.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/gu)]
      .map(match => match[1]!).filter(token => !allowed.has(token)))].map(token => ({ message: `Unknown template variable {${token}}.` }));
  }
  try {
    const nodes = parseValueTemplate(source);
    const variables = new Set(definition.variables.map(field => field.token));
    const conditions = definition.conditionVariables ?? definition.variables;
    const messages: string[] = [];
    const predicateIssues = new Map<string, TemplatePredicateIssue>();
    walk(nodes, node => {
      if (node.kind === 'variable' && !variables.has(node.token)) messages.push(`Unknown template variable {${node.token}}.`);
      if (node.kind === 'condition') for (const issue of validateTemplatePredicateIssues(node.predicate, conditions)) {
        messages.push(issue.message);
        if (!predicateIssues.has(issue.message)) predicateIssues.set(issue.message, issue);
      }
      if (node.kind === 'default' && !definition.allowDefault) messages.push('This field does not have a default fragment.');
      if (node.kind === 'mention') {
        const mention = node.reference;
        const allowed = mention.kind === 'all' ? definition.mentions?.all
          : mention.kind === 'person' ? definition.mentions?.people
          : mention.kind === 'group' ? definition.mentions?.groups
          : definition.mentions?.targets?.some(target => target.id === mention.id);
        if (!allowed) messages.push('This mention is unavailable in this field.');
      }
    });
    return [...new Set(messages)].map(message => {
      const issue = predicateIssues.get(message);
      return issue ? { message, code: issue.code, ...(issue.token !== undefined ? { token: issue.token } : {}), ...(issue.value !== undefined ? { value: issue.value } : {}) } : { message };
    });
  } catch (error) {
    return [{ message: error instanceof Error ? error.message : 'Invalid template.', ...(error instanceof ValueTemplateError && error.offset !== undefined ? { offset: error.offset } : {}) }];
  }
}

/** Rendering is pure. Identity/directory lookups happen only for surviving fragments. */
export function renderValueTemplate(source: string, definition: ValueTemplateDefinition, context: ValueTemplateContext): TemplateFragment {
  const issues = validateValueTemplate(source, definition);
  if (issues.length) throw new ValueTemplateError(issues[0]!.message);
  if (!valueTemplateIsActive(source, definition)) {
    // Legacy token-only fields interpolate known variables while retaining literal braces.
    const names = new Set(definition.variables.map(variable => variable.token));
    return textTemplateFragment(source.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/gu, (match, token: string) => {
      const value = Object.hasOwn(context.displayValues, token) ? context.displayValues[token] : undefined;
      return names.has(token) && typeof value === 'string' ? value : match;
    }));
  }
  const displayValues: Record<string, string | undefined> = {};
  const conditionValues: Record<string, TemplateScalar | null | undefined> = {};
  for (const variable of [...definition.variables, ...(definition.conditionVariables ?? [])]) {
    const value = Object.hasOwn(context.displayValues, variable.token) ? context.displayValues[variable.token] : undefined;
    displayValues[variable.token] = typeof value === 'string' ? value : value ? previewTemplateFragment(value) : undefined;
    // Text-only fields may share display values. Typed fields must supply raw domain values.
    if (!variable.valueType || variable.valueType === 'text') conditionValues[variable.token] = displayValues[variable.token];
  }
  for (const [token, value] of Object.entries(context.conditionValues ?? {})) conditionValues[token] = value;
  const segments: TemplateFragment['segments'] = [];
  const visit = (nodes: readonly ValueTemplateNode[], inDefault = false): void => {
    for (const node of nodes) {
      if (node.kind === 'text') segments.push({ kind: 'text', text: node.value });
      else if (node.kind === 'mention') segments.push({ kind: 'mention', reference: node.reference });
      else if (node.kind === 'variable') {
        const value = Object.hasOwn(context.displayValues, node.token) ? context.displayValues[node.token] : undefined;
        if (typeof value === 'string') segments.push({ kind: 'text', text: value });
        else if (value) segments.push(...value.segments);
      } else if (node.kind === 'condition') visit(evaluateTemplatePredicate(node.predicate, conditionValues, displayValues) ? node.truthy : node.falsy, inDefault);
      else {
        if (inDefault || context.defaultSource === undefined) throw new ValueTemplateError('Default fragment is missing or recursive.');
        const defaultIssues = validateValueTemplate(context.defaultSource, { ...definition, allowDefault: false, activation: 'always' });
        if (defaultIssues.length) throw new ValueTemplateError(defaultIssues[0]!.message);
        visit(parseValueTemplate(context.defaultSource), true);
      }
    }
  };
  visit(parseValueTemplate(source));
  return { kind: 'template-fragment', segments };
}

export function textTemplateFragment(text: string): TemplateFragment { return { kind: 'template-fragment', segments: [{ kind: 'text', text }] }; }
export function trimTemplateFragment(fragment: TemplateFragment): TemplateFragment {
  const segments = fragment.segments.map(segment => ({ ...segment }));
  while (segments[0]?.kind === 'text') {
    segments[0].text = segments[0].text.trimStart();
    if (segments[0].text) break;
    segments.shift();
  }
  while (segments.at(-1)?.kind === 'text') {
    const last = segments.at(-1)!;
    if (last.kind !== 'text') break;
    last.text = last.text.trimEnd();
    if (last.text) break;
    segments.pop();
  }
  return { kind: 'template-fragment', segments };
}
export function joinTemplateFragments(fragments: readonly TemplateFragment[], separator = ''): TemplateFragment {
  return { kind: 'template-fragment', segments: fragments.flatMap((fragment, index) => [...(index ? [{ kind: 'text' as const, text: separator }] : []), ...fragment.segments]) };
}
export function previewTemplateFragment(fragment: TemplateFragment): string {
  return fragment.segments.map(segment => segment.kind === 'text' ? segment.text : segment.reference.kind === 'all' ? '@all' : `@${segment.reference.label ?? segment.reference.id}`).join('');
}
export function renderValueTemplateText(source: string, definition: ValueTemplateDefinition, context: ValueTemplateContext): string {
  const fragment = renderValueTemplate(source, definition, context);
  if (fragment.segments.some(segment => segment.kind === 'mention')) throw new ValueTemplateError('This delivery requires mention-aware rendering.');
  return previewTemplateFragment(fragment);
}

export function valueTemplateConditionBlock(input: { predicate: TemplatePredicate; truthySource: string; falsySource?: string | undefined; hasElse?: boolean | undefined }): string {
  return serializeValueTemplate([{ kind: 'condition', predicate: parseTemplatePredicate(serializeTemplatePredicate(input.predicate)), truthy: parseValueTemplate(input.truthySource), falsy: parseValueTemplate(input.falsySource ?? ''), hasElse: input.hasElse === true || input.falsySource !== undefined }]);
}
export function listValueTemplateConditions(source: string): ValueTemplateConditionSummary[] {
  const summaries: ValueTemplateConditionSummary[] = [];
  const collect = (nodes: ValueTemplateNode[], prefix: ValueTemplateConditionPath, depth: number) => nodes.forEach((node, index) => {
    if (node.kind !== 'condition') return;
    summaries.push({ path: [...prefix, { index }], depth, predicate: node.predicate, truthySource: serializeValueTemplate(node.truthy), falsySource: serializeValueTemplate(node.falsy), hasElse: node.hasElse });
    collect(node.truthy, [...prefix, { index, branch: 'truthy' }], depth + 1);
    collect(node.falsy, [...prefix, { index, branch: 'falsy' }], depth + 1);
  });
  collect(parseValueTemplate(source), [], 0); return summaries;
}
function conditionAt(nodes: ValueTemplateNode[], path: ValueTemplateConditionPath) {
  let container = nodes;
  for (const [position, part] of path.entries()) {
    const node = container[part.index];
    if (!node || node.kind !== 'condition') throw new ValueTemplateError('The condition changed; reopen it to edit.');
    if (position === path.length - 1) return { container, node, index: part.index };
    if (!part.branch) break;
    container = node[part.branch];
  }
  throw new ValueTemplateError('Invalid condition path.');
}
export function updateValueTemplateCondition(source: string, path: ValueTemplateConditionPath, input: Parameters<typeof valueTemplateConditionBlock>[0]): string {
  const nodes = parseValueTemplate(source); const found = conditionAt(nodes, path);
  found.container[found.index] = parseValueTemplate(valueTemplateConditionBlock(input))[0]!;
  return serializeValueTemplate(nodes);
}
export function unwrapValueTemplateCondition(source: string, path: ValueTemplateConditionPath, preserve: 'truthy' | 'falsy' | 'none'): string {
  const nodes = parseValueTemplate(source); const found = conditionAt(nodes, path);
  found.container.splice(found.index, 1, ...(preserve === 'none' ? [] : found.node[preserve]));
  return serializeValueTemplate(nodes);
}
export function renameValueTemplateToken(source: string, oldToken: string, newToken: string): string {
  if (!tokenPattern.test(newToken)) throw new ValueTemplateError('Invalid replacement token.');
  const nodes = parseValueTemplate(source);
  walk(nodes, node => {
    if (node.kind === 'variable' && node.token === oldToken) node.token = newToken;
    if (node.kind === 'condition') node.predicate = renameTemplatePredicate(node.predicate, oldToken, newToken);
  });
  return serializeValueTemplate(nodes);
}
export function valueTemplateReferences(source: string): { tokens: string[]; mentions: TemplateMentionReference[] } {
  const tokens = new Set<string>(); const mentions: TemplateMentionReference[] = [];
  walk(parseValueTemplate(source), node => {
    if (node.kind === 'variable') tokens.add(node.token);
    if (node.kind === 'condition') templatePredicateTokens(node.predicate).forEach(token => tokens.add(token));
    if (node.kind === 'mention') mentions.push(node.reference);
  });
  return { tokens: [...tokens], mentions };
}
/**
 * What a removal means for a template (12-09): `{ token, value }` when the choice `value` of `token` is gone,
 * `{ token }` when the field itself is gone.
 */
export interface ValueTemplateRemoval { token: string; value?: TemplateScalar | undefined }

/** Whether the template refers to what the removal takes away: the choice in a condition, or the field anywhere. */
export function valueTemplateUsesRemoval(source: string, removal: ValueTemplateRemoval): boolean {
  let nodes: ValueTemplateNode[];
  try { nodes = parseValueTemplate(source); } catch { return false; }
  let used = false;
  walk(nodes, node => {
    if (removal.value === undefined && node.kind === 'variable' && node.token === removal.token) used = true;
    if (node.kind === 'condition' && (removal.value === undefined
      ? templatePredicateTokens(node.predicate).includes(removal.token)
      : templatePredicateUsesValue(node.predicate, removal.token, removal.value))) used = true;
  });
  return used;
}

/**
 * The template once the removal happened, worded the same for every case still possible: a condition that can no longer
 * be true keeps its Otherwise text, one that is now always true keeps its Then text, and a removed field's `{token}`
 * goes. Text that does not parse, or does not use the removal, comes back unchanged byte for byte.
 */
export function simplifyValueTemplateForRemoval(source: string, removal: ValueTemplateRemoval): { source: string; changed: boolean } {
  let nodes: ValueTemplateNode[];
  try { nodes = parseValueTemplate(source); } catch { return { source, changed: false }; }
  let changed = false;
  const transform = (list: readonly ValueTemplateNode[]): ValueTemplateNode[] => list.flatMap((node): ValueTemplateNode[] => {
    if (node.kind === 'variable' && removal.value === undefined && node.token === removal.token) { changed = true; return []; }
    if (node.kind !== 'condition') return [node];
    const folded = removal.value === undefined
      ? simplifyTemplatePredicateForMissingToken(node.predicate, removal.token)
      : simplifyTemplatePredicateForRemovedValue(node.predicate, removal.token, removal.value);
    if (folded === true) { changed = true; return transform(node.truthy); }
    if (folded === false) { changed = true; return node.hasElse ? transform(node.falsy) : []; }
    if (serializeTemplatePredicate(folded) !== serializeTemplatePredicate(node.predicate)) changed = true;
    return [{ ...node, predicate: folded, truthy: transform(node.truthy), falsy: transform(node.falsy) }];
  });
  const next = transform(nodes);
  return changed ? { source: serializeValueTemplate(next), changed: true } : { source, changed: false };
}

function walk(nodes: readonly ValueTemplateNode[], visit: (node: ValueTemplateNode) => void): void {
  for (const node of nodes) { visit(node); if (node.kind === 'condition') { walk(node.truthy, visit); walk(node.falsy, visit); } }
}
