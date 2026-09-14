/** Typed, deliberately non-executable predicates shared by editors and runtime. */
export type TemplateScalar = string | number | boolean;
export type TemplateComparisonOperator = 'eq' | 'ne' | 'in' | 'not-in' | 'contains' | 'not-contains' | 'starts-with' | 'ends-with' | 'gt' | 'gte' | 'lt' | 'lte';
export type TemplatePredicate =
  | { kind: 'legacy-presence'; token: string }
  | { kind: 'available'; token: string }
  | { kind: 'unavailable'; token: string }
  | { kind: 'compare'; token: string; operator: TemplateComparisonOperator; value: TemplateScalar | TemplateScalar[] }
  | { kind: 'all'; rules: TemplatePredicate[] }
  | { kind: 'any'; rules: TemplatePredicate[] };

export interface TemplateConditionVariable {
  token: string;
  label: string;
  description?: string | undefined;
  valueType?: 'text' | 'number' | 'boolean' | 'enum' | undefined;
  optional?: boolean | undefined;
  options?: Array<{ value: string; label: string }> | undefined;
  unit?: string | undefined;
  sampleValue?: string | undefined;
  conditionSampleValue?: TemplateScalar | undefined;
}

export const TEMPLATE_EXPRESSION_MAX_DEPTH = 16;
export const TEMPLATE_EXPRESSION_MAX_RULES = 128;
const tokenPattern = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const symbols = { eq: '==', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;
const functions = { contains: 'contains', 'not-contains': 'notContains', 'starts-with': 'startsWith', 'ends-with': 'endsWith' } as const;

export function templateComparisonOperators(field: TemplateConditionVariable): TemplateComparisonOperator[] {
  switch (field.valueType ?? 'text') {
    case 'enum': return ['eq', 'ne', 'in', 'not-in'];
    case 'number': return ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'];
    case 'boolean': return ['eq'];
    case 'text': return ['eq', 'ne', 'contains', 'not-contains', 'starts-with', 'ends-with'];
  }
}

export function templatePredicateTokens(predicate: TemplatePredicate): string[] {
  return predicate.kind === 'all' || predicate.kind === 'any'
    ? [...new Set(predicate.rules.flatMap(templatePredicateTokens))]
    : [predicate.token];
}

export function serializeTemplatePredicate(predicate: TemplatePredicate): string {
  if (predicate.kind === 'all' || predicate.kind === 'any') {
    if (!predicate.rules.length) throw new Error('A condition group needs at least one rule.');
    return `(${predicate.rules.map(serializeTemplatePredicate).join(predicate.kind === 'all' ? ' && ' : ' || ')})`;
  }
  if (!tokenPattern.test(predicate.token)) throw new Error('Invalid condition field.');
  if (predicate.kind === 'legacy-presence') return predicate.token;
  if (predicate.kind === 'available' || predicate.kind === 'unavailable') return `${predicate.kind}(${predicate.token})`;
  const literal = JSON.stringify(predicate.value);
  if (predicate.operator in symbols) return `${predicate.token} ${symbols[predicate.operator as keyof typeof symbols]} ${literal}`;
  if (predicate.operator === 'in' || predicate.operator === 'not-in') return `${predicate.token} ${predicate.operator === 'in' ? 'in' : 'notIn'} ${literal}`;
  return `${functions[predicate.operator as keyof typeof functions]}(${predicate.token}, ${literal})`;
}

export function parseTemplatePredicate(source: string): TemplatePredicate {
  if (source.length > 16_384) throw new Error('Condition exceeds the expression limit.');
  const tokens = lex(source);
  let cursor = 0;
  let rules = 0;
  const peek = () => tokens[cursor]?.source;
  const take = (expected?: string) => {
    const token = tokens[cursor++];
    if (!token || (expected !== undefined && token.source !== expected)) throw new Error(`Expected ${expected ?? 'condition value'}.`);
    return token;
  };
  const field = () => {
    const token = take();
    if (token.kind !== 'word' || !tokenPattern.test(token.source)) throw new Error('Expected a condition field.');
    return token.source;
  };
  const scalar = (): TemplateScalar => {
    const token = take();
    if (token.kind === 'literal') return token.value!;
    if (token.source === 'true' || token.source === 'false') return token.source === 'true';
    throw new Error('Expected a quoted string, finite number, or boolean.');
  };
  const atom = (depth: number): TemplatePredicate => {
    if (depth > TEMPLATE_EXPRESSION_MAX_DEPTH || ++rules > TEMPLATE_EXPRESSION_MAX_RULES) throw new Error('Condition is too complex.');
    if (peek() === '(') { take('('); const result = any(depth + 1); take(')'); return result; }
    const first = field();
    if (peek() === '(') {
      take('(');
      const token = field();
      if (first === 'available' || first === 'unavailable') { take(')'); return { kind: first, token }; }
      const operator = Object.entries(functions).find(([, name]) => name === first)?.[0] as keyof typeof functions | undefined;
      if (!operator) throw new Error(`Unknown condition operator ${first}.`);
      take(','); const value = scalar(); take(')');
      return { kind: 'compare', token, operator, value };
    }
    const operator = Object.entries(symbols).find(([, symbol]) => symbol === peek())?.[0] as keyof typeof symbols | undefined;
    if (operator) { take(); return { kind: 'compare', token: first, operator, value: scalar() }; }
    if (peek() === 'in' || peek() === 'notIn') {
      const membership = take().source === 'in' ? 'in' : 'not-in';
      take('['); const values: TemplateScalar[] = [scalar()];
      while (peek() === ',') { take(','); values.push(scalar()); if (values.length > 128) throw new Error('Too many comparison choices.'); }
      take(']'); return { kind: 'compare', token: first, operator: membership, value: values };
    }
    return { kind: 'legacy-presence', token: first };
  };
  const all = (depth: number): TemplatePredicate => {
    const children = [atom(depth)];
    while (peek() === '&&') { take('&&'); children.push(atom(depth)); }
    return children.length === 1 ? children[0]! : { kind: 'all', rules: children };
  };
  const any = (depth: number): TemplatePredicate => {
    const children = [all(depth)];
    while (peek() === '||') { take('||'); children.push(all(depth)); }
    return children.length === 1 ? children[0]! : { kind: 'any', rules: children };
  };
  const result = any(0);
  if (cursor !== tokens.length) throw new Error(`Unexpected condition input ${peek()}.`);
  return result;
}

export function validateTemplatePredicate(predicate: TemplatePredicate, fields: readonly TemplateConditionVariable[]): string[] {
  const metadata = new Map(fields.map(field => [field.token, field]));
  let count = 0;
  const visit = (node: TemplatePredicate, depth: number): string[] => {
    if (depth > TEMPLATE_EXPRESSION_MAX_DEPTH || ++count > TEMPLATE_EXPRESSION_MAX_RULES) return ['Condition is too complex.'];
    if (node.kind === 'all' || node.kind === 'any') return node.rules.length ? node.rules.flatMap(rule => visit(rule, depth + 1)) : ['A condition group needs at least one rule.'];
    const field = metadata.get(node.token);
    if (!field) return [`Unknown condition field {${node.token}}.`];
    if (node.kind !== 'compare') return [];
    if (!templateComparisonOperators(field).includes(node.operator)) return [`${node.operator} is not supported for ${field.label}.`];
    const membership = node.operator === 'in' || node.operator === 'not-in';
    if (membership !== Array.isArray(node.value)) return [`Invalid comparison value for ${field.label}.`];
    const values = Array.isArray(node.value) ? node.value : [node.value];
    if (!values.length || values.length > 128) return ['Choose between one and 128 comparison values.'];
    return values.flatMap(value => {
      const valid = field.valueType === 'number' ? typeof value === 'number' && Number.isFinite(value)
        : field.valueType === 'boolean' ? typeof value === 'boolean'
        : field.valueType === 'enum' ? typeof value === 'string' && field.options?.some(option => option.value === value)
        : typeof value === 'string';
      return valid ? [] : [`Invalid ${field.valueType ?? 'text'} value for ${field.label}.`];
    });
  };
  return visit(predicate, 0);
}

export function evaluateTemplatePredicate(
  predicate: TemplatePredicate,
  values: Readonly<Record<string, TemplateScalar | null | undefined>>,
  displayValues: Readonly<Record<string, string | undefined>> = {}
): boolean {
  if (predicate.kind === 'all') return predicate.rules.every(rule => evaluateTemplatePredicate(rule, values, displayValues));
  if (predicate.kind === 'any') return predicate.rules.some(rule => evaluateTemplatePredicate(rule, values, displayValues));
  if (predicate.kind === 'legacy-presence') return Object.hasOwn(displayValues, predicate.token) && (displayValues[predicate.token] ?? '').length > 0;
  const actual = Object.hasOwn(values, predicate.token) ? values[predicate.token] : undefined;
  const present = actual !== undefined && actual !== null && actual !== '' && (typeof actual !== 'number' || Number.isFinite(actual));
  if (predicate.kind === 'available') return present;
  if (predicate.kind === 'unavailable') return !present;
  if (!present) return false;
  const expected = predicate.value;
  if (predicate.operator === 'in' || predicate.operator === 'not-in') {
    if (!Array.isArray(expected) || !expected.length || expected.some(value => typeof value !== typeof actual)) return false;
    const matched = Array.isArray(expected) && expected.some(value => value === actual);
    return predicate.operator === 'in' ? matched : !matched;
  }
  if (typeof actual !== typeof expected) return false;
  switch (predicate.operator) {
    case 'eq': return actual === expected;
    case 'ne': return actual !== expected;
    case 'gt': return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'gte': return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
    case 'lt': return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
    case 'lte': return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
    case 'contains': return typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected);
    case 'not-contains': return typeof actual === 'string' && typeof expected === 'string' && !actual.includes(expected);
    case 'starts-with': return typeof actual === 'string' && typeof expected === 'string' && actual.startsWith(expected);
    case 'ends-with': return typeof actual === 'string' && typeof expected === 'string' && actual.endsWith(expected);
  }
}

export function renameTemplatePredicate(predicate: TemplatePredicate, oldToken: string, newToken: string): TemplatePredicate {
  if (!tokenPattern.test(newToken)) throw new Error('Invalid condition field.');
  return predicate.kind === 'all' || predicate.kind === 'any'
    ? { ...predicate, rules: predicate.rules.map(rule => renameTemplatePredicate(rule, oldToken, newToken)) }
    : { ...predicate, token: predicate.token === oldToken ? newToken : predicate.token };
}

export function describeTemplatePredicate(predicate: TemplatePredicate, fields: readonly TemplateConditionVariable[]): string {
  if (predicate.kind === 'all' || predicate.kind === 'any') return `(${predicate.rules.map(rule => describeTemplatePredicate(rule, fields)).join(predicate.kind === 'all' ? ' AND ' : ' OR ')})`;
  const field = fields.find(candidate => candidate.token === predicate.token);
  const label = field?.label ?? predicate.token;
  if (predicate.kind === 'legacy-presence') return `${label} has a value`;
  if (predicate.kind === 'available' || predicate.kind === 'unavailable') return `${label} is ${predicate.kind}`;
  const describeValue = (value: TemplateScalar) => field?.options?.find(option => option.value === value)?.label ?? String(value);
  const value = Array.isArray(predicate.value) ? predicate.value.map(describeValue).join(', ') : describeValue(predicate.value);
  return `${label} ${TEMPLATE_OPERATOR_LABELS[predicate.operator]} ${value}`;
}

export const TEMPLATE_OPERATOR_LABELS: Record<TemplateComparisonOperator, string> = {
  eq: 'is', ne: 'is not', in: 'is one of', 'not-in': 'is not one of',
  contains: 'contains', 'not-contains': 'does not contain', 'starts-with': 'starts with', 'ends-with': 'ends with',
  gt: 'is greater than', gte: 'is at least', lt: 'is less than', lte: 'is at most'
};

interface Lexeme { source: string; kind: 'word' | 'literal' | 'symbol'; value?: TemplateScalar }
function lex(source: string): Lexeme[] {
  const tokens: Lexeme[] = [];
  let offset = 0;
  while (offset < source.length) {
    if (/\s/u.test(source[offset]!)) { offset++; continue; }
    const rest = source.slice(offset);
    if (rest[0] === '"') {
      const match = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/u.exec(rest);
      if (!match) throw new Error('Invalid quoted condition value.');
      tokens.push({ source: match[0], kind: 'literal', value: JSON.parse(match[0]) as string }); offset += match[0].length; continue;
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(rest);
    if (number) {
      const value = Number(number[0]); if (!Number.isFinite(value)) throw new Error('Condition numbers must be finite.');
      tokens.push({ source: number[0], kind: 'literal', value }); offset += number[0].length; continue;
    }
    const word = /^[A-Za-z][A-Za-z0-9_-]*/u.exec(rest);
    if (word) { tokens.push({ source: word[0], kind: 'word' }); offset += word[0].length; continue; }
    const symbol = /^(?:&&|\|\||==|!=|>=|<=|[><(),\[\]])/u.exec(rest);
    if (!symbol) throw new Error(`Invalid condition character at ${offset}.`);
    tokens.push({ source: symbol[0], kind: 'symbol' }); offset += symbol[0].length;
  }
  return tokens;
}
