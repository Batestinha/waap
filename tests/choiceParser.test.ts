import { describe, expect, it } from 'vitest';
import { parseNumberedChoices } from '../src/adminBot/flows/choiceParser';

describe('choice parser', () => {
  it.each(['1', '1 2 3', '1,2,3', '1.2.3', '1/2/3', '1;2;3', '1|2|3', '1 + 2 + 3', '1 and 2 and 3'])(
    'parses %s',
    (input) => {
      const parsed = parseNumberedChoices(input, { optionCount: 3, minSelections: 1, maxSelections: 3 });
      expect(parsed).toEqual({ ok: true, kind: 'selection', selections: input === '1' ? [1] : [1, 2, 3] });
    }
  );

  it('expands ranges and deduplicates selections', () => {
    expect(parseNumberedChoices('1-3 2', { optionCount: 5, maxSelections: 5 })).toEqual({
      ok: true,
      kind: 'selection',
      selections: [1, 2, 3]
    });
  });

  it.each(['all', 'none', 'back', 'cancel'] as const)('parses %s command', (command) => {
    expect(parseNumberedChoices(command, { optionCount: 3 })).toEqual({ ok: true, kind: 'command', command });
  });

  it('rejects out-of-range options', () => {
    const parsed = parseNumberedChoices('4', { optionCount: 3 });
    expect(parsed.ok).toBe(false);
  });

  it('enforces min and max selection counts', () => {
    expect(parseNumberedChoices('1', { optionCount: 3, minSelections: 2 }).ok).toBe(false);
    expect(parseNumberedChoices('1 2 3', { optionCount: 3, maxSelections: 2 }).ok).toBe(false);
  });
});
