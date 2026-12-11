import { describe, expect, it } from 'vitest';
import { parseTextCapabilities, textPathKey } from './GenericConfiguredMessagesBuilder';

describe('generic.configured-messages.v1 capabilities (Core API 0.3.51)', () => {
  it('keeps well-formed texts and drops malformed parts', () => {
    const parsed = parseTextCapabilities({ locale: 'pt-PT', texts: [
      { path: ['eventProfiles', 0, 'questions', 1, 'prompt', '$text'], variables: [{ token: 'date', label: 'Date' }, { token: 7 }],
        mentions: { people: true }, dialect: 'conditional-values-v2', activation: 'when-used', maxLength: 1000 },
      { path: [], variables: [] },
      { path: ['x', '$text'], variables: [], dialect: 'unknown', activation: 'sometimes', maxLength: -1 }
    ] });
    expect(parsed.locale).toBe('pt-PT');
    expect(parsed.texts).toEqual([
      { path: ['eventProfiles', 0, 'questions', 1, 'prompt', '$text'], variables: [{ token: 'date', label: 'Date' }],
        mentions: { people: true }, dialect: 'conditional-values-v2', activation: 'when-used', maxLength: 1000 },
      { path: ['x', '$text'], variables: [] }
    ]);
    expect(parseTextCapabilities(null)).toEqual({ texts: [] });
  });

  it('preserves the inferred parent hint, scoped labels and typed provider samples', () => {
    const entry = { path: ['profiles',0,'questions',1,'parent'], placeholder: 'From Region', hideEmptyPicker: true,
      choicePreview: { labels: ['Porto fixture'], scope: 'Norte', more: false },
      variables: [{ token: 'roof', label: 'Roof', valueType: 'boolean', conditionSampleValue: false },
        { token: 'height', label: 'Height', valueType: 'number', conditionSampleValue: 0 }] };
    expect(parseTextCapabilities({ texts: [entry] }).texts[0]).toEqual(entry);
  });

  it('matches a text by its path whether indexes arrive as numbers or strings', () => {
    expect(textPathKey(['eventProfiles', 0, 'label', '$text'])).toBe(textPathKey(['eventProfiles', '0', 'label', '$text']));
    expect(textPathKey(['a', 1])).not.toBe(textPathKey(['a', 2]));
  });
});
