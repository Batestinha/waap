import { describe, expect, it, vi } from 'vitest';
import {
  parseTemplatePredicate, serializeTemplatePredicate, evaluateTemplatePredicate, validateTemplatePredicate,
  renderConditionalTemplate, renderValueTemplate, renderValueTemplateText, validateValueTemplate,
  listValueTemplateConditions, updateValueTemplateCondition, renameValueTemplateToken,
  previewTemplateFragment, resolveTemplateMentions, paginateResolvedTemplate,
  type ValueTemplateDefinition
} from '../packages/plugin-sdk/src/templates';

const definition: ValueTemplateDefinition = {
  variables: [
    { token: 'ballotDelivery', label: 'Ballot delivery', valueType: 'enum', options: [{ value: 'private', label: 'Private' }, { value: 'group', label: 'Group' }] },
    { token: 'count', label: 'Vote count', valueType: 'number' },
    { token: 'open', label: 'Open', valueType: 'boolean' },
    { token: 'notice', label: 'Delivery notice', optional: true },
    { token: 'nested', label: 'Nested text' }
  ],
  mentions: { people: true, groups: true, all: true, targets: [{ id: 'eligibleVoters', label: 'Eligible voters' }] },
  allowDefault: true
};
describe('typed conditional templates', () => {
  it('compares raw choices independently of translated labels and preserves legacy presence', () => {
    const context = { displayValues: { ballotDelivery: 'Privado' }, conditionValues: { ballotDelivery: 'private' } };
    expect(renderValueTemplateText('{{#if ballotDelivery == "private"}}DM{{else}}Group{{/if}}', definition, context)).toBe('DM');
    expect(renderValueTemplateText('{{#if ballotDelivery}}Present{{/if}}', definition, context)).toBe('Present');
    expect(renderConditionalTemplate('{{#if ballotDelivery}}Present{{/if}}', context.displayValues)).toBe('Present');
  });
  it('treats false and zero as available without coercion, including negative comparisons', () => {
    for (const value of [false, 0]) expect(evaluateTemplatePredicate(parseTemplatePredicate('available(count)'), { count: value })).toBe(true);
    for (const value of [undefined, null, '', NaN]) {
      for (const source of ['count != 1', 'count > 0', 'count notIn [1,2]']) expect(evaluateTemplatePredicate(parseTemplatePredicate(source), { count: value })).toBe(false);
    }
    expect(evaluateTemplatePredicate(parseTemplatePredicate('count == 0'), { count: '0' })).toBe(false);
    expect(evaluateTemplatePredicate(parseTemplatePredicate('count notIn [1,2]'), { count: '3' })).toBe(false);
    expect(evaluateTemplatePredicate(parseTemplatePredicate('open == false'), { open: false })).toBe(true);
  });
  it('round-trips nested ALL/ANY, escaped strings and membership', () => {
    const source = '(ballotDelivery in ["private","group"] && (count >= 0 || contains(notice, "a\\\"}}b")))';
    const predicate = parseTemplatePredicate(source);
    expect(parseTemplatePredicate(serializeTemplatePredicate(predicate))).toEqual(predicate);
    expect(validateTemplatePredicate(predicate, definition.variables)).toEqual([]);
    expect(renderValueTemplateText(`{{#if ${source}}}yes{{else}}no{{/if}}`, definition, { displayValues: {}, conditionValues: { ballotDelivery: 'private', count: 0 } })).toBe('yes');
  });
  it('rejects unsupported operators, values, executable input and excessive depth', () => {
    for (const source of ['count == "0"', 'open != true', 'ballotDelivery == "unknown"', 'contains(count, "2")']) {
      expect(validateTemplatePredicate(parseTemplatePredicate(source), definition.variables).length).toBeGreaterThan(0);
    }
    for (const source of ['count = 0', 'count.constructor()', 'count == Infinity', 'count == 1; process.exit()', '('.repeat(20) + 'count' + ')'.repeat(20)]) expect(() => parseTemplatePredicate(source)).toThrow();
  });
  it('edits and renames nested predicates without touching string literals or mention IDs', () => {
    const source = '{{#if count > 1}}{{#if notice == "count"}}{count}{{mention target "eligibleVoters"}}{{/if}}{{/if}}';
    const conditions = listValueTemplateConditions(source);
    expect(conditions).toHaveLength(2);
    const updated = updateValueTemplateCondition(source, conditions[1]!.path, { predicate: parseTemplatePredicate('notice == "count"'), truthySource: 'Changed {count}', hasElse: true, falsySource: 'Otherwise' });
    expect(renameValueTemplateToken(updated, 'count', 'total')).toContain('notice == "count"');
    expect(renameValueTemplateToken(updated, 'count', 'total')).toContain('{total}');
    expect(renameValueTemplateToken(source, 'count', 'total')).toContain('{{mention target "eligibleVoters"}}');
  });
  it('validates mention capabilities and defaults even in hidden branches', () => {
    expect(validateValueTemplate('{{#if open}}{{mention all}}{{/if}}', { ...definition, mentions: undefined })).not.toEqual([]);
    expect(() => renderValueTemplateText('{{default}}', definition, { displayValues: {}, defaultSource: '{{default}}' })).toThrow();
    expect(renderValueTemplateText('{{default}}', definition, { displayValues: { notice: 'Olá' }, defaultSource: '{notice}' })).toBe('Olá');
  });
});

describe('mention fragment delivery', () => {
  it('never resolves hidden branches; retains nested mention fragments', async () => {
    const nested = renderValueTemplate('{{mention person "person-1" "Alice"}}', definition, { displayValues: {} });
    const fragment = renderValueTemplate('{{#if open == true}}{{mention all}}{{else}}Hi {nested}{{/if}}', definition, { displayValues: { nested }, conditionValues: { open: false } });
    expect(previewTemplateFragment(fragment)).toBe('Hi @Alice');
    const resolve = vi.fn(async () => [{ text: '@123', mentionedWids: ['123@s.whatsapp.net'] }]);
    const segments = await resolveTemplateMentions(fragment, { chatId: '456@g.us', resolve });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(paginateResolvedTemplate(segments)).toEqual([{ text: 'Hi @123', mentionedWids: ['123@s.whatsapp.net'] }]);
  });
  it('paginates with page-local person, all and native group metadata', async () => {
    const fragment = renderValueTemplate('1234567890{{mention all}}  {{mention group "g" "People"}}', definition, { displayValues: {} });
    const segments = await resolveTemplateMentions(fragment, { chatId: '456@g.us', resolve: async () => [{ text: '@People', groupMentions: [{ groupJid: '789@g.us', groupSubject: 'People' }] }] });
    expect(paginateResolvedTemplate(segments, 10)).toEqual([
      { text: '1234567890' }, { text: '@all  ', mentionAll: true }, { text: '@People', groupMentions: [{ groupJid: '789@g.us', groupSubject: 'People' }] }
    ]);
    await expect(resolveTemplateMentions(fragment, { chatId: '123@c.us', resolve: async () => [] })).rejects.toThrow('group destination');
  });
  it('fails unavailable fixed identities and permits an empty dynamic electorate', async () => {
    const fixed = renderValueTemplate('{{mention person "missing"}}', definition, { displayValues: {} });
    await expect(resolveTemplateMentions(fixed, { chatId: '456@g.us', resolve: async () => [] })).rejects.toThrow('unavailable');
    const dynamic = renderValueTemplate('{{mention target "eligibleVoters"}}', definition, { displayValues: {} });
    expect(await resolveTemplateMentions(dynamic, { chatId: '456@g.us', resolve: async () => [] })).toEqual([]);
  });
});
