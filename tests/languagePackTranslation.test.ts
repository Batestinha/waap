import { describe, expect, it } from 'vitest';
import {
  buildTranslationEntry,
  validateTranslatedValue
} from '../src/platform/i18n/languagePackTranslation';

describe('language pack translation placeholders', () => {
  it('protects conditional template directives alongside ordinary variables', () => {
    const entry = buildTranslationEntry({
      namespace: 'official.community-events',
      key: 'profile.example.poll.titleTemplate',
      source: '{{#if startTime}}At {startTime}{{else}}Time undecided{{/if}}'
    });

    expect(entry.placeholders).toEqual([
      '{{#if startTime}}',
      '{startTime}',
      '{{else}}',
      '{{/if}}'
    ]);
    expect(entry.slashCommands).toEqual([]);
    expect(validateTranslatedValue(
      entry,
      '{{#if startTime}}Às {startTime}{{else}}Hora por decidir{{/if}}'
    )).toEqual([]);
    expect(validateTranslatedValue(
      entry,
      '{{#if startTime}}Às {startTime}{{/if}}'
    )).toEqual(expect.arrayContaining([
      expect.stringContaining('placeholder token(s) {{else}}')
    ]));
  });
});
