import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.resolve(__dirname, '../src/platform/operatorConsole/client/src/styles.css'), 'utf8').replace(/\/\*[^]*?\*\//gu, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(match => ({ selectors: match[1]!.split(',').map(part => part.trim()), body: match[2]! }));
// Wrapping is inherited: on one of these it reaches every label, table and button inside.
const container = /(^|[\s>])(html|body|\*|#root|main|section|table|tr|td|th|dt|label|button|\.m-page|\.full-width|\[data-ui="(?:card|card-body|drawer-body|modal-body|space|space-item|tabs|tabs-content|form|form-item|form-item-label|table|table-cell|collapse|list|list-item|layout|layout-content|descriptions|descriptions-view|descriptions-item-label|tabs-tab)"\])$/u;

describe('words in the operator console', () => {
  it('never lets a container or label break words to shrink', () => {
    const offending = rules.filter(rule => /overflow-wrap:\s*anywhere|word-break:\s*break-(word|all)|line-break:\s*anywhere/u.test(rule.body))
      .flatMap(rule => rule.selectors).filter(selector => container.test(selector));
    expect(offending).toEqual([]);
  });
  it('never uses the word-break values that shrink columns to letters', () => {
    expect(rules.filter(rule => /word-break:\s*break-(word|all)/u.test(rule.body)).flatMap(rule => rule.selectors)).toEqual([]);
  });
  it('keeps the labels of a description list in whole words', () => {
    expect(rules.some(rule => rule.selectors.includes('[data-ui=descriptions-label]') && /word-break:\s*normal/u.test(rule.body))).toBe(true);
  });
});
