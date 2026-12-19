import { Children, type ComponentProps, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PollOptions } from './PollOptions';

vi.mock('#ui', () => ({ Input: 'input', Space: 'div' }));

function fields(value: string[], onChange = vi.fn()) {
  return Children.toArray(PollOptions({ value, onChange }).props.children) as ReactElement<ComponentProps<'input'>>[];
}

describe('poll options', () => {
  it('keeps typed options immediately and moves focus on Enter without submitting', () => {
    const onChange = vi.fn();
    const [first] = fields([], onChange);
    first!.props.onChange!({ target: { value: 'Sim' } } as never);
    expect(onChange).toHaveBeenLastCalledWith(['Sim']);

    const [filled, second] = fields(['Sim'], onChange);
    const focus = vi.fn();
    const preventDefault = vi.fn();
    filled!.props.onKeyDown!({
      key: 'Enter', nativeEvent: { isComposing: false }, preventDefault,
      currentTarget: { closest: () => ({ querySelectorAll: () => [{}, { focus }] }) }
    } as never);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(second!.props.value).toBe('');
    second!.props.onChange!({ target: { value: 'Não' } } as never);
    expect(onChange).toHaveBeenLastCalledWith(['Sim', 'Não']);
    expect(fields(['Sim', 'Não']).map(field => field.props.value)).toEqual(['Sim', 'Não', '']);
  });

  it('has at most 12 rows and removes a cleared last option', () => {
    const value = Array.from({ length: 12 }, (_, index) => String(index + 1));
    const onChange = vi.fn();
    const rows = fields(value, onChange);
    expect(rows).toHaveLength(12);
    rows.at(-1)!.props.onChange!({ target: { value: '' } } as never);
    expect(onChange).toHaveBeenLastCalledWith(value.slice(0, -1));
  });
});
