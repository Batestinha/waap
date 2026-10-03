import { describe, expect, it } from 'vitest';
import {
  conditionalTemplateBlock,
  conditionalTemplateHasCondition,
  conditionalTemplateIsActive,
  listConditionalTemplateConditions,
  renderConditionalTemplate,
  renderConditionalTemplateIfActive,
  unwrapConditionalTemplateCondition,
  updateConditionalTemplateCondition,
  validateConditionalTemplate,
  validateConditionalTemplateIfActive,
  validateConditionalTemplateSyntax
} from '../../../src/platform/templates/conditionalTemplate';

describe('shared conditional templates', () => {
  it('renders nested presence branches without parsing inserted values', () => {
    const injected = '{{#if admin}}forged{{else}}safe{{/if}}';
    const template = '{{#if actor}}Hello {actor}{{else}}Hello there{{/if}}';

    expect(renderConditionalTemplate(template, { actor: injected })).toBe(`Hello ${injected}`);
    expect(renderConditionalTemplate(template, {})).toBe('Hello there');
  });

  it('builds, inventories, edits, and unwraps nested conditions', () => {
    const inner = conditionalTemplateBlock({
      token: 'place',
      truthySource: ' in {place}',
      falsySource: ' somewhere'
    });
    const template = conditionalTemplateBlock({
      token: 'startTime',
      truthySource: `at {startTime}${inner}`,
      falsySource: 'time undecided'
    });
    const conditions = listConditionalTemplateConditions(template);

    expect(conditions.map(({ token, depth }) => ({ token, depth }))).toEqual([
      { token: 'startTime', depth: 0 },
      { token: 'place', depth: 1 }
    ]);

    const updated = updateConditionalTemplateCondition(template, conditions[1]!.path, {
      token: 'location',
      truthySource: ' near {location}',
      hasElse: false
    });
    expect(renderConditionalTemplate(updated, { startTime: '17:00', location: 'Sesimbra' }))
      .toBe('at 17:00 near Sesimbra');

    const unwrapped = unwrapConditionalTemplateCondition(
      updated,
      listConditionalTemplateConditions(updated)[0]!.path,
      'falsy'
    );
    expect(unwrapped).toBe('time undecided');
  });

  it('reports malformed and unknown syntax without throwing from validation', () => {
    expect(validateConditionalTemplate('{{#if missing}}x', ['known'])).toEqual([
      expect.objectContaining({ message: expect.stringContaining('unclosed') })
    ]);
    expect(validateConditionalTemplate('{{#if missing}}x{{/if}}', ['known'])).toEqual([
      { message: 'unknown template variable {missing}' }
    ]);
    expect(validateConditionalTemplateSyntax('{missing}')).toEqual([]);
  });

  it('keeps legacy prose literal until a declared token or condition activates the dialect', () => {
    expect(conditionalTemplateHasCondition('Hello {actor}.')).toBe(false);
    expect(conditionalTemplateHasCondition('{{#if actor}}Hello.{{/if}}')).toBe(true);
    expect(conditionalTemplateIsActive('A literal {keepsake}.', ['actor'])).toBe(false);
    expect(validateConditionalTemplateIfActive('A literal {keepsake}.', ['actor'])).toEqual([]);
    expect(renderConditionalTemplateIfActive('A literal {keepsake}.', ['actor'], { actor: 'Diogo' }))
      .toBe('A literal {keepsake}.');
    expect(renderConditionalTemplateIfActive('Hello {actor}.', ['actor'], { actor: 'Diogo' }))
      .toBe('Hello Diogo.');
    expect(renderConditionalTemplateIfActive('{{#if actor}}Hello {actor}.{{/if}}', ['actor'], {}))
      .toBe('');
    expect(() => renderConditionalTemplateIfActive(
      '{{#if actor}}Hello {typo}.{{/if}}',
      ['actor'],
      { actor: 'Diogo' }
    )).toThrow('unknown template variable {typo}');
  });
});
