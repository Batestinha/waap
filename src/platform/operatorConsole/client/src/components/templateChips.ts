/**
 * 12-09: template text shown as chips. A template is cut into pieces that keep their exact source, so joining the
 * pieces always gives the text back byte for byte: plain text, `{variable}`, `{{mention …}}`, and whole top-level
 * `{{#if …}}…{{/if}}` blocks. Anything that does not read as a valid piece stays plain text, visible and fixable.
 */
import {
  describeTemplatePredicate, listValueTemplateConditions, parseValueTemplate, templateDirectiveEnd,
  type TemplateConditionVariable
} from '../../../../templates/conditionalTemplate';

export type TemplateChipSegment =
  | { kind: 'text'; source: string }
  | { kind: 'variable'; source: string; token: string }
  | { kind: 'mention'; source: string }
  | { kind: 'condition'; source: string };

const tokenPattern = /^[A-Za-z][A-Za-z0-9_-]*$/u;

function directiveAt(source: string, start: number): { end: number; directive: string } | undefined {
  try {
    const end = templateDirectiveEnd(source, start);
    return { end: end + 2, directive: source.slice(start + 2, end).trim() };
  } catch { return undefined; }
}

/** The end of the `{{/if}}` closing the `{{#if}}` at `start`, or undefined. */
function conditionEnd(source: string, start: number): number | undefined {
  let depth = 0;
  for (let offset = start; offset < source.length;) {
    const next = source.indexOf('{{', offset);
    if (next < 0) return undefined;
    const found = directiveAt(source, next);
    if (!found) return undefined;
    if (/^#if\s/u.test(found.directive)) depth++;
    else if (found.directive === '/if' && --depth === 0) return found.end;
    offset = found.end;
  }
  return undefined;
}

export function templateChipSegments(source: string): TemplateChipSegment[] {
  const segments: TemplateChipSegment[] = [];
  const text = (value: string) => {
    if (!value) return;
    const last = segments.at(-1);
    if (last?.kind === 'text') last.source += value; else segments.push({ kind: 'text', source: value });
  };
  let offset = 0;
  while (offset < source.length) {
    if (source.startsWith('{{', offset)) {
      const found = directiveAt(source, offset);
      if (!found) { text(source.slice(offset)); break; }
      let end = found.end;
      let kind: TemplateChipSegment['kind'] = 'text';
      if (/^#if\s/u.test(found.directive)) {
        const close = conditionEnd(source, offset);
        if (close !== undefined) { end = close; kind = 'condition'; }
      } else if (/^mention\s/u.test(found.directive)) kind = 'mention';
      const piece = source.slice(offset, end);
      if (kind !== 'text') {
        try { parseValueTemplate(piece); } catch { kind = 'text'; }
      }
      if (kind === 'text') text(piece); else segments.push({ kind, source: piece } as TemplateChipSegment);
      offset = end;
    } else if (source[offset] === '{') {
      const end = source.indexOf('}', offset + 1);
      const token = end < 0 ? '' : source.slice(offset + 1, end);
      if (end > 0 && tokenPattern.test(token)) { segments.push({ kind: 'variable', source: source.slice(offset, end + 1), token }); offset = end + 1; }
      else { text('{'); offset++; }
    } else {
      const next = source.indexOf('{', offset);
      const end = next < 0 ? source.length : next;
      text(source.slice(offset, end)); offset = end;
    }
  }
  return segments;
}

const clip = (value: string, max = 32) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** A branch's text with variables as their labels, for a condition chip. */
function branchText(source: string, label: (token: string) => string): string {
  return templateChipSegments(source).map((segment) => segment.kind === 'variable' ? label(segment.token)
    : segment.kind === 'condition' ? '…' : segment.kind === 'mention' ? '@…' : segment.source).join('').replace(/\s+/gu, ' ').trim();
}

/** "a | em · if What type of event? is Travel": what a condition chip shows. */
export function describeConditionChip(block: string, variables: readonly TemplateConditionVariable[]): string {
  const label = (token: string) => variables.find((variable) => variable.token === token)?.label ?? token;
  try {
    const condition = listValueTemplateConditions(block).find((entry) => entry.depth === 0);
    if (!condition) return block;
    const truthy = clip(branchText(condition.truthySource, label)) || '(nothing)';
    const falsy = condition.hasElse ? clip(branchText(condition.falsySource, label)) || '(nothing)' : '';
    const when = describeTemplatePredicate(condition.predicate, variables).replace(/^\((.*)\)$/su, '$1');
    return `${truthy}${condition.hasElse ? ` | ${falsy}` : ''} · if ${clip(when, 60)}`;
  } catch { return block; }
}
