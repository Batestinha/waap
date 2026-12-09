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
import { StructuredEditorContext, type StructuredEditorContextValue } from './fields';
import { TimelineView, previewSource, selectedStage } from './timeline';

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

describe('settings above, then the conversation and what follows (Core API 0.3.76)', () => {
  const split = parseStructuredListLayout({ kind: 'structured-list.v2', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
    view: { kind: 'timeline',
      settings: [{ title: 'Profile', fields: [{ path: 'label', label: 'Profile name', kind: 'text' }] }],
      timelines: [
        { id: 'conversation', title: 'The conversation', help: 'In a private chat.', stages: [
          { id: 'asks', title: 'The bot asks', fields: [{ path: 'questions', label: 'Questions', kind: 'list', item: question }], steps: { list: 'questions' } },
          { id: 'summary', title: 'Summary to confirm', help: 'The bot lists the answers.' }] },
        { id: 'lifecycle', title: 'After the event is created', stages: [
          { id: 'poll', title: 'Poll', when: 'When the event is created', fields: [{ path: 'title', label: 'Title', kind: 'template' }] },
          { id: 'card', title: 'Event card', when: 'When the poll closes, {closeHours} h before', visibleWhen: { path: 'cardOn', values: [true] },
            fields: [{ path: 'cardOn', label: 'Card', kind: 'switch' }] }] }] } }, ['layout']);
  if (!split.ok) throw new Error(split.reason);
  const splitLayout = split.layout as typeof split.layout & { view: { kind: 'timeline'; stages: never[] } };
  const context = { builder: {}, endpoints: {}, capabilities: new Map(), issues: new Map(), removeRow: () => undefined, describeCondition: () => undefined } as unknown as StructuredEditorContextValue;
  const draw = (item: Item, stage = 'poll') => renderToStaticMarkup(<StructuredEditorContext.Provider value={context}>
    <TimelineView layout={splitLayout} item={item} itemIndex={0} configPath="list" saved savedItem={item} capabilities={new Map()} variables={[]} sample={{}}
      onSample={() => undefined} issues={[]} selection={{ stage }} onSelect={() => undefined} onChange={() => undefined} onBeforeApply={() => Promise.resolve(true)}
      removeRow={() => undefined} describeCondition={() => undefined} panel={() => null} />
  </StructuredEditorContext.Provider>);

  it('draws settings in place, titled timelines, what starts a stage, and fixed steps that cannot be selected', () => {
    const html = draw({ ...profile(), closeHours: 48, cardOn: false });
    expect(html).toMatch(/structured-settings[\s\S]*Profile name[\s\S]*The conversation[\s\S]*In a private chat[\s\S]*After the event is created/u);
    expect(html).toContain('When the event is created');
    expect(html).toMatch(/is-fixed[\s\S]*Summary to confirm[\s\S]*Built in/u);
    // Its help is all a built-in step says, and it cannot be selected: the help shows without selecting it.
    expect(html).toContain('The bot lists the answers.');
    expect(html).not.toMatch(/<button[^>]*structured-stage-header[^>]*>(?:(?!<\/button>)[\s\S])*Summary to confirm/u);
    // A stage drawn only while its switch is on.
    expect(html).not.toContain('Event card');
    expect(draw({ ...profile(), closeHours: 48, cardOn: true })).toContain('When the poll closes, 48 h before');
  });

  it('edits the first editable stage the operator can see', () => {
    const item = { ...profile(), cardOn: false };
    expect(selectedStage(splitLayout, item, { stage: 'summary' })?.id).toBe('asks');
    expect(selectedStage(splitLayout, item, { stage: 'card' })?.id).toBe('asks');
    expect(selectedStage(splitLayout, { ...item, cardOn: true }, { stage: 'card' })?.id).toBe('card');
  });

  it('shows a value the plugin has no example for as a stand-in, and counts the text without the marks', () => {
    const variables = [{ token: 'creator', label: 'Event creator' }, { token: 'place', label: 'Onde?', sampleValue: 'Sintra' }];
    const caps: Capabilities = new Map([[capabilityKey(['list', 0, 'title', '$text']), { path: [], variables, dialect: 'conditional-values-v2' }]]);
    const html = renderToStaticMarkup(<PreviewBlocks source={previewSource({ title: 'Por {creator} em {place}' }, ['list', 0], caps, variables, {})}
      blocks={[{ kind: 'group', name: 'title' }]} />);
    expect(html).toMatch(/<span>Por <\/span><span[^>]*preview-stand-in[^>]*>Event creator<\/span><span> em Sintra<\/span>/u);
    expect(html).toContain('27 / 100 characters');
    // A value chosen in the sample bar is the operator's, not a stand-in.
    const chosen = renderToStaticMarkup(<PreviewBlocks source={previewSource({ title: 'Por {creator}' }, ['list', 0], caps, variables, { creator: { value: 'Ana', available: true } })}
      blocks={[{ kind: 'group', name: 'title' }]} />);
    expect(chosen).not.toContain('preview-stand-in');
    expect(chosen).toContain('Por Ana');
    const field = renderToStaticMarkup(<ValueTemplateBuilder label="Title" value="Por {creator}" variables={variables} onChange={() => undefined} />);
    expect(field).toMatch(/preview-stand-in[^>]*>Event creator</u);
  });
});

describe('configurable built-in steps and operators\' variables (Core API 0.3.79)', async () => {
  const { TemplateVariableCreatorContext } = await import('../../components/ValueTemplateBuilder');
  const variableItem = { idPath: 'name', labelPath: 'name', noun: 'Variable', newItem: { name: '', template: '' }, provides: { variable: 'name' },
    fields: [{ path: 'name', label: 'Name', kind: 'text' }, { path: 'source', label: 'From the answer to', kind: 'variable', variableTypes: ['enum'] },
      { path: 'values', label: 'Value for each answer', kind: 'option-values', variablePath: 'source' }] };
  const built = parseStructuredListLayout({ kind: 'structured-list.v2',
    item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {}, variables: { list: 'variables', name: 'name' } },
    view: { kind: 'timeline', settings: [{ title: 'Variables', fields: [{ path: 'variables', label: 'Variables', kind: 'list', item: variableItem }] }],
      timelines: [{ id: 'conversation', title: 'Creating an event', stages: [
        { id: 'type', title: 'What type of event?', provides: ['profileLabel'],
          fields: [{ path: 'eventTypeQuestion.prompt', label: 'Question', kind: 'template', shared: true }], preview: [{ kind: 'message', text: 'eventTypeQuestion.prompt' }] },
        { id: 'summary', title: 'Summary', provides: ['spanKind'] }] }] } }, ['layout']);
  if (!built.ok) throw new Error(built.reason);
  const builtLayout = built.layout as typeof built.layout & { view: { kind: 'timeline'; stages: never[] } };
  const style = { token: 'style', label: 'Activity', valueType: 'enum' as const, options: [{ value: 'Hike', label: 'Caminhada' }, { value: 'Climb', label: 'Escalada' }] };
  const offered = [style, { token: 'profileLabel', label: 'Event type' }, { token: 'spanKind', label: 'Duration type' }];
  const item: Item = { id: 'p', label: 'P', variables: [{ name: 'emoji', source: 'style', values: [{ option: 'Hike', template: '🥾' }] }] };
  const caps: Capabilities = new Map([
    [capabilityKey(['eventTypeQuestion', 'prompt', '$text']), { path: [], variables: [], dialect: 'conditional-values-v2' }],
    [capabilityKey(['list', 0, 'variables', 0, 'source']), { path: [], variables: offered }],
    [capabilityKey(['list', 0, 'variables', 0, 'values']), { path: [], variables: offered }],
    [capabilityKey(['list', 0, 'variables', 0, 'values', 0, 'template', '$text']), { path: [], variables: offered, dialect: 'conditional-values-v2' }]]);
  const draw = (selection: { stage: string }, creator?: () => Promise<string | undefined>) => renderToStaticMarkup(
    <StructuredEditorContext.Provider value={{ builder: {}, endpoints: {}, capabilities: caps, issues: new Map(), removeRow: () => undefined, describeCondition: () => undefined,
      shared: { values: { eventTypeQuestion: { prompt: 'Que tipo de evento?' } }, noun: 'Profile', owner: () => 'eventTypeQuestion', set: () => undefined } } as unknown as StructuredEditorContextValue}>
      <TemplateVariableCreatorContext.Provider value={creator}>
        <TimelineView layout={builtLayout} item={item} itemIndex={0} configPath="list" saved savedItem={item} capabilities={caps} variables={offered} sample={{}}
          onSample={() => undefined} issues={[]} selection={selection} onSelect={() => undefined} onChange={() => undefined} onBeforeApply={() => Promise.resolve(true)}
          removeRow={() => undefined} describeCondition={() => undefined} panel={() => null} />
      </TemplateVariableCreatorContext.Provider>
    </StructuredEditorContext.Provider>);

  it('draws a shared question from the settings root, marked shared, and what each built-in step gives', () => {
    const html = draw({ stage: 'type' });
    expect(html).toContain('Shared by all profiles');
    expect(html).toMatch(/structured-stage-body[\s\S]*Que tipo de evento\?/u);
    expect(html).toMatch(/structured-provides[\s\S]*Gives[\s\S]*Event type[\s\S]*\{profileLabel\}/u);
    expect(html).toMatch(/Summary[\s\S]*Built in[\s\S]*Duration type[\s\S]*\{spanKind\}/u);
  });

  it('picks a variable by its label and writes a text for each of its answers', () => {
    const html = draw({ stage: 'type' });
    expect(html).toContain('Activity {style}');
    expect(html).toContain('When Activity is Caminhada');
    expect(html).toContain('When Activity is Escalada');
  });

  it('offers New variable in texts only where the editor can make one', () => {
    expect(draw({ stage: 'type' })).not.toContain('New variable');
    expect(draw({ stage: 'type' }, () => Promise.resolve('meetingPoint'))).toContain('New variable');
  });
});
