export * from './templates-v2';
export * from './template-mentions';

export type ConditionalTemplateNode =
  | { kind: 'text'; value: string }
  | { kind: 'variable'; token: string }
  | {
      kind: 'condition';
      token: string;
      truthy: ConditionalTemplateNode[];
      falsy: ConditionalTemplateNode[];
      hasElse: boolean;
    };

export interface ConditionalTemplateValidationIssue {
  message: string;
  offset?: number | undefined;
}

export interface ConditionalTemplateConditionPathSegment {
  index: number;
  branch?: 'truthy' | 'falsy' | undefined;
}

export type ConditionalTemplateConditionPath = ConditionalTemplateConditionPathSegment[];

export interface ConditionalTemplateConditionSummary {
  path: ConditionalTemplateConditionPath;
  depth: number;
  token: string;
  truthySource: string;
  falsySource: string;
  hasElse: boolean;
}

export class ConditionalTemplateSyntaxError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(message);
    this.name = 'ConditionalTemplateSyntaxError';
    this.offset = offset;
  }
}

export class ConditionalTemplateValidationError extends Error {
  constructor(readonly issues: ConditionalTemplateValidationIssue[]) {
    super(issues[0]?.message ?? 'Conditional template validation failed');
    this.name = 'ConditionalTemplateValidationError';
  }
}

interface ConditionFrame {
  node: Extract<ConditionalTemplateNode, { kind: 'condition' }>;
  parent: ConditionalTemplateNode[];
  elseSeen: boolean;
  offset: number;
}

const VARIABLE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Parses the deliberately small shared conditional-template language.
 * Values are parsed only after the authored source has become a syntax tree,
 * so participant-controlled text can never introduce template directives.
 */
export function parseConditionalTemplate(template: string): ConditionalTemplateNode[] {
  const root: ConditionalTemplateNode[] = [];
  const stack: ConditionFrame[] = [];
  let current = root;
  let textStart = 0;
  let offset = 0;

  const appendTextBefore = (end: number) => {
    if (end > textStart) {
      current.push({ kind: 'text', value: template.slice(textStart, end) });
    }
  };

  while (offset < template.length) {
    if (template.startsWith('{{', offset)) {
      appendTextBefore(offset);
      const close = template.indexOf('}}', offset + 2);
      if (close < 0) {
        throw new ConditionalTemplateSyntaxError('unclosed template directive', offset);
      }
      const directive = template.slice(offset + 2, close).trim();
      const condition = /^#if\s+([A-Za-z][A-Za-z0-9_-]*)$/.exec(directive);
      if (condition) {
        const node: Extract<ConditionalTemplateNode, { kind: 'condition' }> = {
          kind: 'condition',
          token: condition[1]!,
          truthy: [],
          falsy: [],
          hasElse: false
        };
        current.push(node);
        stack.push({ node, parent: current, elseSeen: false, offset });
        current = node.truthy;
      } else if (directive === 'else') {
        const frame = stack.at(-1);
        if (!frame) {
          throw new ConditionalTemplateSyntaxError('unexpected {{else}} without an open condition', offset);
        }
        if (frame.elseSeen) {
          throw new ConditionalTemplateSyntaxError(`duplicate {{else}} for condition {${frame.node.token}}`, offset);
        }
        frame.elseSeen = true;
        frame.node.hasElse = true;
        current = frame.node.falsy;
      } else if (directive === '/if') {
        const frame = stack.pop();
        if (!frame) {
          throw new ConditionalTemplateSyntaxError('unexpected {{/if}} without an open condition', offset);
        }
        current = frame.parent;
      } else {
        const display = template.slice(offset, close + 2);
        throw new ConditionalTemplateSyntaxError(`invalid template directive ${display}`, offset);
      }
      offset = close + 2;
      textStart = offset;
      continue;
    }

    if (template.startsWith('}}', offset)) {
      appendTextBefore(offset);
      throw new ConditionalTemplateSyntaxError('unexpected template directive closing braces', offset);
    }

    if (template[offset] === '{') {
      appendTextBefore(offset);
      const close = template.indexOf('}', offset + 1);
      if (close < 0) {
        throw new ConditionalTemplateSyntaxError('unclosed template variable', offset);
      }
      const token = template.slice(offset + 1, close);
      if (!VARIABLE_PATTERN.test(token)) {
        throw new ConditionalTemplateSyntaxError(`invalid template variable {${token}}`, offset);
      }
      current.push({ kind: 'variable', token });
      offset = close + 1;
      textStart = offset;
      continue;
    }

    if (template[offset] === '}') {
      appendTextBefore(offset);
      throw new ConditionalTemplateSyntaxError('unexpected template variable closing brace', offset);
    }

    offset += 1;
  }

  appendTextBefore(template.length);
  const unclosed = stack.at(-1);
  if (unclosed) {
    throw new ConditionalTemplateSyntaxError(`unclosed {{#if ${unclosed.node.token}}} condition`, unclosed.offset);
  }
  return root;
}

export function validateConditionalTemplate(
  template: string,
  allowedTokens: Iterable<string>
): ConditionalTemplateValidationIssue[] {
  const syntaxIssues = validateConditionalTemplateSyntax(template);
  if (syntaxIssues.length > 0) return syntaxIssues;
  const nodes = parseConditionalTemplate(template);

  const allowed = new Set(allowedTokens);
  const unknown = new Set<string>();
  visitConditionalTemplateNodes(nodes, (token) => {
    if (!allowed.has(token)) {
      unknown.add(token);
    }
  });
  return [...unknown].map((token) => ({ message: `unknown template variable {${token}}` }));
}

export function validateConditionalTemplateSyntax(template: string): ConditionalTemplateValidationIssue[] {
  try {
    parseConditionalTemplate(template);
    return [];
  } catch (error) {
    if (error instanceof ConditionalTemplateSyntaxError) {
      return [{ message: error.message, offset: error.offset }];
    }
    throw error;
  }
}

export function renderConditionalTemplate(
  template: string,
  values: Readonly<Record<string, string | undefined>> | ReadonlyMap<string, string>
): string {
  const nodes = parseConditionalTemplate(template);
  const valueFor = values instanceof Map
    ? (token: string) => values.get(token)
    : (token: string) => (values as Readonly<Record<string, string | undefined>>)[token];
  return renderConditionalTemplateNodes(nodes, valueFor);
}

/**
 * Fields that historically stored literal prose can opt in without reinterpreting
 * arbitrary legacy braces. The template language becomes active only when the
 * source contains a guided condition or one of the field's declared tokens.
 */
export function conditionalTemplateIsActive(template: string, allowedTokens: Iterable<string>): boolean {
  if (conditionalTemplateHasCondition(template)) return true;
  for (const token of allowedTokens) {
    if (template.includes(`{${token}}`)) return true;
  }
  return false;
}

export function conditionalTemplateHasCondition(template: string): boolean {
  return /\{\{\s*#if(?:\s|\})/u.test(template);
}

export function validateConditionalTemplateIfActive(
  template: string,
  allowedTokens: Iterable<string>
): ConditionalTemplateValidationIssue[] {
  const tokens = [...allowedTokens];
  return conditionalTemplateIsActive(template, tokens)
    ? validateConditionalTemplate(template, tokens)
    : [];
}

export function renderConditionalTemplateIfActive(
  template: string,
  allowedTokens: Iterable<string>,
  values: Readonly<Record<string, string | undefined>> | ReadonlyMap<string, string>
): string {
  const tokens = [...allowedTokens];
  if (!conditionalTemplateIsActive(template, tokens)) return template;
  const issues = validateConditionalTemplate(template, tokens);
  if (issues.length > 0) throw new ConditionalTemplateValidationError(issues);
  return renderConditionalTemplate(template, values);
}

export type ConditionalTextFailureCode = 'invalid-template' | 'rendered-empty' | 'rendered-too-long' | 'duplicate-rendered-values';

export class ConditionalTextConfigurationError extends Error {
  constructor(readonly field: string, readonly code: ConditionalTextFailureCode) {
    super(`Conditional text configuration failed for ${field}: ${code}`);
    this.name = 'ConditionalTextConfigurationError';
  }
}

export function renderCheckedConditionalText(input: {
  source: string;
  allowedTokens: Iterable<string>;
  values: Readonly<Record<string, string | undefined>>;
  emptyResult: 'reject' | 'suppress';
  field: string;
  maxLength?: number | undefined;
}): string | undefined {
  let rendered: string;
  try {
    rendered = renderConditionalTemplateIfActive(input.source, input.allowedTokens, input.values);
  } catch {
    throw new ConditionalTextConfigurationError(input.field, 'invalid-template');
  }
  if (!rendered.trim()) {
    if (input.emptyResult === 'suppress') return undefined;
    throw new ConditionalTextConfigurationError(input.field, 'rendered-empty');
  }
  if (input.maxLength !== undefined && [...rendered].length > input.maxLength) {
    throw new ConditionalTextConfigurationError(input.field, 'rendered-too-long');
  }
  return rendered;
}

/** Display a readable name when available, retaining legacy literal braces. */
export function renderOptionalNameTemplate(input: {
  source: string;
  name?: string | undefined;
  referenceId: string;
  nameToken: string;
  presenceToken: string;
}): string {
  const candidate = input.name?.trim();
  const name = candidate && candidate !== input.referenceId.trim() ? candidate : undefined;
  const values: Record<string, string | undefined> = {
    [input.nameToken]: name || input.referenceId,
    [input.presenceToken]: name ? 'true' : undefined
  };
  if (conditionalTemplateHasCondition(input.source)) {
    return renderConditionalTemplateIfActive(input.source, Object.keys(values), values);
  }
  return input.source.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (match, token: string) =>
    Object.hasOwn(values, token) ? values[token] ?? '' : match);
}

export function renameConditionalTemplateToken(template: string, oldToken: string, newToken: string): string {
  if (oldToken === newToken) {
    return template;
  }
  assertTemplateToken(newToken);
  const nodes = parseConditionalTemplate(template);
  renameConditionalTemplateNodes(nodes, oldToken, newToken);
  return serializeConditionalTemplateNodes(nodes);
}

export function serializeConditionalTemplateNodes(nodes: ConditionalTemplateNode[]): string {
  return nodes.map((node) => {
    if (node.kind === 'text') return node.value;
    if (node.kind === 'variable') return `{${node.token}}`;
    const falsy = node.hasElse
      ? `{{else}}${serializeConditionalTemplateNodes(node.falsy)}`
      : '';
    return `{{#if ${node.token}}}${serializeConditionalTemplateNodes(node.truthy)}${falsy}{{/if}}`;
  }).join('');
}

export function conditionalTemplateBlock(input: {
  token: string;
  truthySource: string;
  falsySource?: string | undefined;
  hasElse?: boolean | undefined;
}): string {
  assertTemplateToken(input.token);
  parseConditionalTemplate(input.truthySource);
  const hasElse = input.hasElse === true || input.falsySource !== undefined;
  const falsySource = input.falsySource ?? '';
  if (hasElse) parseConditionalTemplate(falsySource);
  return `{{#if ${input.token}}}${input.truthySource}${hasElse ? `{{else}}${falsySource}` : ''}{{/if}}`;
}

export function listConditionalTemplateConditions(template: string): ConditionalTemplateConditionSummary[] {
  const summaries: ConditionalTemplateConditionSummary[] = [];
  collectConditionalTemplateConditions(parseConditionalTemplate(template), [], 0, summaries);
  return summaries;
}

export function updateConditionalTemplateCondition(
  template: string,
  path: ConditionalTemplateConditionPath,
  input: { token: string; truthySource: string; falsySource?: string | undefined; hasElse?: boolean | undefined }
): string {
  assertTemplateToken(input.token);
  const nodes = parseConditionalTemplate(template);
  const condition = conditionalNodeContainerAtPath(nodes, path).condition;
  condition.token = input.token;
  condition.truthy = parseConditionalTemplate(input.truthySource);
  condition.hasElse = input.hasElse === true || input.falsySource !== undefined;
  condition.falsy = condition.hasElse ? parseConditionalTemplate(input.falsySource ?? '') : [];
  return serializeConditionalTemplateNodes(nodes);
}

export function unwrapConditionalTemplateCondition(
  template: string,
  path: ConditionalTemplateConditionPath,
  preserve: 'truthy' | 'falsy' | 'none'
): string {
  const nodes = parseConditionalTemplate(template);
  const { container, index, condition } = conditionalNodeContainerAtPath(nodes, path);
  const replacement = preserve === 'truthy' ? condition.truthy : preserve === 'falsy' ? condition.falsy : [];
  container.splice(index, 1, ...replacement);
  return serializeConditionalTemplateNodes(nodes);
}

function renderConditionalTemplateNodes(
  nodes: ConditionalTemplateNode[],
  valueFor: (token: string) => string | undefined
): string {
  return nodes.map((node) => {
    if (node.kind === 'text') return node.value;
    if (node.kind === 'variable') return valueFor(node.token) ?? '';
    return renderConditionalTemplateNodes(
      (valueFor(node.token) ?? '').length > 0 ? node.truthy : node.falsy,
      valueFor
    );
  }).join('');
}

function visitConditionalTemplateNodes(nodes: ConditionalTemplateNode[], visit: (token: string) => void): void {
  for (const node of nodes) {
    if (node.kind === 'variable') {
      visit(node.token);
    } else if (node.kind === 'condition') {
      visit(node.token);
      visitConditionalTemplateNodes(node.truthy, visit);
      visitConditionalTemplateNodes(node.falsy, visit);
    }
  }
}

function renameConditionalTemplateNodes(nodes: ConditionalTemplateNode[], oldToken: string, newToken: string): void {
  for (const node of nodes) {
    if (node.kind === 'variable' && node.token === oldToken) {
      node.token = newToken;
    } else if (node.kind === 'condition') {
      if (node.token === oldToken) node.token = newToken;
      renameConditionalTemplateNodes(node.truthy, oldToken, newToken);
      renameConditionalTemplateNodes(node.falsy, oldToken, newToken);
    }
  }
}

function collectConditionalTemplateConditions(
  nodes: ConditionalTemplateNode[],
  prefix: ConditionalTemplateConditionPath,
  depth: number,
  summaries: ConditionalTemplateConditionSummary[]
): void {
  nodes.forEach((node, index) => {
    if (node.kind !== 'condition') return;
    const path = [...prefix, { index }];
    summaries.push({
      path,
      depth,
      token: node.token,
      truthySource: serializeConditionalTemplateNodes(node.truthy),
      falsySource: serializeConditionalTemplateNodes(node.falsy),
      hasElse: node.hasElse
    });
    collectConditionalTemplateConditions(node.truthy, [...prefix, { index, branch: 'truthy' }], depth + 1, summaries);
    collectConditionalTemplateConditions(node.falsy, [...prefix, { index, branch: 'falsy' }], depth + 1, summaries);
  });
}

function conditionalNodeContainerAtPath(
  nodes: ConditionalTemplateNode[],
  path: ConditionalTemplateConditionPath
): { container: ConditionalTemplateNode[]; index: number; condition: Extract<ConditionalTemplateNode, { kind: 'condition' }> } {
  if (path.length === 0) throw new Error('Conditional template condition path cannot be empty.');
  let container = nodes;
  for (const [pathIndex, segment] of path.entries()) {
    const node = container[segment.index];
    if (!node || node.kind !== 'condition') {
      throw new Error('Conditional template condition path is stale or invalid.');
    }
    if (pathIndex === path.length - 1) return { container, index: segment.index, condition: node };
    if (!segment.branch) throw new Error('Conditional template condition path is missing a branch.');
    container = node[segment.branch];
  }
  throw new Error('Conditional template condition path is invalid.');
}

function assertTemplateToken(token: string): void {
  if (!VARIABLE_PATTERN.test(token)) throw new Error(`Invalid conditional template token: ${token}`);
}
