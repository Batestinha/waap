import { describe, expect, it } from 'vitest';
import type { ControlDescriptor } from '../packages/plugin-sdk/src/controls-types';
import { validateValue } from '../src/platform/operatorConsole/controlCatalog/registry';

const control = (type: ControlDescriptor['schema']['type']) => ({ label: 'What type of event?', schema: { type } }) as unknown as ControlDescriptor;

describe('control values', () => {
  // 12-10: a structured list's shared field saves its owner's localized text whole, not one language as a field edit.
  it('takes an object control as a whole object', () => {
    const text = { $text: { en: 'What type of event?', pt: 'Que atividade vamos fazer?' }, defaultLocale: 'pt' };
    expect(validateValue(control('object'), text)).toEqual(text);
  });
  // A plain string is a localized text's simple form (operatorConsoleContainerRuntime: Community Events' notice template).
  it('takes a plain string for an object control, and refuses an array, a number or null', () => {
    expect(validateValue(control('object'), 'What type of event?')).toBe('What type of event?');
    for (const value of [['a'], 1, null]) {
      expect(() => validateValue(control('object'), value)).toThrow('What type of event? must be a text or an object.');
    }
  });
  it('still checks strings and arrays as before', () => {
    expect(validateValue(control('string'), 'x')).toBe('x');
    expect(() => validateValue(control('string'), { a: 1 })).toThrow();
    expect(validateValue(control('array'), [1])).toEqual([1]);
  });
});
