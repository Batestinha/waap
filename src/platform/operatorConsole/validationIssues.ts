/**
 * 12-09: a refused settings save says what is wrong and where. A Zod error's message is the JSON of its issues, which
 * the console used to show as is; some plugins also caught their own Zod error and re-added it as ONE issue whose
 * message is that JSON (Event Manager up to 0.48.0), so the operator saw JSON inside JSON. These helpers turn either
 * into plain issues with paths from the configuration root.
 */
export interface ValidationIssue { path: Array<string | number>; message: string }

const MAX_ISSUES = 50;
const MAX_NESTING = 4;

function rawIssues(value: unknown): unknown[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const issues = (value as { issues?: unknown }).issues;
  return Array.isArray(issues) ? issues : undefined;
}

function issuePath(value: unknown): Array<string | number> {
  return Array.isArray(value) ? value.filter((part): part is string | number => typeof part === 'string' || typeof part === 'number') : [];
}

/** A message that is itself a JSON list of issues (a re-wrapped Zod error), or undefined. */
function nestedIssues(message: string): unknown[] | undefined {
  const trimmed = message.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) && parsed.every((entry) => entry && typeof entry === 'object' && typeof (entry as { message?: unknown }).message === 'string')
      ? parsed : undefined;
  } catch { return undefined; }
}

function flatten(issues: readonly unknown[], prefix: Array<string | number>, depth: number, out: ValidationIssue[]): void {
  for (const raw of issues) {
    if (out.length >= MAX_ISSUES) return;
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as { path?: unknown; message?: unknown };
    const path = [...prefix, ...issuePath(entry.path)];
    const message = typeof entry.message === 'string' ? entry.message : 'Invalid value.';
    const nested = depth < MAX_NESTING ? nestedIssues(message) : undefined;
    if (nested) flatten(nested, path, depth + 1, out);
    else out.push({ path, message });
  }
}

/**
 * The issues of a validation error (a Zod error from any copy of Zod, or an error whose message is a JSON issue list),
 * flattened and de-duplicated; undefined when the error is not a validation error.
 */
export function flattenValidationIssues(error: unknown): ValidationIssue[] | undefined {
  let issues = rawIssues(error);
  if (!issues && error instanceof Error) issues = nestedIssues(error.message);
  if (!issues) return undefined;
  const out: ValidationIssue[] = [];
  flatten(issues, [], 0, out);
  if (!out.length) return undefined;
  const seen = new Set<string>();
  return out.filter((issue) => {
    const key = JSON.stringify([issue.path, issue.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** One line for an alert or a toast: the first issue, and how many more there are. */
export function validationIssuesSummary(issues: readonly ValidationIssue[]): string {
  if (!issues.length) return 'These settings could not be saved.';
  const rest = issues.length - 1;
  return `${issues[0]!.message}${rest ? ` (and ${rest} more)` : ''}`;
}
