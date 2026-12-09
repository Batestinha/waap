import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseStructuredListLayout } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { ApiError } from '../../api/client';
import { ValueTemplateBuilder, TemplateSampleContext } from '../../components/ValueTemplateBuilder';
import { refusedIssues } from './StructuredListEditor';
import { capabilityKey, type Capabilities, type Item } from './model';
import { PreviewBlocks } from './previews';
import { applyPlan, planRemoval, rowListPath } from './safeDelete';
import { previewSource } from './timeline';

const question = { idPath: 'key', labelPath: 'prompt', noun: 'Question', newItem: { key: '', prompt: '' }, provides: { variable: 'key' },
  fields: [{ path: 'prompt', label: 'Prompt', kind: 'template' }, { path: 'askWhen', label: 'Ask only when', kind: 'condition' },
    { path: 'choices', label: 'Choices', kind: 'list', item: { idPath: 'id', labelPath: 'label', noun: 'Choice', newItem: { id: '', label: '' }, provides: { option: 'id' },
      fields: [{ path: 'label', label: 'Label', kind: 'text' }] } }] };
const parsed = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
  view: { kind: 'timeline', stages: [
    { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question },
      { path: 'dateKey', label: 'Date', kind: 'select', optionsFrom: { list: 'questions', value: 'key' } }], steps: { list: 'questions' } },
    { id: 'poll', title: 'Poll', fields: [{ path: 'title', label: 'Title', kind: 'template' }] }] } }, ['layout']);
if (!parsed.ok) throw new Error(parsed.reason);
const layout = parsed.layout;
const profile = (): Item => ({ id: 'p', label: 'P', dateKey: 'date', title: '{style} {{#if style == "Travel"}}a{{else}}em{{/if}} {place}', questions: [
  { key: 'style', prompt: 'Tipo?', askWhen: '', choices: [{ id: 'Hike', label: 'Caminhada' }, { id: 'Travel', label: 'Viagem' }] },
  { key: 'date', prompt: 'Quando?', askWhen: '' },
  { key: 'place', prompt: 'Onde?', askWhen: 'style == "Travel"' },
  { key: 'bus', prompt: 'Autocarro em {place}?', askWhen: 'available(place)' }] });
const questions = (item: Item) => item.questions as Item[];

beforeAll(() => vi.stubGlobal('React', React));
afterAll(() => vi.unstubAllGlobals());

describe('removing a choice or a question (12-09 safe delete)', () => {
  it('rewrites the texts, then applies the operator\'s choice for a condition that could never hold', () => {
    const item = profile();
    const request = { listPath: ['questions', 0, 'choices'], index: 1, row: (questions(item)[0]!.choices as Item[])[1]!, item: question.fields[2]!.item as never,
      parentRow: questions(item)[0]!, parentItem: question as never };
    const plan = planRemoval(request, layout, item, 0, 'list', 'pt-PT', undefined);
    expect(plan.uses.map((use) => [use.site.field.path, use.alwaysFalse ?? false])).toEqual([['askWhen', true], ['title', false]]);
    const key = capabilityKey(plan.uses[0]!.site.dataPath);
    const kept = applyPlan(item, plan, new Map([[key, 'always']]), layout, 0, 'list');
    expect(kept.title).toBe('{style} em {place}');
    expect(questions(kept).map((row) => [row.key, row.askWhen])).toEqual([['style', ''], ['date', ''], ['place', ''], ['bus', 'available(place)']]);
    expect(questions(kept)[0]!.choices).toEqual([{ id: 'Hike', label: 'Caminhada' }]);
    const dropped = applyPlan(item, plan, new Map([[key, 'remove-row']]), layout, 0, 'list');
    expect(questions(dropped).map((row) => row.key)).toEqual(['style', 'date', 'bus']);
    expect(questions(dropped)[0]!.choices).toEqual([{ id: 'Hike', label: 'Caminhada' }]);
  });

  it('takes a removed question out of texts and conditions, and holds while a select points at it', () => {
    const item = profile();
    const place = planRemoval({ listPath: ['questions'], index: 2, row: questions(item)[2]!, item: question as never, parentRow: item, listName: 'questions' },
      layout, item, 0, 'list', 'pt-PT', undefined);
    expect(place.uses.map((use) => [use.kind, use.site.dataPath.slice(2).join('.')])).toEqual([
      ['text', 'questions.3.prompt'], ['condition', 'questions.3.askWhen'], ['text', 'title']]);
    const next = applyPlan(item, place, new Map(), layout, 0, 'list');
    expect(questions(next).map((row) => row.key)).toEqual(['style', 'date', 'bus']);
    expect(questions(next)[2]).toMatchObject({ prompt: 'Autocarro em ?' });
    expect(next.title).toBe('{style} {{#if style == "Travel"}}a{{else}}em{{/if}} ');
    const date = planRemoval({ listPath: ['questions'], index: 1, row: questions(item)[1]!, item: question as never, parentRow: item, listName: 'questions' },
      layout, item, 0, 'list', 'pt-PT', undefined);
    expect(date.uses.map((use) => use.kind)).toEqual(['select']);
  });

  it('names nested lists by their path from the item', () => {
    const sites = planRemoval({ listPath: ['questions'], index: 0, row: questions(profile())[0]!, item: question as never, parentRow: profile(), listName: 'questions' },
      layout, profile(), 0, 'list', 'pt-PT', undefined).uses;
    expect(rowListPath(sites[0]!.site.rows)).toEqual(['questions']);
  });
});

describe('refused saves read as issues', () => {
  it('uses the server issues, and unwraps an older server\'s JSON message', () => {
    expect(refusedIssues(new ApiError('x', 400, { error: 'x', issues: [{ path: ['a', 0], message: 'Bad' }] }))).toEqual([{ path: ['a', 0], message: 'Bad' }]);
    const wrapped = JSON.stringify([{ path: [], message: JSON.stringify([{ path: ['list', 0, 'title'], message: '"Travel" is not a choice' }]) }]);
    expect(refusedIssues(new ApiError(wrapped, 400, { error: wrapped }))).toEqual([{ path: ['list', 0, 'title'], message: '"Travel" is not a choice' }]);
    expect(refusedIssues(new Error('Plugin is busy'))).toEqual([]);
  });
});

describe('previews with the sample event', () => {
  const variables = [{ token: 'style', label: 'Tipo?', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Caminhada' }, { value: 'Travel', label: 'Viagem' }] },
    { token: 'place', label: 'Onde?', sampleValue: 'Sintra', optional: true }];
  const caps: Capabilities = new Map([[capabilityKey(['list', 0, 'title', '$text']), { path: [], variables, dialect: 'conditional-values-v2' }]]);
  it('renders a poll, a group and a member reply as WhatsApp would show them', () => {
    const item = { ...profile(), options: [{ label: 'Vou' }, { label: 'Não vou' }], multi: true };
    const html = renderToStaticMarkup(<PreviewBlocks source={previewSource(item, ['list', 0], caps, variables, { style: { value: 'Travel', available: true } })}
      blocks={[{ kind: 'poll', question: 'title', options: { list: 'options', label: 'label' }, multiple: 'multi' }, { kind: 'group', name: 'title' }, { kind: 'note', text: 'Profile {label}, date from {dateKey}, {missing}' }]} />);
    expect(html).toContain('Viagem a Sintra');
    expect(html).toContain('Select one or more');
    expect(html).toContain('Não vou');
    expect(html).toContain('15 / 255 characters · WhatsApp poll question');
    expect(html).toContain('15 / 100 characters · WhatsApp group name');
    expect(html).toContain('Profile P, date from date, …');
    const step = renderToStaticMarkup(<PreviewBlocks source={previewSource(questions(item)[0]!, ['list', 0, 'questions', 0], caps, variables, { style: { value: 'Hike', available: true } }, 'style')}
      blocks={[{ kind: 'message', text: 'prompt' }, { kind: 'reply' }]} />);
    expect(step).toContain('Tipo?');
    expect(step).toMatch(/is-member[^>]*>Caminhada/u);
  });

  it('marks a text that cannot be shown instead of hiding it', () => {
    const narrow: Capabilities = new Map([[capabilityKey(['list', 0, 'title', '$text']), { path: [], variables: [{ ...variables[0]!, options: [{ value: 'Hike', label: 'Caminhada' }] }, variables[1]!], dialect: 'conditional-values-v2' }]]);
    const html = renderToStaticMarkup(<PreviewBlocks source={previewSource(profile(), ['list', 0], narrow, variables, {})} blocks={[{ kind: 'group', name: 'title' }]} />);
    expect(html).toContain('structured-preview-invalid');
  });

  it('lets text fields follow the shared sample event', () => {
    const html = renderToStaticMarkup(<TemplateSampleContext.Provider value={{ style: { value: 'Travel', available: true } }}>
      <ValueTemplateBuilder label="Title" value={'{{#if style == "Travel"}}Trip{{else}}Day out{{/if}}'} variables={variables} onChange={() => undefined} />
    </TemplateSampleContext.Provider>);
    expect(html).toContain('>Trip<');
  });
});
