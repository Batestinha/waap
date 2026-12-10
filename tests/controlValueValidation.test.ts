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
  it('refuses a string, an array or null for an object control', () => {
    for (const value of ['What type of event?', ['a'], null]) {
      expect(() => validateValue(control('object'), value)).toThrow('What type of event? must be an object.');
    }
  });
  it('still checks strings and arrays as before', () => {
    expect(validateValue(control('string'), 'x')).toBe('x');
    expect(() => validateValue(control('string'), { a: 1 })).toThrow();
    expect(validateValue(control('array'), [1])).toEqual([1]);
  });
});
