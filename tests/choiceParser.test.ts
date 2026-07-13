import { describe, expect, it } from 'vitest';
import { parseNumberedChoices } from '../src/adminBot/flows/choiceParser';

const t = (key: string, params?: Record<string, unknown>) => {
  if (key === 'core.flow.choice.invalidTokens') return `Invalid choice token(s): ${params?.tokens}.`;
  if (key === 'core.flow.choice.outOfRange') return `Out-of-range choice(s): ${params?.choices}.`;
  if (key === 'core.flow.choice.minSelections') return `Select at least ${params?.count} option(s).`;
  if (key === 'core.flow.choice.maxSelections') return `Select at most ${params?.count} option(s).`;
  return key;
};

describe('choice parser', () => {
  it.each(['1', '1 2 3', '1,2,3', '1.2.3', '1/2/3', '1;2;3', '1|2|3', '1 + 2 + 3', '1 and 2 and 3'])(
    'parses %s',
    (input) => {
      const parsed = parseNumberedChoices(input, { optionCount: 3, t, minSelections: 1, maxSelections: 3 });
      expect(parsed).toEqual({ ok: true, kind: 'selection', selections: input === '1' ? [1] : [1, 2, 3] });
    }
  );

  it('expands ranges and deduplicates selections', () => {
    expect(parseNumberedChoices('1-3 2', { optionCount: 5, t, maxSelections: 5 })).toEqual({
      ok: true,
      kind: 'selection',
      selections: [1, 2, 3]
    });
  });

  it.each(['all', 'none'] as const)('parses %s command', (command) => {
    expect(parseNumberedChoices(command, { optionCount: 3, t })).toEqual({ ok: true, kind: 'command', command });
  });

  it.each(['/cancel', '/stop'] as const)('parses %s as cancel command', (command) => {
    expect(parseNumberedChoices(command, { optionCount: 3, t })).toEqual({ ok: true, kind: 'command', command: 'cancel' });
  });

  it.each(['cancel', 'back'] as const)('rejects %s as a bare control word', (command) => {
    expect(parseNumberedChoices(command, { optionCount: 3, t })).toEqual({
      ok: false,
      kind: 'error',
      errors: [`Invalid choice token(s): ${command}.`]
    });
  });

  it('rejects out-of-range options', () => {
    const parsed = parseNumberedChoices('4', { optionCount: 3, t });
    expect(parsed.ok).toBe(false);
  });

  it('enforces min and max selection counts', () => {
    expect(parseNumberedChoices('1', { optionCount: 3, t, minSelections: 2 }).ok).toBe(false);
    expect(parseNumberedChoices('1 2 3', { optionCount: 3, t, maxSelections: 2 }).ok).toBe(false);
  });
});
