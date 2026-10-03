import { describe, expect, it } from 'vitest';
import { parseChoiceReply, renderChoiceReplyError } from '../src/adminBot/flows/choiceParser';

const options = [
  { number: 1, label: 'First option' },
  { number: 2, label: 'Topo & Maré' },
  { number: 3, label: 'Third option' }
];

describe('choice reply parser', () => {
  it.each(['1', '1 2 3', '1,2,3', '1/2/3', '1;2;3', '1|2|3', '1 + 2 + 3', '1 and 2 and 3'])
    ('parses one complete numeric submission: %s', (input) => {
      expect(parseChoiceReply(input, {
        options,
        minSelections: 1,
        maxSelections: 3
      })).toEqual({
        ok: true,
        selections: input === '1' ? [1] : [1, 2, 3]
      });
    });

  it('deduplicates numeric selections', () => {
    expect(parseChoiceReply('1 2 1', { options, maxSelections: 3 })).toEqual({
      ok: true,
      selections: [1, 2]
    });
  });

  it('accepts an exact unique option label with normalized case and whitespace', () => {
    expect(parseChoiceReply('  TOPO   & MARÉ ', { options, maxSelections: 1 })).toEqual({
      ok: true,
      selections: [2]
    });
  });

  it('rejects ambiguous option labels', () => {
    expect(parseChoiceReply('Same', {
      options: [
        { number: 1, label: 'Same' },
        { number: 2, label: 'same' }
      ],
      maxSelections: 1
    })).toEqual({ ok: false, error: { code: 'ambiguous_label' } });
  });

  it('accepts a reply alias without reserving the first numbered option', () => {
    const aliased = [{ number: 1, label: 'New choice' }, { number: 2, label: 'Saved choice', replyAliases: ['='] }];
    expect(parseChoiceReply(' = ', { options: aliased, maxSelections: 1 })).toEqual({ ok: true, selections: [2] });
    expect(parseChoiceReply('1', { options: aliased, maxSelections: 1 })).toEqual({ ok: true, selections: [1] });
    expect(parseChoiceReply('==', { options: aliased, maxSelections: 1 })).toEqual({ ok: false, error: { code: 'unrecognized' } });
  });

  it('rejects a reply alias shared by more than one option', () => {
    expect(parseChoiceReply('=', {
      options: [{ number: 1, label: 'One', replyAliases: ['='] }, { number: 2, label: 'Two', replyAliases: ['='] }]
    })).toEqual({ ok: false, error: { code: 'ambiguous_label' } });
  });

  it('rejects unsupported words instead of retaining legacy all/none commands', () => {
    expect(parseChoiceReply('all', { options, maxSelections: 3 }))
      .toEqual({ ok: false, error: { code: 'unrecognized' } });
    expect(parseChoiceReply('none', { options, maxSelections: 3 }))
      .toEqual({ ok: false, error: { code: 'unrecognized' } });
  });

  it('rejects out-of-range options without discarding the invalid part', () => {
    expect(parseChoiceReply('1 4', { options, maxSelections: 3 })).toEqual({
      ok: false,
      error: { code: 'out_of_range', choices: [4], optionCount: 3 }
    });
  });

  it('enforces min and max selection counts', () => {
    expect(parseChoiceReply('1', { options, minSelections: 2, maxSelections: 3 }))
      .toEqual({ ok: false, error: { code: 'min_selections', count: 2 } });
    expect(parseChoiceReply('1 2 3', { options, minSelections: 1, maxSelections: 2 }))
      .toEqual({ ok: false, error: { code: 'max_selections', count: 2 } });
  });

  it('accepts one exclusive option outside the normal minimum selection count', () => {
    expect(parseChoiceReply('1', {
      options: [
        { number: 1, label: 'Go back', exclusive: true },
        { number: 2, label: 'First option' },
        { number: 3, label: 'Second option' }
      ],
      minSelections: 2,
      maxSelections: 2
    })).toEqual({ ok: true, selections: [1] });
  });

  it('rejects an exclusive option combined with any other selection', () => {
    expect(parseChoiceReply('1 2', {
      options: [
        { number: 1, label: 'Go back', exclusive: true },
        { number: 2, label: 'First option' },
        { number: 3, label: 'Second option' }
      ],
      minSelections: 2,
      maxSelections: 2
    })).toEqual({
      ok: false,
      error: { code: 'exclusive_selection', choice: 1 }
    });
  });

  it('renders localized structured errors', () => {
    const t = (key: string, params?: Record<string, unknown>) => `${key}:${params?.count ?? params?.choice ?? ''}`;
    expect(renderChoiceReplyError({ code: 'out_of_range', choices: [4], optionCount: 3 }, t))
      .toBe('core.flow.choice.outOfRange:3');
    expect(renderChoiceReplyError({ code: 'exclusive_selection', choice: 1 }, t))
      .toBe('core.flow.choice.exclusiveSelection:1');
  });
});
